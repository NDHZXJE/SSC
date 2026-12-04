"""Thư viện dữ liệu theo từng cục SSC: phiên ghi Us tự nhận ra từ bảng samples, thí nghiệm
đặt tên theo khoảng thời gian, và mọi dữ liệu đã gán vào cục (hiệu chuẩn, quét nhiệt, lắp đặt,
kiểm chứng, ghi chú nhập liệu, mô hình)."""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from . import config, db
from .auth import admin_user, current_user
from .ingest import ingest

router = APIRouter(prefix="/api")


def _row(r):
    return {k: (v.isoformat() if isinstance(v, (datetime, date)) else v) for k, v in dict(r).items()}


def _per_min_src() -> str:
    """Nguồn theo phút: continuous aggregate nếu có Timescale, không thì gộp từ samples."""
    if db.has_timescale:
        return "samples_1m"
    return f"(SELECT {db.bucket_expr(60)} AS time, sensor_id, avg(us) AS us FROM samples GROUP BY 1, 2) m"


# ---------------------------------------------------------------- danh sách cục
@router.get("/library")
async def library(_=Depends(current_user)):
    """Mỗi cục: khoảng dữ liệu đã lưu, số phút có ghi, số thí nghiệm và bản ghi gán vào."""
    async with db.pool.acquire() as con:
        sensors = await con.fetch(
            """SELECT s.id, s.code, s.name, s.mix, s.location, s.cast_date, s.is_reference,
                      d.id AS device_id, d.last_seen
               FROM sensors s LEFT JOIN devices d ON d.sensor_id = s.id ORDER BY s.code""")
        mins = {r["sensor_id"]: r for r in await con.fetch(
            f"SELECT sensor_id, count(*) AS minutes, min(time) AS first, max(time) AS last FROM {_per_min_src()} GROUP BY 1")}
        counts = {}
        for key, sql in (
            ("experiments", "SELECT sensor_id, count(*) FROM experiments GROUP BY 1"),
            ("calib_runs", "SELECT sensor_id, count(*) FROM calib_runs GROUP BY 1"),
            ("temp_steps", "SELECT sensor_id, count(*) FROM calib_temp_steps GROUP BY 1"),
            ("installs", "SELECT sensor_id, count(*) FROM install_readings GROUP BY 1"),
            ("checks", "SELECT sensor_id, count(*) FROM field_checks GROUP BY 1"),
            ("notes", "SELECT sensor_id, count(*) FROM experiment_notes WHERE sensor_id IS NOT NULL GROUP BY 1"),
        ):
            for sid, n in await con.fetch(sql):
                counts.setdefault(sid, {})[key] = n
    now = datetime.now(timezone.utc)
    out = []
    for s in sensors:
        item = _row(s)
        m = mins.get(s["id"])
        item["minutes"] = m["minutes"] if m else 0
        item["first"] = m["first"].isoformat() if m else None
        # mẫu mới nhất có thể chưa vào aggregate (làm mới 5 phút/lần): lấy thêm từ bộ đệm trực tiếp
        live = ingest.window(s["id"], 1.0)
        last = m["last"] + timedelta(minutes=1) if m else None
        if live:
            lt = datetime.fromtimestamp(live[-1][0] / 1000, timezone.utc) if live[-1][0] > 1e11 else None
            if lt and (not last or lt > last):
                last = lt
        item["last"] = last.isoformat() if last else None
        item["online"] = bool(s["last_seen"]) and (now - s["last_seen"]).total_seconds() < config.ONLINE_TIMEOUT_S
        item["counts"] = counts.get(s["id"], {})
        out.append(item)
    return out


