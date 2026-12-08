"""Quy trình hiệu chuẩn theo kiểu thí nghiệm.

Ba kiểu lần hiệu chuẩn (calib_runs.kind):
  manual  Ghi bậc tải bằng tay (cách cũ, main.py: /calib/runs/{id}/steps).
  static  Nén tĩnh trên máy nén, có load cell đối chiếu:
            1. Bấm Ghi: lưu Us/ρ gốc của cục (đoạn ghi recordings) trong suốt lần nén.
            2. Nhập file lực xuất từ máy nén (CSV/Excel: thời gian + lực) và file load cell đối chiếu.
            3. Căn thời gian file lực với tín hiệu cục: tự động (tương quan chéo) hoặc nhập độ lệch.
            4. Khớp Δρ = K·σ trên nhánh gia tải (σ = F/Ac), so lực máy nén với load cell.
  impact  Va đập: thả quả nặng m từ độ cao h lên cục. Mỗi lần thả bấm "Thả" để đánh dấu thời điểm;
          server tìm đỉnh Δρ quanh mốc, độ lệch còn lại, thời gian hồi phục, rồi khớp Δρ đỉnh theo
          năng lượng E = m·g·h (hoặc vận tốc v = √(2gh), xung lượng p = m·v).
          Trong lúc ghi va đập, lọc gai ở mạch (despike_uv) và ở server được tắt để không xoá xung va đập.
"""
from __future__ import annotations

import io
import json
import math
import re
from datetime import date, datetime, timedelta, timezone

import numpy as np
import pandas as pd
from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from pydantic import BaseModel, Field

from . import db, recordings
from .auth import admin_user, current_user
from .ingest import ingest
from .model import rho0_to_ref

router = APIRouter(prefix="/api")
G = 9.80665
GRID = 0.1                  # bước lưới (s) khi so khớp/căn thời gian
MAX_SPAN_S = 3 * 3600       # giới hạn độ dài một lần nén tĩnh
UNITS = {"kn": 1.0, "n": 1e-3, "kgf": G / 1000, "tf": G, "v": 1.0, "mv": 1e-3}
KINDS = ("manual", "static", "impact")


def _row(r):
    out = {}
    for k, v in dict(r).items():
        if isinstance(v, (datetime, date)):
            v = v.isoformat()
        elif k in ("params", "metrics") and isinstance(v, str):
            v = json.loads(v)
        out[k] = v
    return out


def _js(v) -> dict:
    if isinstance(v, str):
        try:
            return json.loads(v)
        except ValueError:
            return {}
    return dict(v or {})


def _f(x, nd=None):
    """Số JSON an toàn (NaN/inf → None)."""
    if x is None:
        return None
    x = float(x)
    if not math.isfinite(x):
        return None
    return round(x, nd) if nd is not None else x


async def _run(con, rid: int, kind: str | None = None):
    r = await con.fetchrow(
        """SELECT r.*, s.load_area_mm2, s.fc_mpa, s.moisture_pct, s.mix, s.code
           FROM calib_runs r JOIN sensors s ON s.id = r.sensor_id WHERE r.id = $1""", rid)
    if not r:
        raise HTTPException(404, "Không tìm thấy lần hiệu chuẩn")
    if kind and r["kind"] != kind:
        raise HTTPException(400, "Thao tác này không dùng cho kiểu thí nghiệm của lần hiệu chuẩn này")
    return r


