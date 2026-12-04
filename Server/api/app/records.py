"""Quản lý dữ liệu theo cục: gom mọi dữ liệu đã gán cho một cục (thí nghiệm, ghi chú, các đợt ghi điện áp)."""
from __future__ import annotations

import json
from datetime import date, datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query

from . import db
from .auth import current_user

router = APIRouter(prefix="/api")


def _row(r):
    out = {}
    for k, v in dict(r).items():
        if isinstance(v, (datetime, date)):
            v = v.isoformat()
        elif k in ("chat", "params") and isinstance(v, str):
            try:
                v = json.loads(v)
            except ValueError:
                pass
        out[k] = v
    return out


@router.get("/records/blocks")
async def blocks(_=Depends(current_user)):
    """Danh sách cục kèm số lượng dữ liệu đã gán và lần ghi gần nhất."""
    async with db.pool.acquire() as con:
        rows = await con.fetch(
            """SELECT s.id, s.code, s.name, s.mix, s.location, s.is_reference,
                      (SELECT count(*) FROM calib_runs r WHERE r.sensor_id = s.id) AS n_runs,
                      (SELECT count(*) FROM calib_steps st JOIN calib_runs r ON r.id = st.run_id WHERE r.sensor_id = s.id) AS n_steps,
                      (SELECT count(*) FROM calib_temp_steps t WHERE t.sensor_id = s.id) AS n_temp,
                      (SELECT count(*) FROM install_readings i WHERE i.sensor_id = s.id) AS n_install,
                      (SELECT count(*) FROM field_checks c WHERE c.sensor_id = s.id) AS n_checks,
                      (SELECT count(*) FROM experiment_notes n WHERE n.sensor_id = s.id) AS n_notes,
                      (SELECT max(time) FROM samples x WHERE x.sensor_id = s.id) AS last_sample,
                      d.id AS device_id
               FROM sensors s LEFT JOIN devices d ON d.sensor_id = s.id
               ORDER BY s.code""")
    return [_row(r) for r in rows]


@router.get("/records/blocks/{sid}")
async def block_records(sid: int, _=Depends(current_user)):
    """Mọi dữ liệu thí nghiệm đã gán cho cục. Mỗi bậc ép kèm điện áp Us trung bình đo trong khoảng thời gian của bậc."""
    async with db.pool.acquire() as con:
        s = await con.fetchrow("SELECT * FROM sensors WHERE id = $1", sid)
        if not s:
            raise HTTPException(404, "Không tìm thấy cục")
        runs = await con.fetch(
            """SELECT r.*, m.id AS model_id, m.k, m.r2, m.rmse_mpa, m.active
               FROM calib_runs r
               LEFT JOIN LATERAL (SELECT * FROM calib_models cm WHERE cm.run_id = r.id ORDER BY cm.id DESC LIMIT 1) m ON true
               WHERE r.sensor_id = $1 ORDER BY r.created_at DESC""", sid)
        steps = await con.fetch(
            """SELECT st.*, v.us, v.us_min, v.us_max
               FROM calib_steps st JOIN calib_runs r ON r.id = st.run_id
               LEFT JOIN LATERAL (
                   SELECT avg(x.us) AS us, min(x.us) AS us_min, max(x.us) AS us_max FROM samples x
                   WHERE x.sensor_id = r.sensor_id AND x.time >= st.t_from AND x.time <= st.t_to) v ON true
               WHERE r.sensor_id = $1 ORDER BY st.run_id, st.id""", sid)
        temp = await con.fetch("SELECT * FROM calib_temp_steps WHERE sensor_id = $1 ORDER BY t_from DESC NULLS LAST, id DESC", sid)
        inst = await con.fetch("SELECT * FROM install_readings WHERE sensor_id = $1 ORDER BY time DESC", sid)
        checks = await con.fetch("SELECT * FROM field_checks WHERE sensor_id = $1 ORDER BY time DESC", sid)
        notes = await con.fetch("SELECT * FROM experiment_notes WHERE sensor_id = $1 ORDER BY created_at DESC", sid)
    by_run: dict[int, list] = {}
    for st in steps:
        by_run.setdefault(st["run_id"], []).append(_row(st))
    return {
        "sensor": _row(s),
        "runs": [{**_row(r), "steps": by_run.get(r["id"], [])} for r in runs],
        "temp_steps": [_row(r) for r in temp],
        "installs": [_row(r) for r in inst],
        "field_checks": [_row(r) for r in checks],
        "notes": [_row(r) for r in notes],
    }


@router.get("/records/blocks/{sid}/sessions")
async def sessions(sid: int, days: int = Query(90, ge=1, le=3650), gap_min: int = Query(3, ge=1, le=1440),
                   _=Depends(current_user)):
    """Các đợt ghi điện áp: những khoảng có dữ liệu liên tục, tách nhau khi ngắt quá gap_min phút."""
    now = datetime.now(timezone.utc)
    start = now - timedelta(days=days)
    recent = now - timedelta(hours=2)
    raw_minute = ("SELECT date_bin('60 seconds', time, TIMESTAMPTZ '2000-01-01') AS t, avg(us) AS us, count(*) AS n "
                  "FROM samples WHERE sensor_id = $1 AND time >= {lo} AND time < {hi} GROUP BY 1")
    async with db.pool.acquire() as con:
        rows = None
        if db.has_timescale:
            try:   # phần cũ lấy từ bảng tổng hợp 1 phút, 2 giờ gần nhất đọc thẳng từ samples
                rows = await con.fetch(
                    f"""SELECT time AS t, us, NULL::bigint AS n FROM samples_1m
                        WHERE sensor_id = $1 AND time >= $2 AND time < $3
                        UNION ALL ({raw_minute.format(lo='$3', hi='$4')}) ORDER BY 1""", sid, start, recent, now)
            except Exception:
                rows = None
        if rows is None:
            rows = await con.fetch(raw_minute.format(lo="$2", hi="$3") + " ORDER BY 1", sid, start, now)
    out, cur = [], None
    gap = timedelta(minutes=gap_min)
    for r in rows:
        t, us = r["t"], r["us"]
        if cur and t - cur["_last"] <= gap:
            cur["_last"] = t
            cur["minutes"] += 1
            if us is not None:
                cur["_sum"] += us
                cur["_k"] += 1
                cur["us_min"] = us if cur["us_min"] is None else min(cur["us_min"], us)
                cur["us_max"] = us if cur["us_max"] is None else max(cur["us_max"], us)
            continue
        if cur:
            out.append(cur)
        cur = {"_last": t, "start": t, "minutes": 1, "_sum": us or 0.0, "_k": 1 if us is not None else 0,
               "us_min": us, "us_max": us}
    if cur:
        out.append(cur)
    res = []
    for c in reversed(out):
        end = c["_last"] + timedelta(minutes=1)
        res.append({"start": c["start"].isoformat(), "end": min(end, now).isoformat(),
                    "minutes": c["minutes"], "us_mean": c["_sum"] / c["_k"] if c["_k"] else None,
                    "us_min": c["us_min"], "us_max": c["us_max"]})
    return {"days": days, "gap_min": gap_min, "sessions": res}