# ---------------------------------------------------------------- phiên ghi
@router.get("/sensors/{sid}/sessions")
async def sessions(sid: int, gap_min: int = Query(5, ge=1, le=1440), limit: int = Query(500, ge=1, le=5000),
                   _=Depends(current_user)):
    """Các đoạn ghi Us liên tục: hai phút có dữ liệu cách nhau quá gap_min phút thì tách phiên.
    Tính trên bảng trung bình theo phút nên mốc đầu/cuối chính xác tới phút."""
    sql = f"""
        WITH m AS (SELECT time, us FROM {_per_min_src()} WHERE sensor_id = $1),
        g AS (SELECT time, us, CASE WHEN lag(time) OVER (ORDER BY time) IS NULL
                                    OR time - lag(time) OVER (ORDER BY time) > make_interval(mins => $2)
                               THEN 1 ELSE 0 END AS brk FROM m),
        s AS (SELECT time, us, sum(brk) OVER (ORDER BY time) AS sid FROM g)
        SELECT min(time) AS t_from, max(time) + INTERVAL '1 minute' AS t_to, count(*) AS minutes,
               avg(us) AS us_mean, min(us) AS us_min, max(us) AS us_max
        FROM s GROUP BY sid ORDER BY 1 DESC LIMIT $3"""
    async with db.pool.acquire() as con:
        rows = await con.fetch(sql, sid, gap_min, limit)
        names = await con.fetch("SELECT id, name, t_from, t_to FROM experiments WHERE sensor_id = $1", sid)
    out = []
    for r in rows:
        d = _row(r)
        # thí nghiệm nào chồng lên phiên này
        d["experiments"] = [{"id": e["id"], "name": e["name"]} for e in names
                            if e["t_from"] < r["t_to"] and e["t_to"] > r["t_from"]]
        out.append(d)
    return out


# ---------------------------------------------------------------- thống kê một khoảng
@router.get("/sensors/{sid}/stats")
async def range_stats(sid: int, start: datetime, end: datetime, _=Depends(current_user)):
    """Thống kê Us, Up trong khoảng: dưới 6 giờ tính trên mẫu gốc, dài hơn tính trên trung bình 1 giây."""
    if end <= start:
        raise HTTPException(400, "Khoảng thời gian không hợp lệ")
    span = (end - start).total_seconds()
    src = "samples" if span <= 6 * 3600 or not db.has_timescale else "samples_1s"
    async with db.pool.acquire() as con:
        r = await con.fetchrow(
            f"""SELECT count(*) AS n, avg(us) AS us_mean, stddev_samp(us) AS us_std, min(us) AS us_min, max(us) AS us_max,
                       avg(up) AS up_mean, min(time) AS first, max(time) AS last
                FROM {src} WHERE sensor_id = $1 AND time >= $2 AND time < $3""", sid, start, end)
        e = await con.fetchrow(
            """SELECT count(*) AS n, avg(temp) AS temp_mean, min(temp) AS temp_min, max(temp) AS temp_max,
                      avg(rh) AS rh_mean, min(rh) AS rh_min, max(rh) AS rh_max
               FROM env_samples WHERE sensor_id = $1 AND time >= $2 AND time < $3""", sid, start, end)
    res = _row(r)
    res["source"] = "raw" if src == "samples" else "1s"
    res["env"] = _row(e)
    return res


# ---------------------------------------------------------------- thí nghiệm
class ExperimentIn(BaseModel):
    sensor_id: int
    name: str = Field(..., min_length=1, max_length=200)
    kind: str = "khac"
    t_from: datetime
    t_to: datetime
    note: str = ""


def _check_range(b: ExperimentIn):
    if b.t_to <= b.t_from:
        raise HTTPException(400, "Khoảng thời gian không hợp lệ")


@router.get("/sensors/{sid}/experiments")
async def list_experiments(sid: int, _=Depends(current_user)):
    async with db.pool.acquire() as con:
        rows = await con.fetch("SELECT * FROM experiments WHERE sensor_id = $1 ORDER BY t_from DESC", sid)
    return [_row(r) for r in rows]


@router.post("/experiments")
async def create_experiment(body: ExperimentIn, user=Depends(admin_user)):
    _check_range(body)
    async with db.pool.acquire() as con:
        if not await con.fetchval("SELECT 1 FROM sensors WHERE id = $1", body.sensor_id):
            raise HTTPException(404, "Không tìm thấy cục")
        r = await con.fetchrow(
            """INSERT INTO experiments (sensor_id, name, kind, t_from, t_to, note, created_by)
               VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *""",
            body.sensor_id, body.name.strip(), body.kind, body.t_from, body.t_to, body.note, user["u"])
    return _row(r)


