"""Trạng thái máy chủ cho trang "Máy chủ" (chỉ quản trị): GET /api/server.

Một tác vụ nền lấy mẫu mỗi SYSMON_PERIOD_S giây (CPU, RAM, ổ đĩa, độ trễ database, nhịp gói MQTT) và giữ
1 giờ gần nhất trong bộ nhớ, không ghi database. Khởi động lại API thì biểu đồ bắt đầu lại từ đầu.

API chạy trong Docker nhưng /proc/stat, /proc/meminfo, tải và uptime là của cả máy chủ. Ổ đĩa là phân vùng
chứa dữ liệu Docker (gồm cả database), đổi bằng SYSMON_DISK nếu cần.
"""
from __future__ import annotations

import asyncio
import logging
import os
import time
from collections import deque
from datetime import datetime, timezone

import psutil
from fastapi import APIRouter, Depends

from . import config, db
from .auth import admin_user
from .ingest import ingest

log = logging.getLogger("ssc.sysmon")
router = APIRouter()

PERIOD_S = float(os.getenv("SYSMON_PERIOD_S", "5"))
DISK = os.getenv("SYSMON_DISK", "/")
DB_TIMEOUT_S = 3.0
STARTED = time.time()
FIELDS = ("t", "cpu", "mem", "pps", "db_ms", "errors")
history: deque[tuple] = deque(maxlen=int(3600 / PERIOD_S))

# ngưỡng cảnh báo: (vàng, đỏ)
LIMITS = {"cpu": (85, 95), "mem": (80, 92), "disk": (80, 90), "temp": (80, 90)}


async def _db_query(fn):
    """Chạy fn(con) có giới hạn thời gian, kể cả lúc chờ lấy kết nối từ pool."""
    async def run():
        async with db.pool.acquire() as con:
            return await fn(con)
    return await asyncio.wait_for(run(), DB_TIMEOUT_S)


async def _db_ping() -> float | None:
    """Thời gian một truy vấn nhỏ (ms), None nếu database không trả lời."""
    t = time.perf_counter()
    try:
        await _db_query(lambda con: con.fetchval("SELECT 1"))
    except Exception:
        return None
    return round((time.perf_counter() - t) * 1000, 2)


async def sample_loop():
    psutil.cpu_percent()   # lần gọi đầu chỉ đặt mốc
    last_t, last_packets = time.monotonic(), ingest.stats["packets"]
    while True:
        await asyncio.sleep(PERIOD_S)
        try:
            now, packets = time.monotonic(), ingest.stats["packets"]
            pps = (packets - last_packets) / (now - last_t)
            last_t, last_packets = now, packets
            history.append((time.time(), psutil.cpu_percent(), psutil.virtual_memory().percent, round(pps, 2),
                            await _db_ping(), ingest.stats["errors"]))
        except Exception as e:
            log.warning("Lấy mẫu trạng thái máy chủ lỗi: %s", e)


def _cpu_temp() -> float | None:
    """Nhiệt độ CPU (°C), None nếu máy không có cảm biến (vd máy ảo)."""
    try:
        groups = psutil.sensors_temperatures()
    except (AttributeError, OSError):
        return None
    for name in ("coretemp", "k10temp", "cpu_thermal", "acpitz"):
        vals = [x.current for x in groups.get(name, []) if x.current]
        if vals:
            return max(vals)
    return None


def _host() -> dict:
    mem, disk = psutil.virtual_memory(), psutil.disk_usage(DISK)
    recent = [h[1] for h in list(history)[-max(1, int(60 / PERIOD_S)):]]   # trung bình 1 phút
    return {
        "cpu": round(sum(recent) / len(recent), 1) if recent else None,
        "cores": psutil.cpu_count(),
        "load": [round(x, 2) for x in psutil.getloadavg()],
        "mem": {"pct": mem.percent, "used": mem.total - mem.available, "total": mem.total},
        "disk": {"pct": disk.percent, "used": disk.used, "total": disk.total, "free": disk.free},
        "temp": _cpu_temp(),
        "uptime_s": int(time.time() - psutil.boot_time()),
    }


async def _database() -> tuple[dict, list | None]:
    async def read(con):
        info = await con.fetchrow(
            """SELECT split_part(current_setting('server_version'), ' ', 1) AS version, pg_database_size(current_database()) AS size,
                      (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()) AS connections""")
        devs = await con.fetch(
            """SELECT d.id, d.last_seen, d.rssi, s.code AS sensor_code
               FROM devices d LEFT JOIN sensors s ON s.id = d.sensor_id WHERE d.paired ORDER BY d.id""")
        return info, devs
    t = time.perf_counter()
    try:
        info, devs = await _db_query(read)
    except Exception as e:
        log.warning("Database không trả lời: %s", e or type(e).__name__)
        return {"ok": False}, None
    ms = round((time.perf_counter() - t) * 1000, 1)
    now = datetime.now(timezone.utc)
    devices = [{
        "id": d["id"], "sensor_code": d["sensor_code"], "rssi": d["rssi"],
        "last_seen": d["last_seen"].isoformat() if d["last_seen"] else None,
        "online": bool(d["last_seen"]) and (now - d["last_seen"]).total_seconds() < config.ONLINE_TIMEOUT_S,
    } for d in devs]
    return {"ok": True, "ms": ms, "timescale": db.has_timescale, **dict(info)}, devices


def _errors_recent(window_s: float = 300) -> int:
    """Số lỗi nhận/ghi dữ liệu trong 5 phút gần nhất (bộ đếm của ingest cộng dồn từ lúc khởi động)."""
    cut = time.time() - window_s
    old = [h[5] for h in history if h[0] <= cut]
    return ingest.stats["errors"] - (old[-1] if old else 0)


def _alerts(host: dict, database: dict, mqtt_ok: bool, devices: list | None, errors: int) -> list[dict]:
    out = []
    if not database["ok"]:
        out.append({"code": "db", "level": "bad"})
    if not mqtt_ok:
        out.append({"code": "mqtt", "level": "bad"})
    for code, val in (("cpu", host["cpu"]), ("mem", host["mem"]["pct"]), ("disk", host["disk"]["pct"]),
                      ("temp", host["temp"])):
        warn, bad = LIMITS[code]
        if val is not None and val >= warn:
            out.append({"code": code, "level": "bad" if val >= bad else "warn", "value": round(val)})
    if errors > 0:
        out.append({"code": "errors", "level": "warn", "value": errors})
    off = [d["id"] for d in devices or [] if not d["online"]]
    if off:
        out.append({"code": "devices", "level": "warn", "value": len(off)})
    return out


@router.get("/api/server")
async def server_status(_=Depends(admin_user)):
    host = _host()
    database, devices = await _database()
    errors = _errors_recent()
    hist = list(history)
    return {
        "time": time.time(),
        "host": host,
        "api": {"uptime_s": int(time.time() - STARTED)},
        "db": database,
        "mqtt": {"ok": ingest.connected},
        "ingest": {**ingest.stats, "errors_5m": errors, "pps": hist[-1][3] if hist else None,
                   "queue": ingest.queue.qsize(), "pending": len(ingest.pending), "last_packet": ingest.last_packet},
        "devices": devices,
        "alerts": _alerts(host, database, ingest.connected, devices, errors),
        "history": {k: [h[i] for h in hist] for i, k in enumerate(FIELDS) if k != "errors"},
    }
