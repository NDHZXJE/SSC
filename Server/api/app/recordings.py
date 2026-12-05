"""Đoạn ghi (record) của dao động ký: bấm Ghi với tốc độ lấy mẫu đã chọn, bấm Dừng để kết thúc.

- Bắt đầu: đặt rate_sps cho mạch đang gắn với cục (gói config retained), lưu tốc độ cũ để trả lại.
- Dừng: đặt t_to và trả mạch về tốc độ cũ.
- Chỉ mẫu nằm trong đoạn ghi mới được lưu vào bảng samples (ingest.rec_win); ngoài đoạn ghi mẫu chỉ có
  trong bộ đệm trực tiếp ~120 s. Xoá đoạn ghi chỉ xoá mốc, mẫu đã lưu vẫn còn.
"""
from __future__ import annotations

import json
from datetime import date, datetime

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from . import db
from .auth import admin_user, current_user
from .ingest import ingest

router = APIRouter(prefix="/api")
RATES = (100, 50, 25, 10, 5)      # tốc độ ADS1256 mạch nhận (ssc_params.c normalize)


def _row(r):
    return {k: (v.isoformat() if isinstance(v, (datetime, date)) else v) for k, v in dict(r).items()}


def _cfg(v) -> dict:
    if isinstance(v, str):
        try:
            v = json.loads(v)
        except ValueError:
            v = {}
    return dict(v or {})


async def _device(con, sid: int):
    return await con.fetchrow("SELECT id, config FROM devices WHERE sensor_id = $1 ORDER BY last_seen DESC NULLS LAST LIMIT 1", sid)


def _set_rate(dev, rate: int):
    """Gửi cấu hình đã lưu của mạch + tốc độ mới. Không ghi đè devices.config: tốc độ ghi chỉ là tạm."""
    cfg = _cfg(dev["config"])
    cfg["rate_sps"] = rate
    ingest.publish_config(dev["id"], cfg)


@router.get("/sensors/{sid}/recordings")
async def list_recordings(sid: int, _=Depends(current_user)):
    async with db.pool.acquire() as con:
        rows = await con.fetch(
            """SELECT id, sensor_id, device_id, name, rate_sps, t_from, t_to, note, created_by,
                      extract(epoch FROM coalesce(t_to, now()) - t_from) AS seconds
               FROM recordings WHERE sensor_id = $1 ORDER BY t_from DESC""", sid)
    out = []
    for r in rows:
        d = _row(r)
        d["active"] = r["t_to"] is None
        d["seconds"] = float(r["seconds"])
        out.append(d)
    return out


class RecordIn(BaseModel):
    rate_sps: int = 100
    name: str = Field("", max_length=200)
    note: str = Field("", max_length=2000)


@router.post("/sensors/{sid}/recordings")
async def start_recording(sid: int, body: RecordIn, user=Depends(admin_user)):
    if body.rate_sps not in RATES:
        raise HTTPException(400, f"Tốc độ lấy mẫu phải là một trong {', '.join(map(str, RATES))} mẫu/giây")
    async with db.pool.acquire() as con:
        if await con.fetchval("SELECT 1 FROM recordings WHERE sensor_id = $1 AND t_to IS NULL", sid):
            raise HTTPException(409, "Cục này đang ghi, dừng đoạn đang ghi trước")
        dev = await _device(con, sid)
        if not dev:
            raise HTTPException(400, "Cục chưa gắn mạch đọc nên không ghi được")
        prev = int(_cfg(dev["config"]).get("rate_sps") or 100)
        r = await con.fetchrow(
            """INSERT INTO recordings (sensor_id, device_id, name, rate_sps, prev_rate, note, created_by)
               VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *""",
            sid, dev["id"], body.name.strip(), body.rate_sps, prev, body.note, user["u"])
    ingest.invalidate()            # ingest nạp lại khoảng ghi ngay ở gói kế tiếp
    if body.rate_sps != prev:
        _set_rate(dev, body.rate_sps)
    return _row(r)


async def _stop(con, r):
    await con.execute("UPDATE recordings SET t_to = now() WHERE id = $1 AND t_to IS NULL", r["id"])
    ingest.invalidate()
    dev = await con.fetchrow("SELECT id, config FROM devices WHERE id = $1", r["device_id"]) if r["device_id"] else None
    if dev and r["prev_rate"] and r["prev_rate"] != r["rate_sps"]:
        _set_rate(dev, r["prev_rate"])


@router.post("/recordings/{rid}/stop")
async def stop_recording(rid: int, _=Depends(admin_user)):
    async with db.pool.acquire() as con:
        r = await con.fetchrow("SELECT * FROM recordings WHERE id = $1", rid)
        if not r:
            raise HTTPException(404, "Không có đoạn ghi này")
        if r["t_to"] is None:
            await _stop(con, r)
        r = await con.fetchrow("SELECT * FROM recordings WHERE id = $1", rid)
    return _row(r)


class RecordEdit(BaseModel):
    name: str | None = Field(None, max_length=200)
    note: str | None = Field(None, max_length=2000)


@router.put("/recordings/{rid}")
async def edit_recording(rid: int, body: RecordEdit, _=Depends(admin_user)):
    async with db.pool.acquire() as con:
        n = await con.execute(
            "UPDATE recordings SET name = coalesce($2, name), note = coalesce($3, note) WHERE id = $1",
            rid, body.name.strip() if body.name is not None else None, body.note)
    if n.endswith(" 0"):
        raise HTTPException(404, "Không có đoạn ghi này")
    return {"ok": True}


@router.delete("/recordings/{rid}")
async def delete_recording(rid: int, _=Depends(admin_user)):
    """Xoá mốc đoạn ghi (đang ghi thì dừng trước). Mẫu trong bảng samples giữ nguyên."""
    async with db.pool.acquire() as con:
        r = await con.fetchrow("SELECT * FROM recordings WHERE id = $1", rid)
        if not r:
            raise HTTPException(404, "Không có đoạn ghi này")
        if r["t_to"] is None:
            await _stop(con, r)
        await con.execute("DELETE FROM recordings WHERE id = $1", rid)
    return {"ok": True}