async def _samples(con, sid: int, t0: datetime, t1: datetime) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Mẫu gốc đã lưu của cục: (t giây epoch, us, rho)."""
    rows = await con.fetch(
        "SELECT time, us, rho FROM samples WHERE sensor_id = $1 AND time >= $2 AND time <= $3 ORDER BY time",
        sid, t0, t1)
    if not rows:
        return np.array([]), np.array([]), np.array([])
    t = np.array([r["time"].timestamp() for r in rows])
    us = np.array([np.nan if r["us"] is None else r["us"] for r in rows], dtype=float)
    rho = np.array([np.nan if r["rho"] is None else r["rho"] for r in rows], dtype=float)
    return t, us, rho


def _bin(t: np.ndarray, y: np.ndarray, t0: float, n: int, dt: float = GRID) -> np.ndarray:
    """Trung bình theo ô thời gian dt trên lưới t0 + i·dt; ô trống được nội suy."""
    out = np.full(n, np.nan)
    if t.size:
        idx = np.floor((t - t0) / dt).astype(int)
        ok = (idx >= 0) & (idx < n) & np.isfinite(y)
        s = np.bincount(idx[ok], weights=y[ok], minlength=n)[:n]
        c = np.bincount(idx[ok], minlength=n)[:n]
        out = np.where(c > 0, s / np.maximum(c, 1), np.nan)
    good = np.isfinite(out)
    if good.sum() >= 2 and not good.all():
        x = np.arange(n)
        out[~good] = np.interp(x[~good], x[good], out[good])
    return out


# ================================================================= tạo / sửa lần hiệu chuẩn
class RunParams(BaseModel):
    note: str | None = Field(None, max_length=2000)
    params: dict | None = None


@router.put("/calib/runs/{rid}")
async def edit_run(rid: int, body: RunParams, _=Depends(admin_user)):
    async with db.pool.acquire() as con:
        r = await _run(con, rid)
        p = _js(r["params"])
        if body.params:
            for k, v in body.params.items():
                if k in ("prev_despike_uv",):      # khoá nội bộ, không cho sửa từ ngoài
                    continue
                p[k] = v
        await con.execute("UPDATE calib_runs SET params = $2::jsonb, note = coalesce($3, note) WHERE id = $1",
                          rid, json.dumps(p), body.note)
    return {"ok": True, "params": p}


@router.delete("/calib/runs/{rid}")
async def delete_run(rid: int, _=Depends(admin_user)):
    async with db.pool.acquire() as con:
        r = await _run(con, rid)
        if r["recording_id"]:
            rec = await con.fetchrow("SELECT * FROM recordings WHERE id = $1 AND t_to IS NULL", r["recording_id"])
            if rec:
                await _stop_record(con, r)
        await con.execute("DELETE FROM calib_runs WHERE id = $1", rid)
    return {"ok": True}


# ================================================================= ghi tín hiệu
class RecIn(BaseModel):
    rate_sps: int = 100


def _device_cfg(dev) -> dict:
    return _js(dev["config"]) if dev else {}


@router.post("/calib/runs/{rid}/record/start")
async def start_record(rid: int, body: RecIn, user=Depends(admin_user)):
    async with db.pool.acquire() as con:
        r = await _run(con, rid)
        if r["kind"] not in ("static", "impact"):
            raise HTTPException(400, "Kiểu ghi bậc thủ công không cần ghi đoạn")
        if r["recording_id"]:
            active = await con.fetchval("SELECT 1 FROM recordings WHERE id = $1 AND t_to IS NULL", r["recording_id"])
            if active:
                raise HTTPException(409, "Lần hiệu chuẩn này đang ghi")
        dev = await con.fetchrow(
            "SELECT id, config FROM devices WHERE sensor_id = $1 ORDER BY last_seen DESC NULLS LAST LIMIT 1",
            r["sensor_id"])
    label = "Hiệu chuẩn nén tĩnh" if r["kind"] == "static" else "Hiệu chuẩn va đập"
    rec = await recordings.start_recording(
        r["sensor_id"], recordings.RecordIn(rate_sps=body.rate_sps, name=f"{label} #{rid}",
                                            note=f"calib_run {rid}"), user)
    p = _js(r["params"])
    async with db.pool.acquire() as con:
        await con.execute(
            """UPDATE calib_runs SET recording_id = $2, t_from = coalesce(t_from, $3::timestamptz), t_to = NULL,
                      params = $4::jsonb WHERE id = $1""",
            rid, rec["id"], datetime.fromisoformat(rec["t_from"]), json.dumps(p))
    if r["kind"] == "impact" and dev:
        # Xung va đập chỉ dài vài mẫu: bộ lọc gai sẽ xoá nó. Tắt lọc ở mạch (nhớ giá trị cũ) và ở server.
        cfg = _device_cfg(dev)
        p["prev_despike_uv"] = int(cfg.get("despike_uv", 150))
        cfg.update({"rate_sps": body.rate_sps, "despike_uv": 0})
        ingest.publish_config(dev["id"], cfg)
        async with db.pool.acquire() as con:
            await con.execute("UPDATE calib_runs SET params = $2::jsonb WHERE id = $1", rid, json.dumps(p))
    ingest.invalidate()
    return {"ok": True, "recording": rec}


async def _stop_record(con, r):
    rec = await con.fetchrow("SELECT * FROM recordings WHERE id = $1", r["recording_id"])
    if rec and rec["t_to"] is None:
        await recordings._stop(con, rec)
    t_to = await con.fetchval("SELECT t_to FROM recordings WHERE id = $1", r["recording_id"])
    await con.execute("UPDATE calib_runs SET t_to = $2 WHERE id = $1", r["id"], t_to)
    if r["kind"] == "impact" and rec and rec["device_id"]:
        dev = await con.fetchrow("SELECT id, config FROM devices WHERE id = $1", rec["device_id"])
        if dev:
            cfg = _device_cfg(dev)
            cfg["rate_sps"] = int(rec["prev_rate"] or cfg.get("rate_sps") or 100)
            cfg["despike_uv"] = int(_js(r["params"]).get("prev_despike_uv", 150))
            ingest.publish_config(dev["id"], cfg)
    ingest.invalidate()


@router.post("/calib/runs/{rid}/record/stop")
async def stop_record(rid: int, _=Depends(admin_user)):
    async with db.pool.acquire() as con:
        r = await _run(con, rid)
        if not r["recording_id"]:
            raise HTTPException(400, "Lần hiệu chuẩn này chưa ghi")
        await _stop_record(con, r)
    return {"ok": True}


async def _rec_state(con, r) -> dict:
    if not r["recording_id"]:
        return {"recording": False, "t_from": None, "t_to": None}
    rec = await con.fetchrow("SELECT t_from, t_to, rate_sps FROM recordings WHERE id = $1", r["recording_id"])
    t_from = r["t_from"] or (rec["t_from"] if rec else None)
    t_to = r["t_to"] or (rec["t_to"] if rec else None)
    return {"recording": bool(rec and rec["t_to"] is None), "t_from": t_from.isoformat() if t_from else None,
            "t_to": t_to.isoformat() if t_to else None, "rate_sps": rec["rate_sps"] if rec else None}


# ================================================================= đọc file lực
TIME_KEYS = ("thời gian", "thoi gian", "time", "elapsed", "giây", "giay", "sec", "t (s)", "t(s)", "date", "ngày")
FORCE_KEYS = ("lực", "luc", "force", "load", "tải", "tai", "kn", "kgf", "tf", "volt", "mv", "(n)", "[n]")


def _num(s: pd.Series) -> pd.Series:
    if s.dtype.kind in "if":
        return s.astype(float)
    x = s.astype(str).str.strip().str.replace(" ", "", regex=False).str.replace(" ", "", regex=False)
    # 1.234,5 hoặc 12,5 (dấu phẩy thập phân) → 1234.5 / 12.5
    both = x.str.contains(r"\.") & x.str.contains(",")
    x = x.where(~both, x.str.replace(".", "", regex=False))
    x = x.str.replace(",", ".", regex=False)
    return pd.to_numeric(x, errors="coerce")


def _read_table(data: bytes, filename: str) -> pd.DataFrame:
    name = (filename or "").lower()
    if name.endswith((".xlsx", ".xlsm", ".xls")):
        return pd.read_excel(io.BytesIO(data), header=None, dtype=object)
    text = None
    for enc in ("utf-8-sig", "utf-16", "cp1258", "latin-1"):
        try:
            text = data.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    lines = [ln for ln in text.splitlines() if ln.strip()]
    tail = lines[-50:]
    sep = r"\s+"
    # ; và tab trước dấu phẩy: file Việt Nam hay dùng dấu phẩy thập phân với ; phân cách cột
    for c in (";", "\t", "|", ","):
        counts = [ln.count(c) for ln in tail]
        mode = max(set(counts), key=counts.count)
        if mode >= 1 and counts.count(mode) >= 0.8 * len(tail):
            sep = c
            break
    rows = [re.split(sep, ln.strip()) if sep == r"\s+" else ln.split(sep) for ln in lines]
    width = max(len(r) for r in rows)
    return pd.DataFrame([r + [None] * (width - len(r)) for r in rows], dtype=object)


def _pick(cols: list[str], keys: tuple, skip: set) -> int | None:
    for i, c in enumerate(cols):
        if i in skip:
            continue
        lc = c.lower()
        if any(k in lc for k in keys):
            return i
    return None


def parse_force_file(data: bytes, filename: str, unit: str = "auto", scale: float = 1.0,
                     time_col: str = "", force_col: str = "", tz_offset_h: float = 7.0,
                     dt_s: float = 0.0) -> dict:
    """File lực (CSV/TXT/Excel): tìm dòng tiêu đề, cột thời gian, cột lực, đơn vị. Trả t (s), F (kN)."""
    raw = _read_table(data, filename)
    if raw.empty:
        raise ValueError("File rỗng")
    # ô "có số": số, hoặc ngày/giờ (10:00:01, 2026-12-08 ...)
    numeric = raw.apply(lambda col: _num(col).notna() | col.astype(str).str.match(r"^\s*\d{1,4}[-/:]\d"))
    ncount = numeric.sum(axis=1).to_numpy()
    start = None
    for i in range(len(raw)):
        blk = ncount[i:i + 5]
        if len(blk) and (blk >= 1).all() and blk.max() >= 1 and (ncount[i] >= 2 or raw.shape[1] == 1):
            start = i
            break
    if start is None:
        raise ValueError("Không tìm thấy bảng số liệu (cần các dòng có thời gian và lực)")
    hdr_i = start - 1
    header = [str(x).strip() if x is not None and str(x) != "nan" else "" for x in raw.iloc[hdr_i]] \
        if hdr_i >= 0 else [""] * raw.shape[1]
    cols = [h or f"Cột {i + 1}" for i, h in enumerate(header)]
    body = raw.iloc[start:].reset_index(drop=True)

    def col_index(spec: str) -> int | None:
        if not spec:
            return None
        if spec.isdigit():
            return int(spec) - 1
        for i, c in enumerate(cols):
            if c.lower() == spec.lower():
                return i
        raise ValueError(f"Không có cột '{spec}'")

    fi = col_index(force_col)
    ti = col_index(time_col)
    if fi is None:
        fi = _pick(cols, FORCE_KEYS, {ti} if ti is not None else set())
    if ti is None:
        ti = _pick(cols, TIME_KEYS, {fi} if fi is not None else set())
    num_cols = [i for i in range(len(cols)) if _num(body.iloc[:, i]).notna().mean() > 0.8]
    if fi is None:
        rest = [i for i in num_cols if i != ti]
        if not rest:
            raise ValueError("Không xác định được cột lực: chọn cột lực")
        fi = rest[1] if ti is None and len(rest) >= 2 else rest[0]
    if ti is None and dt_s <= 0:
        rest = [i for i in num_cols if i != fi]
        ti = rest[0] if rest else None

    force = _num(body.iloc[:, fi]).to_numpy(dtype=float)
    absolute = False
    time_of_day = False
    if ti is not None:
        tcol = body.iloc[:, ti]
        tnum = _num(tcol)
        tstr = tcol.astype(str).str.strip()
        if tnum.notna().mean() > 0.9:
            t = tnum.to_numpy(dtype=float)
            if np.nanmedian(t) > 1e12:           # mili giây epoch
                t = t / 1000
                absolute = True
            elif np.nanmedian(t) > 1e9:          # giây epoch
                absolute = True
        elif tstr.str.match(r"^\d{1,2}:\d{2}(:\d{2}([.,]\d+)?)?$").mean() > 0.9:
            # chỉ có giờ trong ngày: giây kể từ 0 giờ, ghép với ngày của đoạn ghi khi nhập
            td = pd.to_timedelta(tstr.str.replace(",", ".", regex=False), errors="coerce")
            t = td.dt.total_seconds().to_numpy(dtype=float)
            time_of_day = True
        else:
            # 2026-12-08 ... (ISO: năm trước) hoặc 08/12/2026 (kiểu Việt Nam: ngày trước tháng)
            if tstr.str.match(r"^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}").mean() > 0.5:
                dt = pd.to_datetime(tstr.str.replace("/", "-", regex=False), errors="coerce", format="ISO8601")
            else:
                dt = pd.to_datetime(tstr, errors="coerce", dayfirst=True, format="mixed")
            if dt.notna().mean() < 0.9:
                # chỉ có giờ (hh:mm:ss): đổi sang giây trong ngày, coi là thời gian tương đối
                td = pd.to_timedelta(tcol.astype(str), errors="coerce")
                if td.notna().mean() < 0.9:
                    raise ValueError(f"Cột thời gian '{cols[ti]}' không đọc được")
                t = td.dt.total_seconds().to_numpy(dtype=float)
            else:
                if dt.dt.tz is None:
                    dt = dt.dt.tz_localize(timezone(timedelta(hours=tz_offset_h)))
                t = (dt.astype("int64") / 1e9).to_numpy(dtype=float)
                absolute = dt.dt.year.min() > 2000
    else:
        t = np.arange(len(force), dtype=float) * dt_s
    ok = np.isfinite(t) & np.isfinite(force)
    t, force = t[ok], force[ok]
    if t.size < 5:
        raise ValueError("File có quá ít dòng số liệu hợp lệ")
    order = np.argsort(t, kind="stable")
    t, force = t[order], force[order]

    u = (unit or "auto").lower()
    hdr = cols[fi].lower()
    if u == "auto":
        u = "kn"
        for key, val in (("kgf", "kgf"), ("kn", "kn"), ("tf", "tf"), ("mv", "mv"), ("(v)", "v"), ("[v]", "v"),
                         ("(n)", "n"), ("[n]", "n"), (" n", "n")):
            if key in hdr:
                u = val
                break
    if u not in UNITS:
        raise ValueError("Đơn vị lực phải là kN, N, kgf, tf, V hoặc mV")
    f_kn = force * UNITS[u] * (scale if scale else 1.0)
    if u in ("v", "mv") and (not scale or scale == 1.0):
        warn = "Đơn vị là điện áp: nhập hệ số đổi (kN/V) của load cell để có lực đúng"
    else:
        warn = ""
    return {"t": t, "f": f_kn, "absolute": bool(absolute), "time_of_day": bool(time_of_day), "time_col": cols[ti] if ti is not None else None,
            "force_col": cols[fi], "unit": u, "columns": cols, "rows": int(t.size), "warning": warn}


@router.post("/calib/runs/{rid}/series")
async def upload_series(rid: int, file: UploadFile = File(...), source: str = Form("press"),
                        unit: str = Form("auto"), scale: float = Form(1.0), time_col: str = Form(""),
                        force_col: str = Form(""), tz_offset_h: float = Form(7.0), dt_s: float = Form(0.0),
                        _=Depends(admin_user)):
    if source not in ("press", "loadcell"):
        raise HTTPException(400, "Nguồn lực phải là press (máy nén) hoặc loadcell")
    try:
        p = parse_force_file(await file.read(), file.filename or "", unit, scale, time_col.strip(),
                             force_col.strip(), tz_offset_h, dt_s)
    except ValueError as e:
        raise HTTPException(400, str(e))
    async with db.pool.acquire() as con:
        r = await _run(con, rid, "static")
        offset = 0.0 if p["absolute"] else None
        align = "absolute" if p["absolute"] else "none"
        if not p["absolute"]:
            # thời gian tương đối: đặt tạm đầu file trùng lúc bắt đầu ghi, rồi thử căn tự động
            st = await _rec_state(con, r)
            if st["t_from"]:
                rec0 = datetime.fromisoformat(st["t_from"])
                if p["time_of_day"]:
                    tz = timezone(timedelta(hours=tz_offset_h))
                    loc = rec0.astimezone(tz)
                    offset = datetime(loc.year, loc.month, loc.day, tzinfo=tz).timestamp()
                else:
                    offset = rec0.timestamp() - float(p["t"][0])
        await con.execute(
            """INSERT INTO calib_series (run_id, source, filename, unit, scale, absolute, t, force_kn, offset_s, align)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
               ON CONFLICT (run_id, source) DO UPDATE SET filename=EXCLUDED.filename, unit=EXCLUDED.unit,
                 scale=EXCLUDED.scale, absolute=EXCLUDED.absolute, t=EXCLUDED.t, force_kn=EXCLUDED.force_kn,
                 offset_s=EXCLUDED.offset_s, align=EXCLUDED.align, corr=NULL, created_at=now()""",
            rid, source, file.filename or "", p["unit"], scale, p["absolute"], p["t"].tolist(), p["f"].tolist(),
            offset, align)
        auto = None
        if not p["absolute"]:
            try:
                auto = await _auto_align(con, r, source)
            except HTTPException:
                auto = None
    return {"source": source, "rows": p["rows"], "time_col": p["time_col"], "force_col": p["force_col"],
            "unit": p["unit"], "absolute": p["absolute"], "columns": p["columns"], "warning": p["warning"],
            "duration_s": _f(p["t"][-1] - p["t"][0], 2), "f_max_kn": _f(np.max(p["f"]), 3), "auto": auto}


@router.delete("/calib/runs/{rid}/series/{source}")
async def delete_series(rid: int, source: str, _=Depends(admin_user)):
    async with db.pool.acquire() as con:
        await con.execute("DELETE FROM calib_series WHERE run_id = $1 AND source = $2", rid, source)
    return {"ok": True}


# ================================================================= căn thời gian
def best_lag(a: np.ndarray, b: np.ndarray, min_overlap: float = 0.5) -> tuple[int, float]:
    """Tìm độ dời L (mẫu) để a[k] khớp b[k+L] nhất: |hệ số Pearson| lớn nhất trên phần chồng nhau.
    L được âm (a bắt đầu trước b) và phần chồng chỉ cần ≥ min_overlap độ dài chuỗi ngắn hơn, vì file lực
    thường dài hơn hoặc lệch ra ngoài đoạn ghi. Trả (L, r)."""
    m, n = a.size, b.size
    a = a - a.mean()
    b = b - b.mean()
    if min(m, n) < 10 or a.std() == 0 or b.std() == 0:
        raise ValueError("Tín hiệu quá ngắn hoặc phẳng")
    size = 1 << int(np.ceil(np.log2(n + m)))
    c = np.fft.irfft(np.fft.rfft(b, size) * np.conj(np.fft.rfft(a, size)), size)
    lags = np.arange(-(m - 1), n)
    sab = c[lags % size]                         # Σ a[k]·b[k+L] trên phần chồng (ngoài là 0)
    ca, ca2 = np.concatenate([[0.0], np.cumsum(a)]), np.concatenate([[0.0], np.cumsum(a * a)])
    cb, cb2 = np.concatenate([[0.0], np.cumsum(b)]), np.concatenate([[0.0], np.cumsum(b * b)])
    k0 = np.maximum(0, -lags)                    # đoạn k của a
    k1 = np.minimum(m, n - lags)
    nn = (k1 - k0).astype(float)
    sa, saa = ca[k1] - ca[k0], ca2[k1] - ca2[k0]
    sb, sbb = cb[k1 + lags] - cb[k0 + lags], cb2[k1 + lags] - cb2[k0 + lags]
    with np.errstate(divide="ignore", invalid="ignore"):
        cov = sab - sa * sb / nn
        va = saa - sa * sa / nn
        vb = sbb - sb * sb / nn
        r = cov / np.sqrt(va * vb)
    ok = (nn >= max(10, min_overlap * min(m, n))) & (va > 1e-30) & (vb > 1e-30) & np.isfinite(r)
    if not ok.any():
        raise ValueError("Hai chuỗi không đủ phần chồng nhau")
    score = np.where(ok, np.abs(r), -1)
    i = int(np.argmax(score))
    return int(lags[i]), float(r[i])


async def _ssc_grid(con, r, pad_s: float = 0.0):
    st = await _rec_state(con, r)
    if not st["t_from"]:
        raise HTTPException(409, "Chưa ghi tín hiệu của cục cho lần này")
    t0 = datetime.fromisoformat(st["t_from"]) - timedelta(seconds=pad_s)
    t1 = datetime.fromisoformat(st["t_to"]) if st["t_to"] else datetime.now(timezone.utc)
    t1 = min(t1 + timedelta(seconds=pad_s), t0 + timedelta(seconds=MAX_SPAN_S))
    t, us, rho = await _samples(con, r["sensor_id"], t0, t1)
    if t.size < 20:
        raise HTTPException(409, "Chưa có đủ mẫu đã lưu trong đoạn ghi (cục có đang gửi dữ liệu không?)")
    g0 = float(np.floor(t[0] / GRID) * GRID)
    n = int((t[-1] - g0) / GRID) + 1
    return g0, n, _bin(t, us, g0, n), _bin(t, rho, g0, n), t, us, rho


async def _auto_align(con, r, source: str) -> dict:
    s = await con.fetchrow("SELECT * FROM calib_series WHERE run_id = $1 AND source = $2", r["id"], source)
    if not s:
        raise HTTPException(404, "Chưa nhập file lực này")
    g0, n, us_g, rho_g, *_ = await _ssc_grid(con, r)
    ft = np.asarray(s["t"], float)
    ff = np.asarray(s["force_kn"], float)
    fg0 = float(ft[0])
    fn = int((ft[-1] - fg0) / GRID) + 1
    fgrid = np.interp(fg0 + np.arange(fn) * GRID, ft, ff)
    y = np.where(np.isfinite(rho_g), rho_g, us_g)
    if not np.isfinite(y).any():
        raise HTTPException(409, "Tín hiệu của cục trong đoạn ghi toàn giá trị lỗi")
    y = np.nan_to_num(y, nan=float(np.nanmedian(y)))
    try:
        lag, corr = best_lag(fgrid, y)              # fgrid[k] ứng với y[k + lag]
        offset = g0 + lag * GRID - fg0
    except ValueError as e:
        raise HTTPException(400, f"Không căn tự động được: {e}")
    await con.execute("UPDATE calib_series SET offset_s = $3, align = 'auto', corr = $4 WHERE run_id = $1 AND source = $2",
                      r["id"], source, offset, corr)
    return {"offset_s": offset, "corr": corr}


class AlignIn(BaseModel):
    source: str = "press"
    auto: bool = False
    offset_s: float | None = None     # thời điểm epoch = t_file + offset_s
    shift_s: float | None = None      # dời thêm so với hiện tại


@router.post("/calib/runs/{rid}/align")
async def align(rid: int, body: AlignIn, _=Depends(admin_user)):
    async with db.pool.acquire() as con:
        r = await _run(con, rid, "static")
        if body.auto:
            return await _auto_align(con, r, body.source)
        s = await con.fetchrow("SELECT offset_s FROM calib_series WHERE run_id = $1 AND source = $2", rid, body.source)
        if not s:
            raise HTTPException(404, "Chưa nhập file lực này")
        off = body.offset_s if body.offset_s is not None else (s["offset_s"] or 0) + (body.shift_s or 0)
        await con.execute("UPDATE calib_series SET offset_s = $3, align = 'manual' WHERE run_id = $1 AND source = $2",
                          rid, body.source, off)
    return {"offset_s": off}


# ================================================================= nén tĩnh: dữ liệu + khớp
def _series_on(s, tq: np.ndarray) -> np.ndarray:
    """Lực (kN) của chuỗi s tại các thời điểm epoch tq; ngoài khoảng file = NaN."""
    ft = np.asarray(s["t"], float) + float(s["offset_s"] or 0)
    ff = np.asarray(s["force_kn"], float)
    out = np.interp(tq, ft, ff)
    out[(tq < ft[0]) | (tq > ft[-1])] = np.nan
    return out


def _baseline(rho: np.ndarray, f: np.ndarray) -> float | None:
    """ρ lúc chưa tải: trung vị ρ ở các điểm trước khi lực lên 5% đỉnh (hoặc lực < 2% đỉnh)."""
    fm = np.nanmax(f) if np.isfinite(f).any() else 0
    if fm <= 0:
        return None
    first = np.flatnonzero(f > 0.05 * fm)
    pre = np.zeros(f.size, bool)
    if first.size:
        pre[: first[0]] = True
    pre |= np.isfinite(f) & (f < 0.02 * fm) & (np.arange(f.size) < (first[0] if first.size else f.size))
    pre &= np.isfinite(rho)
    if pre.sum() < 3:
        lo = np.isfinite(f) & (f <= np.nanpercentile(f, 5)) & np.isfinite(rho)
        if lo.sum() < 3:
            return None
        return float(np.median(rho[lo]))
    return float(np.median(rho[pre]))


def _fit(x: np.ndarray, y: np.ndarray) -> dict:
    k, c = np.polyfit(x, y, 1)
    pred = k * x + c
    ss_res = float(np.sum((y - pred) ** 2))
    ss_tot = float(np.sum((y - y.mean()) ** 2))
    return {"k": float(k), "c": float(c), "r2": 1 - ss_res / ss_tot if ss_tot > 0 else 1.0,
            "rmse": float(np.sqrt(ss_res / x.size))}


def _sub(a: np.ndarray, n: int = 1500) -> np.ndarray:
    return a if a.size <= n else a[np.linspace(0, a.size - 1, n).astype(int)]


def _smooth(x: np.ndarray, w: int) -> np.ndarray:
    if w <= 1 or x.size < w:
        return x
    k = np.ones(w) / w
    pad = np.pad(x, (w // 2, w - 1 - w // 2), mode="edge")
    return np.convolve(pad, k, mode="valid")


def _plateaus(f: np.ndarray, fmax: float, dt: float = GRID, min_s: float = 2.0) -> list[tuple[int, int]]:
    """Các đoạn giữ tải: lực gần như không đổi (|dF/dt| < 1% Fmax/s) ít nhất min_s giây và F > 3% Fmax."""
    fs = _smooth(np.nan_to_num(f, nan=0.0), max(1, int(0.5 / dt)))
    rate = np.abs(np.gradient(fs, dt))
    hold = (rate < 0.01 * fmax) & (fs > 0.03 * fmax) & np.isfinite(f)
    out, i = [], 0
    while i < hold.size:
        if hold[i]:
            j = i
            while j < hold.size and hold[j]:
                j += 1
            if (j - i) * dt >= min_s:
                # gộp với đoạn trước nếu cùng mức lực (một bậc bị gợn chia đôi)
                if out and (i - out[-1][1]) * dt < 1.0 and abs(np.nanmean(f[i:j]) - np.nanmean(f[out[-1][0]:out[-1][1]])) < 0.02 * fmax:
                    out[-1] = (out[-1][0], j)
                else:
                    out.append((i, j))
            i = j
        else:
            i += 1
    return out


def analyze_static(tq: np.ndarray, rho: np.ndarray, fp: np.ndarray, fl: np.ndarray | None, area_mm2: float) -> dict | None:
    """Phân tích tự động một lần nén: đỉnh lực, nhánh gia/dỡ tải, các bậc giữ tải, độ trễ (vòng trễ và
    trễ thời gian), lệch máy nén – load cell. fp: lực máy nén (kN), fl: lực load cell (kN) hoặc None."""
    f = fp if np.isfinite(fp).sum() >= 10 else fl
    if f is None or np.isfinite(f).sum() < 10:
        return None
    src = "press" if f is fp else "loadcell"
    fmax = float(np.nanmax(f))
    if fmax <= 0:
        return None
    ipk = int(np.nanargmax(f))
    rho0 = _baseline(rho, f)
    if rho0 is None:
        return None
    d = rho - rho0
    sig = f * 1000.0 / area_mm2
    out = {"source": src, "f_max_kn": fmax, "t_peak": float(tq[ipk]), "sigma_max_mpa": float(sig[ipk]), "rho0": rho0}
    # đỉnh: lấy trung bình đoạn giữ quanh đỉnh (lực ≥ 98% Fmax) cho ổn định
    top = np.isfinite(f) & (f >= 0.98 * fmax) & np.isfinite(d)
    out["d_rho_peak"] = float(np.mean(d[top])) if top.any() else _f(d[ipk])
    # trễ thời gian của ρ so với lực: độ dời (±5 s) làm Δρ(t + τ) tương quan với F(t) mạnh nhất
    loaded = np.flatnonzero(np.isfinite(f) & (f > 0.02 * fmax))
    if loaded.size >= 30:
        a0, a1 = loaded[0], loaded[-1] + 1
        best = (0.0, 0)
        for sh in range(-50, 51):
            lo, hi = max(a0, -sh), min(a1, f.size - sh)
            if hi - lo < 30:
                continue
            x, y = f[lo:hi], d[lo + sh:hi + sh]
            okk = np.isfinite(x) & np.isfinite(y)
            if okk.sum() < 30 or np.std(x[okk]) == 0 or np.std(y[okk]) == 0:
                continue
            rr = abs(float(np.corrcoef(x[okk], y[okk])[0, 1]))
            if rr > best[0]:
                best = (rr, sh)
        out["lag_s"] = best[1] * GRID          # dương: ρ đổi chậm hơn lực
        out["lag_corr"] = best[0]
    # lúc lực bắt đầu tăng và lúc dỡ xong (5% Fmax)
    above = np.flatnonzero(np.isfinite(f) & (f > 0.05 * fmax))
    out["t_load_start"] = float(tq[above[0]]) if above.size else None
    out["t_unload_end"] = float(tq[above[-1]]) if above.size else None
    out["load_time_s"] = float(tq[ipk] - tq[above[0]]) if above.size else None
    out["unload_time_s"] = float(tq[above[-1]] - tq[ipk]) if above.size else None

    # vòng trễ: Δρ nhánh dỡ − Δρ nhánh gia tại cùng σ (10…90% σmax)
    ok = np.isfinite(sig) & np.isfinite(d)
    li = np.flatnonzero(ok & (np.arange(f.size) <= ipk) & (f > 0.02 * fmax))
    ui = np.flatnonzero(ok & (np.arange(f.size) >= ipk) & (f > 0.02 * fmax))
    hyst = None
    if li.size >= 10 and ui.size >= 10:
        levels = np.linspace(0.1, 0.9, 9) * out["sigma_max_mpa"]

        def branch(ix):
            o = np.argsort(sig[ix], kind="stable")
            s_, d_ = sig[ix][o], d[ix][o]
            # trung bình các điểm trùng σ (bậc giữ tải) để interp không bị lệch
            us_, inv = np.unique(np.round(s_, 4), return_inverse=True)
            dm = np.bincount(inv, weights=d_) / np.bincount(inv)
            return np.interp(levels, us_, dm, left=np.nan, right=np.nan)

        dl, du = branch(li), branch(ui)
        diff = du - dl
        good = np.isfinite(diff)
        if good.any():
            span = abs(out["d_rho_peak"] or 0) or float(np.nanmax(np.abs(d)))
            k = int(np.nanargmax(np.abs(np.where(good, diff, np.nan))))
            hyst = {
                "levels_mpa": [_f(x, 4) for x in levels], "load": [_f(x) for x in dl], "unload": [_f(x) for x in du],
                "max_abs": float(abs(diff[k])), "at_mpa": float(levels[k]),
                "max_pct": float(abs(diff[k]) / span * 100) if span else None,
                # chênh lệch quy ra ứng suất: cùng Δρ thì σ dỡ tải lệch bao nhiêu (dùng độ dốc trung bình)
                "max_mpa": float(abs(diff[k]) / abs(out["d_rho_peak"]) * out["sigma_max_mpa"]) if out["d_rho_peak"] else None,
            }
            # Δρ còn lại sau khi dỡ hết (5 s cuối có lực < 2% Fmax sau đỉnh)
            after = np.flatnonzero(np.isfinite(d) & (np.arange(f.size) > ipk) & (f < 0.02 * fmax))
            if after.size >= 20:
                hyst["residual"] = float(np.median(d[after[-50:]]))
                hyst["residual_pct"] = float(abs(hyst["residual"]) / span * 100) if span else None
    out["hysteresis"] = hyst

    # các bậc giữ tải: tự gán F (máy nén, load cell), σ, ρ, Δρ
    steps = []
    for a, b in _plateaus(f, fmax):
        m = slice(a + int(0.2 * (b - a)), b - int(0.2 * (b - a)) or b)   # bỏ 20% đầu/cuối bậc
        fpm = float(np.nanmean(fp[m])) if np.isfinite(fp[m]).any() else None
        flm = float(np.nanmean(fl[m])) if fl is not None and np.isfinite(fl[m]).any() else None
        fm = fpm if src == "press" else flm
        steps.append({
            "t_from": float(tq[a]), "t_to": float(tq[b - 1]), "dur_s": float((b - a) * GRID),
            "branch": "peak" if np.nanmean(f[a:b]) >= 0.97 * fmax else ("load" if b <= ipk else "unload"),
            "f_press_kn": _f(fpm), "f_loadcell_kn": _f(flm),
            "diff_kn": _f(flm - fpm) if fpm is not None and flm is not None else None,
            "diff_pct": _f((flm - fpm) / fpm * 100) if fpm and flm is not None else None,
            "sigma_mpa": _f(fm * 1000 / area_mm2) if fm is not None else None,
            "rho": _f(np.nanmean(rho[m])), "d_rho": _f(np.nanmean(d[m])), "rho_std": _f(np.nanstd(rho[m])),
        })
    out["steps"] = steps
    # có bậc giữ tải ở cả hai nhánh: vòng trễ tính trên các bậc (chính xác hơn đường liên tục)
    ls = [x for x in steps if x["branch"] == "load" and x["sigma_mpa"] is not None]
    us_ = [x for x in steps if x["branch"] == "unload" and x["sigma_mpa"] is not None]
    if len(ls) >= 2 and len(us_) >= 2 and out["hysteresis"] is not None:
        pairs = []
        for u in us_:
            l = min(ls, key=lambda x: abs(x["sigma_mpa"] - u["sigma_mpa"]))
            if abs(l["sigma_mpa"] - u["sigma_mpa"]) <= 0.03 * out["sigma_max_mpa"]:
                pairs.append((u["sigma_mpa"], u["d_rho"] - l["d_rho"]))
        if pairs:
            h = out["hysteresis"]
            span = abs(out["d_rho_peak"] or 0)
            sm, dm = max(pairs, key=lambda p: abs(p[1]))
            h.update({"from_steps": True, "max_abs": abs(dm), "at_mpa": sm,
                      "max_pct": abs(dm) / span * 100 if span else None,
                      "max_mpa": abs(dm) / span * out["sigma_max_mpa"] if span else None,
                      "pairs": [[_f(a, 4), _f(b)] for a, b in sorted(pairs)]})

    # máy nén – load cell: tại đỉnh và trên toàn bộ đoạn có tải
    if fl is not None and np.isfinite(fl).sum() >= 10 and np.isfinite(fp).sum() >= 10:
        both = np.isfinite(fp) & np.isfinite(fl) & (fp > 0.05 * fmax)
        cmp = {"f_max_press": float(np.nanmax(fp)), "f_max_loadcell": float(np.nanmax(fl))}
        cmp["peak_diff_kn"] = cmp["f_max_loadcell"] - cmp["f_max_press"]
        cmp["peak_diff_pct"] = cmp["peak_diff_kn"] / cmp["f_max_press"] * 100 if cmp["f_max_press"] else None
        cmp["peak_dt_s"] = float(tq[int(np.nanargmax(fl))] - tq[int(np.nanargmax(fp))])
        if both.sum() >= 10:
            diff = fl[both] - fp[both]
            j = int(np.argmax(np.abs(diff)))
            cmp.update({"max_diff_kn": float(diff[j]), "max_diff_pct": float(diff[j] / fp[both][j] * 100),
                        "at_kn": float(fp[both][j]), "mean_diff_kn": float(np.mean(diff)),
                        "mean_diff_pct": float(np.mean(diff / fp[both]) * 100),
                        "rms_diff_kn": float(np.sqrt(np.mean(diff ** 2)))})
        out["press_vs_loadcell"] = cmp
    return out


@router.get("/calib/runs/{rid}/static")
async def static_view(rid: int, _=Depends(current_user)):
    async with db.pool.acquire() as con:
        r = await _run(con, rid, "static")
        st = await _rec_state(con, r)
        series = await con.fetch("SELECT * FROM calib_series WHERE run_id = $1 ORDER BY source DESC", rid)
        models = await con.fetch("SELECT * FROM calib_models WHERE run_id = $1 ORDER BY id DESC", rid)
        out = {**_row(r), **st, "series": [], "models": [_row(m) for m in models], "trace": None}
        for s in series:
            ft = np.asarray(s["t"], float)
            ff = np.asarray(s["force_kn"], float)
            out["series"].append({
                "source": s["source"], "filename": s["filename"], "unit": s["unit"], "scale": s["scale"],
                "absolute": s["absolute"], "rows": int(ft.size), "duration_s": _f(ft[-1] - ft[0], 2),
                "f_max_kn": _f(ff.max(), 3), "offset_s": _f(s["offset_s"], 3), "align": s["align"],
                "corr": _f(s["corr"], 4),
                "t_start": _f(ft[0] + (s["offset_s"] or 0), 3) if s["offset_s"] is not None else None})
        if st["t_from"]:
            try:
                g0, n, us_g, rho_g, *_ = await _ssc_grid(con, r, pad_s=0)
            except HTTPException:
                return out
            tq = g0 + np.arange(n) * GRID
            idx = _sub(np.arange(n), 3000)
            tr = {"t": [_f(x, 2) for x in tq[idx]], "us": [_f(x) for x in us_g[idx]], "rho": [_f(x) for x in rho_g[idx]]}
            full = {}
            for s in series:
                if s["offset_s"] is not None:
                    full[s["source"]] = _series_on(s, tq)
                    tr[s["source"]] = [_f(x, 4) for x in full[s["source"]][idx]]
            out["trace"] = tr
            nan = np.full(n, np.nan)
            if full and r["load_area_mm2"]:
                rho_use = rho_g if np.isfinite(rho_g).any() else us_g
                out["analysis"] = analyze_static(tq, rho_use, full.get("press", nan), full.get("loadcell"),
                                                 float(r["load_area_mm2"]))
    return out


class FitStaticIn(BaseModel):
    source: str = "press"                 # lực dùng để tính σ: press | loadcell
    branch: str = "loading"               # loading = chỉ nhánh gia tải; all = cả gia và dỡ tải
    sigma_max_mpa: float | None = None    # bỏ điểm có σ lớn hơn (mặc định 20% fc nếu biết fc)


def _compare(con_rows, tq):
    """So lực máy nén với load cell trên cùng trục thời gian."""
    rows = {s["source"]: s for s in con_rows}
    if "press" not in rows or "loadcell" not in rows:
        return None
    if rows["press"]["offset_s"] is None or rows["loadcell"]["offset_s"] is None:
        return None
    fp = _series_on(rows["press"], tq)
    fl = _series_on(rows["loadcell"], tq)
    ok = np.isfinite(fp) & np.isfinite(fl)
    if ok.sum() < 10:
        return None
    fit = _fit(fp[ok], fl[ok])
    diff = fl[ok] - fp[ok]
    fmax = float(np.nanmax(fp[ok]))
    return {"slope": fit["k"], "offset_kn": fit["c"], "r2": fit["r2"], "max_diff_kn": float(np.max(np.abs(diff))),
            "mean_diff_kn": float(np.mean(diff)), "max_diff_pct": float(np.max(np.abs(diff)) / fmax * 100) if fmax > 0 else None,
            "n": int(ok.sum()), "points": [[_f(a, 3), _f(b, 3)] for a, b in zip(_sub(fp[ok], 300), _sub(fl[ok], 300))]}


@router.post("/calib/runs/{rid}/fit-static")
async def fit_static(rid: int, body: FitStaticIn, _=Depends(admin_user)):
    async with db.pool.acquire() as con:
        r = await _run(con, rid, "static")
        series = await con.fetch("SELECT * FROM calib_series WHERE run_id = $1", rid)
        s = next((x for x in series if x["source"] == body.source), None)
        if not s:
            raise HTTPException(400, "Chưa nhập file lực máy nén" if body.source == "press" else "Chưa nhập file lực load cell")
        if s["offset_s"] is None:
            raise HTTPException(400, "Chưa căn thời gian file lực với tín hiệu cục")
        g0, n, us_g, rho_g, *_ = await _ssc_grid(con, r)
    tq = g0 + np.arange(n) * GRID
    f = _series_on(s, tq)
    area = float(r["load_area_mm2"] or 0)
    if area <= 0:
        raise HTTPException(400, "Cục chưa có diện tích chịu nén")
    sigma = f * 1000.0 / area                       # kN → N, chia mm² = MPa
    rho0 = _baseline(rho_g, f)
    if rho0 is None:
        raise HTTPException(400, "Không tìm được đoạn chưa tải để lấy ρ(0): ghi từ trước lúc gia tải")
    ok = np.isfinite(sigma) & np.isfinite(rho_g)
    if body.branch == "loading":
        ipk = int(np.nanargmax(np.where(ok, f, -np.inf)))
        ok &= np.arange(n) <= ipk
    lim = body.sigma_max_mpa
    if lim is None and r["fc_mpa"]:
        lim = 0.2 * float(r["fc_mpa"])
    if lim:
        ok &= sigma <= lim
    if ok.sum() < 10 or np.ptp(sigma[ok]) <= 0:
        raise HTTPException(400, "Quá ít điểm có tải để khớp (kiểm tra căn thời gian và giới hạn σ)")
    x, d = sigma[ok], rho_g[ok] - rho0
    fit = _fit(x, d)
    if fit["k"] == 0:
        raise HTTPException(400, "ρ không đổi theo tải: không khớp được")
    rmse_mpa = float(np.sqrt(np.mean(((d - fit["c"]) / fit["k"] - x) ** 2)))
    # nhiệt độ lúc thí nghiệm: trung bình env_samples trong đoạn ghi
    async with db.pool.acquire() as con:
        temp = await con.fetchval(
            "SELECT avg(temp) FROM env_samples WHERE sensor_id = $1 AND time BETWEEN $2 AND $3",
            r["sensor_id"], datetime.fromtimestamp(tq[0], timezone.utc), datetime.fromtimestamp(tq[-1], timezone.utc))
        t_c = float(temp) if temp is not None else 20.0
        w = float(r["moisture_pct"] or 0)
        comp = _compare(series, tq)
        by = {x["source"]: x for x in series if x["offset_s"] is not None}
        analysis = analyze_static(tq, rho_g, _series_on(by["press"], tq) if "press" in by else np.full(n, np.nan),
                                  _series_on(by["loadcell"], tq) if "loadcell" in by else None, area)
        # điểm dỡ tải để vẽ vòng trễ
        all_ok = np.isfinite(sigma) & np.isfinite(rho_g)
        ipk = int(np.nanargmax(np.where(all_ok, f, -np.inf)))
        unl = all_ok & (np.arange(n) > ipk)
        params = {
            "intercept": fit["c"], "source": body.source, "branch": body.branch, "sigma_max_mpa": lim,
            "offset_s": s["offset_s"], "n_points": int(ok.sum()), "f_max_kn": _f(np.nanmax(f), 3),
            "sigma_peak_mpa": _f(np.nanmax(sigma), 4),
            "points": [[_f(a, 4), _f(b, 6)] for a, b in zip(_sub(x, 400), _sub(d, 400))],
            "unloading": [[_f(a, 4), _f(b, 6)] for a, b in zip(_sub(sigma[unl], 300), _sub(rho_g[unl] - rho0, 300))],
            "loadcell": comp,
            "analysis": analysis,
        }
        m = await con.fetchrow(
            """INSERT INTO calib_models (sensor_id, run_id, kind, k, rho0, rho0_ref, temp, moisture, r2, rmse_mpa, params)
               VALUES ($1,$2,'static',$3,$4,$5,$6,$7,$8,$9,$10::jsonb) RETURNING *""",
            r["sensor_id"], rid, fit["k"], rho0, rho0_to_ref(rho0, t_c, w) if rho0 > 0 else None, t_c, w,
            fit["r2"], rmse_mpa, json.dumps(params))
        await con.execute("UPDATE calib_runs SET status = 'fitted' WHERE id = $1", rid)
    return _row(m)


# ================================================================= va đập
class DropIn(BaseModel):
    height_m: float = Field(gt=0, le=20)
    mass_kg: float | None = Field(None, gt=0, le=1000)
    note: str = Field("", max_length=500)
    t_mark: datetime | None = None          # mặc định: lúc bấm


PRE = (-6.0, -1.5)       # cửa sổ lấy mức nền trước mốc (s)
SEARCH = (-2.0, 4.0)     # cửa sổ tìm đỉnh quanh mốc (s)
POST = (6.0, 11.0)       # cửa sổ đo độ lệch còn lại sau va đập (s)


def impact_metrics(t: np.ndarray, us: np.ndarray, rho: np.ndarray, tm: float) -> dict:
    """Chỉ số của một lần thả quanh mốc tm (giây epoch)."""
    rel = t - tm
    use_rho = np.isfinite(rho).sum() > 0.8 * max(1, np.isfinite(us).sum())
    y = rho if use_rho else us
    pre = (rel >= PRE[0]) & (rel < PRE[1]) & np.isfinite(y)
    srch = (rel >= SEARCH[0]) & (rel <= SEARCH[1]) & np.isfinite(y)
    if pre.sum() < 20 or srch.sum() < 20:
        return {"status": "no_data"}
    base = float(np.median(y[pre]))
    noise = float(np.median(np.abs(y[pre] - base)) * 1.4826) or 1e-12
    d = y - base
    i_s = np.flatnonzero(srch)
    ip = int(i_s[np.argmax(np.abs(d[i_s]))])
    peak = float(d[ip])
    us_base = float(np.nanmedian(us[pre & np.isfinite(us)])) if np.isfinite(us[pre]).any() else np.nan
    us_peak = float(us[ip] - us_base) if np.isfinite(us[ip]) else np.nan
    post = (rel >= POST[0]) & (rel <= POST[1]) & np.isfinite(y)
    residual = float(np.median(d[post])) if post.sum() >= 10 else None
    # hồi phục: lần đầu sau đỉnh mà |Δ - dư| < 10% |đỉnh - dư|
    rest = residual or 0.0
    thr = 0.1 * abs(peak - rest)
    after = np.flatnonzero((np.arange(t.size) > ip) & np.isfinite(y) & (np.abs(d - rest) < thr))
    recovery = float(t[after[0]] - t[ip]) if after.size else None
    # bề rộng nửa đỉnh
    half = np.abs(d) >= abs(peak) / 2
    lo, hi = ip, ip
    while lo > 0 and half[lo - 1]:
        lo -= 1
    while hi < t.size - 1 and half[hi + 1]:
        hi += 1
    win = (rel >= rel[ip] - 1.0) & (rel <= rel[ip] + 4.0)
    tr_idx = np.flatnonzero(win)
    return {
        "status": "ok" if abs(peak) >= 5 * noise else "weak",
        "quantity": "rho" if use_rho else "us",
        "base": base, "peak": peak, "peak_us": _f(us_peak), "residual": residual, "noise": noise,
        "snr": abs(peak) / noise, "t_peak": float(t[ip]), "dt_peak_s": float(rel[ip]),
        "recovery_s": recovery, "fwhm_s": float(t[hi] - t[lo]) if hi > lo else 0.0,
        "trace": {"t": [_f(x, 3) for x in rel[tr_idx]], "d": [_f(x) for x in d[tr_idx]]},
    }


def _drop_row(d, mass_default: float | None) -> dict:
    out = _row(d)
    m = d["mass_kg"]
    h = d["height_m"]
    out["energy_j"] = m * G * h
    out["velocity_ms"] = math.sqrt(2 * G * h)
    out["momentum_kgms"] = m * out["velocity_ms"]
    return out


async def _drop_metrics(con, r, d) -> dict:
    """Chỉ số của một lần thả. Lưu lại khi dữ liệu sau mốc đã đủ (mốc + 11 s + 3 s trễ đường truyền)."""
    if d["metrics"]:
        return _js(d["metrics"])
    tm = d["t_mark"].timestamp()
    t, us, rho = await _samples(con, r["sensor_id"], d["t_mark"] + timedelta(seconds=PRE[0] - 0.5),
                                d["t_mark"] + timedelta(seconds=POST[1] + 0.5))
    met = impact_metrics(t, us, rho, tm)
    if datetime.now(timezone.utc).timestamp() > tm + POST[1] + 3:
        await con.execute("UPDATE calib_drops SET metrics = $2::jsonb WHERE id = $1", d["id"], json.dumps(met))
    else:
        met["provisional"] = True
        if met["status"] == "no_data":
            met["status"] = "pending"
    return met


@router.post("/calib/runs/{rid}/drops")
async def add_drop(rid: int, body: DropIn, _=Depends(admin_user)):
    async with db.pool.acquire() as con:
        r = await _run(con, rid, "impact")
        p = _js(r["params"])
        mass = body.mass_kg or p.get("mass_kg")
        if not mass:
            raise HTTPException(400, "Nhập khối lượng quả nặng (kg)")
        st = await _rec_state(con, r)
        if not st["recording"] and body.t_mark is None:
            raise HTTPException(409, "Bấm Bắt đầu ghi trước khi thả")
        d = await con.fetchrow(
            "INSERT INTO calib_drops (run_id, mass_kg, height_m, t_mark, note) VALUES ($1,$2,$3,$4,$5) RETURNING *",
            rid, float(mass), body.height_m, body.t_mark or datetime.now(timezone.utc), body.note)
    return _drop_row(d, mass)


@router.delete("/calib/drops/{did}")
async def delete_drop(did: int, _=Depends(admin_user)):
    async with db.pool.acquire() as con:
        await con.execute("DELETE FROM calib_drops WHERE id = $1", did)
    return {"ok": True}


class DropShift(BaseModel):
    shift_s: float = Field(ge=-30, le=30)


@router.post("/calib/drops/{did}/shift")
async def shift_drop(did: int, body: DropShift, _=Depends(admin_user)):
    """Dời mốc thả (bấm sớm/muộn hơn lúc quả nặng chạm cục) rồi tính lại."""
    async with db.pool.acquire() as con:
        await con.execute(
            "UPDATE calib_drops SET t_mark = t_mark + make_interval(secs => $2), metrics = NULL WHERE id = $1",
            did, body.shift_s)
    return {"ok": True}


@router.get("/calib/runs/{rid}/impact")
async def impact_view(rid: int, _=Depends(current_user)):
    async with db.pool.acquire() as con:
        r = await _run(con, rid, "impact")
        st = await _rec_state(con, r)
        drops = await con.fetch("SELECT * FROM calib_drops WHERE run_id = $1 ORDER BY t_mark", rid)
        models = await con.fetch("SELECT * FROM calib_models WHERE run_id = $1 ORDER BY id DESC", rid)
        p = _js(r["params"])
        out_drops = []
        for d in drops:
            row = _drop_row(d, p.get("mass_kg"))
            row["metrics"] = await _drop_metrics(con, r, d)
            out_drops.append(row)
    return {**_row(r), **st, "drops": out_drops, "models": [_row(m) for m in models]}


class FitImpactIn(BaseModel):
    x: str = "energy"            # energy | velocity | momentum
    use: str = "peak"            # peak | residual


@router.post("/calib/runs/{rid}/fit-impact")
async def fit_impact(rid: int, body: FitImpactIn, _=Depends(admin_user)):
    xkey = {"energy": "energy_j", "velocity": "velocity_ms", "momentum": "momentum_kgms"}.get(body.x)
    if not xkey or body.use not in ("peak", "residual"):
        raise HTTPException(400, "Tham số khớp không hợp lệ")
    view = await impact_view(rid)
    pts = [(d[xkey], d["metrics"][body.use], d["id"]) for d in view["drops"]
           if d["metrics"] and d["metrics"].get("status") == "ok" and d["metrics"].get(body.use) is not None]
    if len(pts) < 2 or len({round(p[0], 9) for p in pts}) < 2:
        raise HTTPException(400, "Cần ít nhất 2 lần thả ở 2 độ cao khác nhau có tín hiệu rõ")
    x = np.array([p[0] for p in pts], float)
    y = np.array([p[1] for p in pts], float)
    lin = _fit(x, y)
    through0 = float(np.sum(x * y) / np.sum(x * x))
    power = None
    sign = np.sign(np.median(y))
    if np.all(sign * y > 0) and np.all(x > 0):
        b, la = np.polyfit(np.log(x), np.log(sign * y), 1)
        power = {"a": float(sign * math.exp(la)), "b": float(b)}
    q = next((d["metrics"]["quantity"] for d in view["drops"] if d["metrics"] and d["metrics"].get("quantity")), "rho")
    params = {"x": body.x, "use": body.use, "quantity": q, "intercept": lin["c"], "slope_origin": through0,
              "power": power, "rmse": lin["rmse"], "points": [[_f(a), _f(b), i] for a, b, i in pts]}
    async with db.pool.acquire() as con:
        m = await con.fetchrow(
            """INSERT INTO calib_models (sensor_id, run_id, kind, k, r2, params)
               VALUES ($1,$2,'impact',$3,$4,$5::jsonb) RETURNING *""",
            view["sensor_id"], rid, lin["k"], lin["r2"], json.dumps(params))
        await con.execute("UPDATE calib_runs SET status = 'fitted' WHERE id = $1", rid)
    return _row(m)


# ================================================================= file mẫu
@router.get("/calib/template.csv")
async def template(_=Depends(current_user)):
    from fastapi.responses import Response
    lines = ["Thoi gian (s);Luc (kN)"] + [f"{i * 0.5:.1f};{min(i * 0.5, 60) * 0.5 if i <= 120 else max(0, 30 - (i - 120) * 0.25):.2f}"
                                          for i in range(0, 241)]
    return Response("\n".join(lines) + "\n", media_type="text/csv",
                    headers={"Content-Disposition": 'attachment; filename="mau_file_luc_may_nen.csv"'})