@router.put("/experiments/{eid}")
async def update_experiment(eid: int, body: ExperimentIn, _=Depends(admin_user)):
    _check_range(body)
    async with db.pool.acquire() as con:
        r = await con.fetchrow(
            """UPDATE experiments SET name=$2, kind=$3, t_from=$4, t_to=$5, note=$6, updated_at=now()
               WHERE id=$1 RETURNING *""",
            eid, body.name.strip(), body.kind, body.t_from, body.t_to, body.note)
    if not r:
        raise HTTPException(404, "Không tìm thấy thí nghiệm")
    return _row(r)


@router.delete("/experiments/{eid}")
async def delete_experiment(eid: int, _=Depends(admin_user)):
    """Chỉ xóa nhãn thí nghiệm; dữ liệu điện áp trong khoảng đó vẫn còn nguyên."""
    async with db.pool.acquire() as con:
        await con.execute("DELETE FROM experiments WHERE id = $1", eid)
    return {"ok": True}


# ---------------------------------------------------------------- dữ liệu đã gán vào cục
@router.get("/sensors/{sid}/records")
async def records(sid: int, _=Depends(current_user)):
    """Mọi bản ghi gắn với cục, mỗi bản ghi có khoảng thời gian (t_from, t_to) để mở lại Us lúc đó."""
    async with db.pool.acquire() as con:
        if not await con.fetchval("SELECT 1 FROM sensors WHERE id = $1", sid):
            raise HTTPException(404, "Không tìm thấy cục")
        runs = await con.fetch(
            """SELECT r.id, r.note, r.status, r.created_by, r.created_at,
                      count(st.id) AS n_steps, min(st.t_from) AS t_from, max(st.t_to) AS t_to,
                      max(st.load_kn) AS max_load_kn, max(st.stress_mpa) AS max_stress_mpa
               FROM calib_runs r LEFT JOIN calib_steps st ON st.run_id = r.id
               WHERE r.sensor_id = $1 GROUP BY r.id ORDER BY r.id DESC""", sid)
        steps = await con.fetch(
            """SELECT st.* FROM calib_steps st JOIN calib_runs r ON r.id = st.run_id
               WHERE r.sensor_id = $1 ORDER BY st.run_id DESC, st.id""", sid)
        temps = await con.fetch("SELECT * FROM calib_temp_steps WHERE sensor_id = $1 ORDER BY id DESC", sid)
        ins = await con.fetch("SELECT * FROM install_readings WHERE sensor_id = $1 ORDER BY time DESC", sid)
        chk = await con.fetch("SELECT * FROM field_checks WHERE sensor_id = $1 ORDER BY time DESC", sid)
        notes = await con.fetch(
            "SELECT id, sheet, context, n_rows, created_by, created_at FROM experiment_notes WHERE sensor_id = $1 ORDER BY id DESC", sid)
        models = await con.fetch(
            "SELECT id, run_id, kind, k, rho0, temp, r2, rmse_mpa, active, approved_by, approved_at, created_at "
            "FROM calib_models WHERE sensor_id = $1 ORDER BY id DESC", sid)
        drift = await con.fetch("SELECT * FROM drift_events WHERE sensor_id = $1 ORDER BY time DESC LIMIT 50", sid)
    by_run = {}
    for st in steps:
        by_run.setdefault(st["run_id"], []).append(_row(st))
    return {
        "calib_runs": [{**_row(r), "steps": by_run.get(r["id"], [])} for r in runs],
        "temp_steps": [_row(r) for r in temps],
        "installs": [_row(r) for r in ins],
        "checks": [_row(r) for r in chk],
        "notes": [_row(r) for r in notes],
        "models": [_row(r) for r in models],
        "drift": [_row(r) for r in drift],
    }
