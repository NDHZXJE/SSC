"""Hiệu chuẩn theo loại thí nghiệm (nén tĩnh có file lực, va đập thả quả nặng).

Quy trình nén tĩnh:
  1. Tạo lần hiệu chuẩn kind='static' (POST /api/calib/runs trong main.py) rồi bấm Bắt đầu ghi:
     server mở một đoạn ghi (recordings) 100 mẫu/giây cho cục.
  2. Chạy máy nén. Xong bấm Dừng ghi.
  3. Import file lực của máy nén (CSV/Excel): chọn cột thời gian, cột lực, cột load cell đối chiếu.
     Thời gian có thể là giây kể từ lúc bắt đầu (cộng vào t_from của đoạn ghi) hoặc giờ tuyệt đối.
  4. Căn thời gian: offset_s dời đường lực; /align dò tự động bằng tương quan lực với ρ (hoặc Us).
  5. /static-steps tìm các đoạn giữ tải, ghi thành calib_steps (branch up/down), so lực máy nén với
     load cell; sau đó /calib/runs/{id}/fit (main.py) khớp Δρ = K·σ như cũ.

Va đập: ghi tín hiệu trong lúc thả quả nặng; /impacts/detect tách từng xung trên đoạn ghi và đo đỉnh ΔUs,
Δρ, thời gian lên, thời gian hồi, diện tích xung, độ lệch còn lại; năng lượng E = m·g·h.
"""
from __future__ import annotations

import csv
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

router = APIRouter(prefix="/api")
G = 9.81
FORCE_UNITS = {"kN": 1.0, "N": 1e-3, "kgf": G * 1e-3, "tf": G, "MN": 1e3}
TIME_UNITS = {"s": 1.0, "ms": 1e-3, "min": 60.0}
MAX_ROWS = 2_000_000


def _row(r):
    return {k: (v.isoformat() if isinstance(v, (datetime, date)) else v) for k, v in dict(r).items()}


def _params(v) -> dict:
    if isinstance(v, str):
        try:
            v = json.loads(v)
        except ValueError:
            v = {}
    return dict(v or {})


def _f(x):
    if x is None:
        return None
    x = float(x)
    return None if math.isnan(x) or math.isinf(x) else x


async def _run(con, rid: int):
    r = await con.fetchrow(
        """SELECT r.*, s.load_area_mm2, s.code, rec.t_from AS rec_from, rec.t_to AS rec_to, rec.rate_sps
           FROM calib_runs r JOIN sensors s ON s.id = r.sensor_id
           LEFT JOIN recordings rec ON rec.id = r.recording_id WHERE r.id = $1""", rid)
    if not r:
        raise HTTPException(404, "Không tìm thấy lần hiệu chuẩn")
    return r


def _area(run) -> float:
    return float(run["area_mm2"] or run["load_area_mm2"])


# ------------------------------------------------------------------ ghi tín hiệu cho lần hiệu chuẩn
class RecIn(BaseModel):
    rate_sps: int = 100


@router.post("/calib/runs/{rid}/record/start")
async def record_start(rid: int, body: RecIn, user=Depends(admin_user)):
    async with db.pool.acquire() as con:
        run = await _run(con, rid)
        if run["recording_id"] and run["rec_to"] is None:
            raise HTTPException(409, "Lần hiệu chuẩn này đang ghi")
    kind = {"static": "Nén tĩnh", "impact": "Va đập"}.get(run["kind"], "Hiệu chuẩn")
    rec = await recordings.start_recording(
        run["sensor_id"], recordings.RecordIn(rate_sps=body.rate_sps, name=f"{kind} #{rid}", note=run["note"] or ""), user)
    async with db.pool.acquire() as con:
        await con.execute("UPDATE calib_runs SET recording_id = $2 WHERE id = $1", rid, rec["id"])
    return rec


@router.post("/calib/runs/{rid}/record/stop")
async def record_stop(rid: int, user=Depends(admin_user)):
    async with db.pool.acquire() as con:
        run = await _run(con, rid)
    if not run["recording_id"]:
        raise HTTPException(400, "Lần hiệu chuẩn này chưa ghi tín hiệu")
    return await recordings.stop_recording(run["recording_id"], user)


# ------------------------------------------------------------------ đọc file lực
def _num(s: str):
    s = str(s).strip().replace(" ", "").replace(" ", "")
    if not s:
        return None
    if "," in s and "." not in s:
        s = s.replace(",", ".")
    elif "," in s and "." in s:          # 1,234.5 hoặc 1.234,5
        s = s.replace(".", "").replace(",", ".") if s.rfind(",") > s.rfind(".") else s.replace(",", "")
    try:
        v = float(s)
    except ValueError:
        return None
    return v if math.isfinite(v) else None


TIME_RE = re.compile(r"^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}[ T]\d{1,2}:\d{2}|^\d{1,2}:\d{2}(:\d{2}([.,]\d+)?)?$")


def _read_table(raw: bytes, filename: str) -> tuple[list[str], list[list[str]]]:
    """Đọc CSV/TXT/Excel thành header + các dòng dữ liệu (chuỗi). Tự bỏ các dòng thông tin ở đầu file."""
    name = (filename or "").lower()
    if name.endswith((".xlsx", ".xlsm", ".xls")):
        df = pd.read_excel(io.BytesIO(raw), header=None, dtype=str)
    else:
        text = None
        for enc in ("utf-8-sig", "utf-16", "cp1258", "latin-1"):
            try:
                text = raw.decode(enc)
                break
            except UnicodeDecodeError:
                continue
        lines = [ln for ln in text.splitlines() if ln.strip()][:MAX_ROWS]
        sample = "\n".join(lines[-50:])
        nl = sample.count("\n") + 1
        # ưu tiên tab, rồi ';' (file kiểu châu Âu dùng ',' làm dấu thập phân), cuối cùng ','
        sep = next((c for c in ("\t", ";", ",") if sample.count(c) >= nl), "")
        if not sep:
            parsed = [ln.split() for ln in lines]
        else:
            parsed = list(csv.reader(lines, delimiter=sep))
        width = max(len(r) for r in parsed)
        df = pd.DataFrame([r + [""] * (width - len(r)) for r in parsed], dtype=str)
    df = df.fillna("")
    rows = df.values.tolist()[:MAX_ROWS]

    def is_data(row):
        return sum(1 for c in row if _num(c) is not None or TIME_RE.match(str(c).strip())) >= 2

    start = next((i for i in range(len(rows)) if all(is_data(r) for r in rows[i:i + 5]) and i + 5 <= len(rows)), None)
    if start is None:
        raise HTTPException(400, "Không tìm thấy bảng số liệu trong file (cần ít nhất 2 cột số)")
    ncol = len(rows[start])
    head = rows[start - 1] if start > 0 and not is_data(rows[start - 1]) else None
    cols = [(str(head[j]).strip() if head and str(head[j]).strip() else f"Cột {j + 1}") for j in range(ncol)]
    data = [r for r in rows[start:] if is_data(r)]
    return cols, data


def _guess(cols: list[str], data: list[list[str]]) -> dict:
    low = [c.lower() for c in cols]

    def find(keys, skip=()):
        for j, c in enumerate(low):
            if j not in skip and any(k in c for k in keys):
                return j
        return None

    t = find(("time", "thời gian", "thoi gian", "giây", "sec", "(s)", "ms", "date", "giờ"))
    if t is None:
        for j in range(len(cols)):
            v = [_num(r[j]) for r in data[:200]]
            v = [x for x in v if x is not None]
            if len(v) > 5 and all(b >= a for a, b in zip(v, v[1:])):
                t = j
                break
    ref = find(("load cell", "loadcell", "cell", "đối chiếu", "doi chieu", "ref", "lc"), skip=(t,))
    press = find(("lực", "luc", "force", "load", "tải", "kn", "press"), skip=(t, ref))
    if press is None:
        press = next((j for j in range(len(cols)) if j not in (t, ref)), None)
    return {"time": t, "press": press, "ref": ref}


def _time_values(col: list[str], unit: str, tz_h: float):
    """Trả (giá trị giây, 'elapsed'|'abs'). Giờ tuyệt đối không có múi giờ được hiểu theo tz_h."""
    nums = [_num(c) for c in col]
    if sum(v is not None for v in nums) >= 0.9 * len(nums):
        k = TIME_UNITS.get(unit, 1.0)
        return np.array([np.nan if v is None else v * k for v in nums]), "elapsed"
    ser = pd.Series(col).astype(str).str.strip().str.replace(",", ".", regex=False)
    iso = ser.str.match(r"^\d{4}[-/.]").mean() > 0.5          # 2026-12-08 ...: năm trước, không đảo ngày/tháng
    ts = pd.to_datetime(ser, errors="coerce", dayfirst=not iso, format="mixed")
    if ts.isna().mean() > 0.1:
        raise HTTPException(400, "Cột thời gian không đọc được (cần số giây hoặc ngày giờ)")
    if ts.dt.tz is None:
        ts = ts.dt.tz_localize(timezone(timedelta(hours=tz_h)))
    return ts.map(lambda x: x.timestamp() if pd.notna(x) else np.nan).to_numpy(float), "abs"


@router.post("/calib/runs/{rid}/force/preview")
async def force_preview(rid: int, file: UploadFile = File(...), _=Depends(admin_user)):
    cols, data = _read_table(await file.read(), file.filename)
    return {"columns": cols, "rows": data[:15], "n": len(data), "guess": _guess(cols, data)}


@router.post("/calib/runs/{rid}/force")
async def force_import(rid: int, file: UploadFile = File(...), time_col: int = Form(...), press_col: int = Form(...),
                       ref_col: int = Form(-1), unit: str = Form("kN"), ref_unit: str = Form("kN"),
                       time_unit: str = Form("s"), tz_h: float = Form(7.0), _=Depends(admin_user)):
    async with db.pool.acquire() as con:
        run = await _run(con, rid)
    if unit not in FORCE_UNITS or ref_unit not in FORCE_UNITS:
        raise HTTPException(400, "Đơn vị lực không hỗ trợ")
    cols, data = _read_table(await file.read(), file.filename)
    n = len(cols)
    for c in (time_col, press_col) + ((ref_col,) if ref_col >= 0 else ()):
        if not 0 <= c < n:
            raise HTTPException(400, "Chọn cột không hợp lệ")
    col = lambda j: [r[j] if j < len(r) else "" for r in data]
    t, tkind = _time_values(col(time_col), time_unit, tz_h)
    press = np.array([np.nan if v is None else v for v in map(_num, col(press_col))]) * FORCE_UNITS[unit]
    ref = (np.array([np.nan if v is None else v for v in map(_num, col(ref_col))]) * FORCE_UNITS[ref_unit]
           if ref_col >= 0 else np.full(len(t), np.nan))
    ok = np.isfinite(t) & (np.isfinite(press) | np.isfinite(ref))
    t, press, ref = t[ok], press[ok], ref[ok]
    if len(t) < 5:
        raise HTTPException(400, "File có quá ít dòng hợp lệ")
    order = np.argsort(t, kind="stable")
    t, press, ref = t[order], press[order], ref[order]
    if tkind == "elapsed":
        if not run["rec_from"]:
            raise HTTPException(400, "Thời gian trong file tính từ lúc bắt đầu, nên cần ghi tín hiệu trước khi import")
        t = t - t[0] + run["rec_from"].timestamp()
    recs = [(rid, float(a), _f(b), _f(c)) for a, b, c in zip(t, press, ref)]
    params = _params(run["params"])
    params["force_file"] = {"name": file.filename, "n": len(recs), "time": tkind, "unit": unit,
                            "cols": [cols[time_col], cols[press_col], cols[ref_col] if ref_col >= 0 else None],
                            "has_ref": bool(np.isfinite(ref).any())}
    async with db.pool.acquire() as con:
        async with con.transaction():
            await con.execute("DELETE FROM calib_force WHERE run_id = $1", rid)
            await con.copy_records_to_table("calib_force", records=recs, columns=["run_id", "t", "press_kn", "ref_kn"])
            await con.execute("UPDATE calib_runs SET params = $2::jsonb, offset_s = 0 WHERE id = $1", rid, json.dumps(params))
    out = {"n": len(recs), "time": tkind, "t_from": float(t[0]), "t_to": float(t[-1]),
           "max_kn": _f(np.nanmax(press)) if np.isfinite(press).any() else None, "has_ref": params["force_file"]["has_ref"]}
    if run["recording_id"]:
        try:
            out["auto_offset"] = (await align(rid, _))["offset_s"]
        except HTTPException:
            pass
    return out


# ------------------------------------------------------------------ tín hiệu + lực trên cùng trục thời gian
async def _signal(con, run):
    if not run["recording_id"]:
        raise HTTPException(400, "Lần hiệu chuẩn này chưa ghi tín hiệu")
    t_to = run["rec_to"] or datetime.now(timezone.utc)
    rows = await con.fetch(
        """SELECT extract(epoch FROM time) AS t, us, rho FROM samples
           WHERE sensor_id = $1 AND time >= $2 AND time <= $3 ORDER BY time""",
        run["sensor_id"], run["rec_from"], t_to)
    if not rows:
        raise HTTPException(409, "Đoạn ghi chưa có mẫu nào")
    a = np.array([[r["t"], np.nan if r["us"] is None else r["us"], np.nan if r["rho"] is None else r["rho"]]
                  for r in rows], dtype=float)
    return a[:, 0], a[:, 1], a[:, 2]


async def _force(con, rid):
    rows = await con.fetch("SELECT t, press_kn, ref_kn FROM calib_force WHERE run_id = $1 ORDER BY t", rid)
    if not rows:
        return None
    a = np.array([[r["t"], np.nan if r["press_kn"] is None else r["press_kn"],
                   np.nan if r["ref_kn"] is None else r["ref_kn"]] for r in rows], dtype=float)
    return a[:, 0], a[:, 1], a[:, 2]


def _bin(t, x, t0, dt, n):
    idx = np.floor((t - t0) / dt).astype(int)
    m = (idx >= 0) & (idx < n) & np.isfinite(x)
    s = np.bincount(idx[m], x[m], n)
    c = np.bincount(idx[m], None, n)
    with np.errstate(invalid="ignore"):
        return np.where(c > 0, s / np.maximum(c, 1), np.nan)


def _interp(tg, t, x):
    m = np.isfinite(x)
    if m.sum() < 2:
        return np.full(len(tg), np.nan)
    y = np.interp(tg, t[m], x[m])
    y[(tg < t[m][0]) | (tg > t[m][-1])] = np.nan
    return y


def _grid(ts, us, rho, dt):
    t0 = ts[0]
    n = int((ts[-1] - t0) / dt) + 1
    tg = t0 + (np.arange(n) + 0.5) * dt
    return tg, _bin(ts, us, t0, dt, n), _bin(ts, rho, t0, dt, n)


def _main_signal(us_g, rho_g):
    """ρ nếu có (cục đã khai báo kích thước), không thì Us."""
    return (rho_g, "rho") if np.isfinite(rho_g).sum() > 0.5 * len(rho_g) else (us_g, "us")


@router.get("/calib/runs/{rid}/series")
async def series(rid: int, max_points: int = 3000, _=Depends(current_user)):
    async with db.pool.acquire() as con:
        run = await _run(con, rid)
        ts, us, rho = await _signal(con, run)
        fr = await _force(con, rid)
    dur = ts[-1] - ts[0]
    dt = max(dur / max(max_points, 100), 1.0 / (run["rate_sps"] or 100))
    tg, us_g, rho_g = _grid(ts, us, rho, dt)
    out = {"t0": float(ts[0]), "dt": dt, "t": [round(float(x - ts[0]), 3) for x in tg],
           "us": [_f(x) for x in us_g], "rho": [_f(x) for x in rho_g], "offset_s": run["offset_s"],
           "area_mm2": _area(run)}
    if fr:
        tf, p, r = fr
        tf = tf + run["offset_s"]
        out["press"] = [_f(x) for x in _interp(tg, tf, p)]
        out["ref"] = [_f(x) for x in _interp(tg, tf, r)] if np.isfinite(r).any() else None
        out["force_span"] = [float(tf[0] - ts[0]), float(tf[-1] - ts[0])]
    return out


class OffsetIn(BaseModel):
    offset_s: float = Field(..., ge=-86400 * 2, le=86400 * 2)


@router.put("/calib/runs/{rid}/offset")
async def set_offset(rid: int, body: OffsetIn, _=Depends(admin_user)):
    async with db.pool.acquire() as con:
        await _run(con, rid)
        await con.execute("UPDATE calib_runs SET offset_s = $2 WHERE id = $1", rid, body.offset_s)
    return {"offset_s": body.offset_s}


def _best_lag(sig_t, sig, f_t, f, lags):
    best = (-1.0, 0.0)
    for lag in lags:
        y = _interp(sig_t, f_t + lag, f)
        m = np.isfinite(y) & np.isfinite(sig)
        if m.sum() < 20 or np.std(y[m]) == 0 or np.std(sig[m]) == 0:
            continue
        # cần phủ ít nhất nửa phần ngắn hơn, tránh khớp nhờ vài điểm ở mép
        if m.sum() < 0.5 * min(np.isfinite(sig).sum(), np.isfinite(y).sum() + 1, len(sig)):
            continue
        c = abs(float(np.corrcoef(y[m], sig[m])[0, 1]))
        if c > best[0]:
            best = (c, float(lag))
    return best


@router.post("/calib/runs/{rid}/align")
async def align(rid: int, _=Depends(admin_user)):
    """Dò offset_s để đường lực trùng hình dạng với ρ (|tương quan| lớn nhất), thô 1 s rồi tinh 0,1 s."""
    async with db.pool.acquire() as con:
        run = await _run(con, rid)
        ts, us, rho = await _signal(con, run)
        fr = await _force(con, rid)
    if not fr:
        raise HTTPException(400, "Chưa import file lực")
    tf, p, r = fr
    f = p if np.isfinite(p).sum() >= np.isfinite(r).sum() else r
    pk = await _peak_offset(ts, us, rho, tf, f)
    if pk:
        off, n_pk, spread = pk
        async with db.pool.acquire() as con:
            await con.execute("UPDATE calib_runs SET offset_s = $2 WHERE id = $1", rid, off)
        return {"offset_s": off, "method": "peaks", "n_peaks": n_pk, "spread_s": spread, "corr": None}
    tg, us_g, rho_g = _grid(ts, us, rho, 0.5)
    sig, _k = _main_signal(us_g, rho_g)
    span = (ts[-1] - ts[0]) + (tf[-1] - tf[0])
    base = ts[0] - tf[0]                                 # lag đưa đầu file về đầu đoạn ghi
    coarse_step = max(1.0, span / 1500)
    c1, lag1 = _best_lag(tg, sig, tf, f, base + np.arange(-span, span + coarse_step, coarse_step))
    tg2, us2, rho2 = _grid(ts, us, rho, 0.1)
    sig2, _k = _main_signal(us2, rho2)
    c2, lag2 = _best_lag(tg2, sig2, tf, f, lag1 + np.arange(-coarse_step, coarse_step + 0.1, 0.1))
    if c2 < 0:
        raise HTTPException(409, "Không tìm được độ lệch: đoạn ghi và file lực không chồng lên nhau")
    off = float(lag2 if c2 >= c1 else lag1)
    async with db.pool.acquire() as con:
        await con.execute("UPDATE calib_runs SET offset_s = $2 WHERE id = $1", rid, off)
    return {"offset_s": off, "method": "corr", "corr": max(c1, c2)}


# ------------------------------------------------------------------ nén tĩnh: tìm đỉnh tải
def find_peaks(x, dt, prom_frac=0.15, min_gap_s=3.0):
    """Đỉnh của chuỗi x (đỉnh nhọn hoặc đỉnh phẳng khi giữ tải). Trả list dict(i, i0, i1, value, prom):
    i0..i1 là vùng đỉnh (|x − đỉnh| < 3% biên độ), i là tâm vùng đỉnh."""
    x = np.asarray(x, float)
    ok = np.isfinite(x)
    if ok.sum() < 10:
        return []
    x = np.where(ok, x, np.interp(np.arange(len(x)), np.flatnonzero(ok), x[ok]))
    xs = _moving_median(x, max(int(0.5 / dt) | 1, 3))
    rng = float(np.ptp(xs))
    if rng <= 0:
        return []
    gap = max(int(min_gap_s / dt), 1)
    n = len(xs)
    out, i = [], 0
    while i < n:
        lo, hi = max(0, i - gap), min(n, i + gap + 1)
        if xs[i] >= xs[lo:hi].max() and (i == 0 or xs[i] > xs[i - 1]):
            v = xs[i]
            # độ nổi: so với đáy thấp nhất hai bên cho tới điểm cao hơn
            left = xs[:i][::-1]
            k = np.flatnonzero(left > v)
            lb = left[:k[0]].min() if len(k) else (left.min() if len(left) else v)
            right = xs[i + 1:]
            k = np.flatnonzero(right > v)
            rb = right[:k[0]].min() if len(k) else (right.min() if len(right) else v)
            prom = v - max(lb, rb)
            if prom >= prom_frac * rng:
                tol = 0.01 * rng
                i0 = i
                while i0 > 0 and abs(xs[i0 - 1] - v) <= tol:
                    i0 -= 1
                i1 = i
                while i1 < n - 1 and abs(xs[i1 + 1] - v) <= tol:
                    i1 += 1
                if out and i0 <= out[-1]["i1"]:          # cùng một đỉnh phẳng
                    i = i1 + 1
                    continue
                flat = (i1 - i0) * dt >= 2.0             # đỉnh phẳng (giữ tải): lấy trung bình; đỉnh nhọn: lấy cực đại
                val = float(np.mean(x[i0:i1 + 1])) if flat else float(xs[i0:i1 + 1].max())
                out.append({"i": (i0 + i1) // 2, "i0": i0, "i1": i1, "value": val, "prom": float(prom), "flat": flat})
                i = i1 + 1
                continue
        i += 1
    return out


def signal_peaks(sig, dt, n_force):
    """Đỉnh tín hiệu: ρ giảm khi nén (K < 0) nhưng vẫn thử cả hai chiều, chọn chiều có số đỉnh gần số đỉnh lực nhất."""
    base = np.nanmedian(sig)
    best = None
    for sign in (-1, 1):
        pk = find_peaks(sign * (sig - base), dt)
        score = (abs(len(pk) - n_force), -sum(q["prom"] for q in pk))
        if best is None or score < best[0]:
            best = (score, sign, pk)
    return best[1], best[2]


def pair_peaks(ts_sig, sig_pk, tf_force, f_pk):
    """Ghép đỉnh tín hiệu với đỉnh lực. Cùng số đỉnh: ghép theo thứ tự; khác: ghép gần nhất theo thời gian."""
    a = [ts_sig[q["i"]] for q in sig_pk]
    b = [tf_force[q["i"]] for q in f_pk]
    if len(a) == len(b):
        return list(zip(range(len(a)), range(len(b))))
    if not a or not b:
        return []
    spacing = np.median(np.diff(b)) if len(b) > 1 else 30.0
    tol = max(5.0, 0.4 * spacing)
    pairs, used = [], set()
    for j, tb in enumerate(b):
        d = [abs(ta - tb) if k not in used else np.inf for k, ta in enumerate(a)]
        k = int(np.argmin(d))
        if d[k] <= tol:
            pairs.append((k, j))
            used.add(k)
    return pairs


def cycle_hysteresis(f, drho, i_peak, i_start, i_end):
    """Độ trễ một chu kỳ: chênh Δρ lớn nhất giữa nhánh gia tải và dỡ tải tại cùng lực (10–90% đỉnh), % |Δρ đỉnh|."""
    up = slice(i_start, i_peak + 1)
    dn = slice(i_peak, i_end + 1)
    fu, ru, fd, rd = f[up], drho[up], f[dn], drho[dn]
    mu, md = np.isfinite(fu) & np.isfinite(ru), np.isfinite(fd) & np.isfinite(rd)
    if mu.sum() < 5 or md.sum() < 5:
        return None
    fp = np.nanmax(f[up])
    grid = np.linspace(0.1 * fp, 0.9 * fp, 20)
    ou, od = np.argsort(fu[mu]), np.argsort(fd[md])
    a = np.interp(grid, fu[mu][ou], ru[mu][ou], left=np.nan, right=np.nan)
    b = np.interp(grid, fd[md][od], rd[md][od], left=np.nan, right=np.nan)
    m = np.isfinite(a) & np.isfinite(b)
    peak = abs(drho[i_peak]) if np.isfinite(drho[i_peak]) else np.nanmax(np.abs(ru))
    if m.sum() < 3 or not peak:
        return None
    return 100 * float(np.max(np.abs(a[m] - b[m]))) / float(peak)


async def _peak_offset(ts, us, rho, tf, f):
    """Offset từ cặp đỉnh (cùng số đỉnh): trung vị độ lệch thời gian đỉnh tín hiệu − đỉnh lực. None nếu không ghép được."""
    dt = 0.1
    tg, us_g, rho_g = _grid(ts, us, rho, dt)
    sig, _k = _main_signal(us_g, rho_g)
    t_f = np.arange(tf[0], tf[-1] + dt, dt)
    f_g = _interp(t_f, tf, f)
    fpk = find_peaks(f_g, dt)
    if not fpk:
        return None
    _s, spk = signal_peaks(sig, dt, len(fpk))
    if len(spk) != len(fpk):
        return None
    d = [tg[a["i"]] - t_f[b["i"]] for a, b in zip(spk, fpk)]
    return float(np.median(d)), len(fpk), float(np.ptp(d)) if len(d) > 1 else 0.0


# ------------------------------------------------------------------ nén tĩnh: tìm bậc giữ tải
def _moving_median(x, w):
    if w <= 1:
        return x
    pad = w // 2
    xp = np.pad(x, pad, mode="edge")
    v = np.lib.stride_tricks.sliding_window_view(xp, 2 * pad + 1)
    return np.nanmedian(v, axis=1)


def find_holds(tg, f, min_hold_s=5.0, dt=0.1, rate_frac=0.01, band_frac=0.02):
    """Các đoạn giữ tải: |dF/dt| < rate_frac·Fmax mỗi giây và dao động < band_frac·Fmax, dài ≥ min_hold_s.
    Trả danh sách (i0, i1) đã cắt 20% ở hai đầu mỗi đoạn."""
    fm = np.nanmax(np.abs(f)) if np.isfinite(f).any() else 0
    if fm <= 0:
        return []
    fs = _moving_median(f, max(int(1.0 / dt), 1))
    slope = np.abs(np.gradient(fs, dt))
    thr = max(rate_frac * fm, 1e-3)
    flat = (slope < thr) & np.isfinite(fs)
    out, i, n = [], 0, len(f)
    need = int(min_hold_s / dt)
    while i < n:
        if not flat[i]:
            i += 1
            continue
        j = i
        while j < n and flat[j] and abs(fs[j] - fs[i]) <= band_frac * fm:
            j += 1
        if j - i >= need:
            cut = int(0.2 * (j - i))
            out.append((i + cut, j - cut))
        i = max(j, i + 1)
    return out


class StaticIn(BaseModel):
    source: str = Field("press", pattern="^(press|ref)$")
    method: str = Field("peak", pattern="^(peak|hold)$")   # peak: tự tìm đỉnh tải; hold: các bậc giữ tải
    min_hold_s: float = Field(5.0, ge=1, le=600)


@router.post("/calib/runs/{rid}/static-steps")
async def static_steps(rid: int, body: StaticIn, _=Depends(admin_user)):
    """Tìm các bậc giữ tải trên đường lực đã căn, ghi thành calib_steps (thay các bậc tự động cũ)."""
    dt = 0.1
    async with db.pool.acquire() as con:
        run = await _run(con, rid)
        ts, us, rho = await _signal(con, run)
        fr = await _force(con, rid)
        temp = await con.fetchval(
            "SELECT avg(temp) FROM env_samples WHERE sensor_id = $1 AND time BETWEEN $2 AND $3",
            run["sensor_id"], run["rec_from"] - timedelta(minutes=2), (run["rec_to"] or datetime.now(timezone.utc)) + timedelta(minutes=2))
    if not fr:
        raise HTTPException(400, "Chưa import file lực")
    tf, p, r = fr
    tf = tf + run["offset_s"]
    tg, us_g, rho_g = _grid(ts, us, rho, dt)
    press_g, ref_g = _interp(tg, tf, p), _interp(tg, tf, r)
    f = press_g if body.source == "press" else ref_g
    if not np.isfinite(f).any():
        raise HTTPException(400, "Không có dữ liệu lực từ nguồn đã chọn")
    if not np.isfinite(rho_g).any():
        raise HTTPException(400, "Cục chưa có ρ (khai báo khoảng cách điện cực và diện tích ở trang cục)")
    area = _area(run)
    if body.method == "peak":
        return await _peak_steps(rid, run, tg, rho_g, press_g, ref_g, f, area, temp, body)

    holds = find_holds(tg, f, body.min_hold_s, dt)
    mode = "plateau"
    if len(holds) < 2:                      # gia tải liên tục: chia theo khoảng lực
        mode = "ramp"
        m = np.isfinite(f) & np.isfinite(rho_g)
        fpk = int(np.nanargmax(np.where(m, f, -np.inf)))
        edges = np.linspace(np.nanmin(f[m]), np.nanmax(f[m]), 11)
        holds = []
        for branch, sl in (("up", np.arange(0, fpk + 1)), ("down", np.arange(fpk + 1, len(f)))):
            for a, b in zip(edges[:-1], edges[1:]):
                idx = sl[m[sl] & (f[sl] >= a) & (f[sl] <= b)]
                if len(idx) >= 5:
                    holds.append((idx, branch))

    steps, fmax_seen = [], -np.inf
    for h in holds:
        if mode == "plateau":
            idx = np.arange(h[0], h[1])
            fh = float(np.nanmean(f[idx]))
            branch = "up" if fh >= fmax_seen - 0.02 * np.nanmax(np.abs(f)) else "down"
            fmax_seen = max(fmax_seen, fh)
        else:
            idx, branch = h
            fh = float(np.nanmean(f[idx]))
        rr = rho_g[idx]
        if np.isfinite(rr).sum() < 3:
            continue
        steps.append(dict(load_kn=fh, stress_mpa=fh * 1000.0 / area, rho=float(np.nanmean(rr)),
                          rho_std=float(np.nanstd(rr)), n=int(np.isfinite(rr).sum()), branch=branch,
                          t_from=datetime.fromtimestamp(float(tg[idx[0]]), tz=timezone.utc),
                          t_to=datetime.fromtimestamp(float(tg[idx[-1]]), tz=timezone.utc)))
    if len(steps) < 2:
        raise HTTPException(409, "Tìm được dưới 2 bậc tải. Kiểm tra căn thời gian hoặc giảm thời gian giữ tải tối thiểu")

    async with db.pool.acquire() as con:
        async with con.transaction():
            await con.execute("DELETE FROM calib_steps WHERE run_id = $1 AND source IN ('plateau', 'ramp', 'peak')", rid)
            for s in steps:
                await con.execute(
                    """INSERT INTO calib_steps (run_id, load_kn, stress_mpa, rho, rho_std, temp, n_samples, t_from, t_to,
                                                branch, source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)""",
                    rid, s["load_kn"], s["stress_mpa"], s["rho"], s["rho_std"], _f(temp), s["n"], s["t_from"], s["t_to"],
                    s["branch"], mode)
            params = _params(run["params"])
            params["static"] = {"source": body.source, "min_hold_s": body.min_hold_s, "mode": mode}
            await con.execute("UPDATE calib_runs SET params = $2::jsonb WHERE id = $1", rid, json.dumps(params))
    return {"mode": mode, "n_steps": len(steps), "hysteresis": hysteresis(steps),
            "loadcell": compare_forces(press_g, ref_g)}


async def _peak_steps(rid, run, tg, rho_g, press_g, ref_g, f, area, temp, body):
    """Tự tìm đỉnh tải trên đường lực và đỉnh Δρ trên tín hiệu, ghép từng cặp và gán lực đỉnh cho đỉnh tín hiệu.
    Thêm một bậc 0 kN (ρ lúc không tải). Mỗi đỉnh có độ trễ chu kỳ và lệch máy nén − load cell."""
    dt = float(tg[1] - tg[0]) if len(tg) > 1 else 0.1
    fpk = find_peaks(f, dt)
    if not fpk:
        raise HTTPException(409, "Không tìm thấy đỉnh tải trong đường lực đã căn")
    base_mask = np.isfinite(f) & (f < 0.02 * np.nanmax(f)) & np.isfinite(rho_g)
    rho0 = float(np.nanmedian(rho_g[base_mask])) if base_mask.sum() >= 5 else float(np.nanmedian(rho_g[: max(5, int(5 / dt))]))
    sign, spk = signal_peaks(rho_g, dt, len(fpk))
    pairs = pair_peaks(tg, spk, tg, fpk)
    if not pairs:
        raise HTTPException(409, "Không ghép được đỉnh tín hiệu với đỉnh lực. Kiểm tra căn thời gian")
    drho = rho_g - rho0
    peaks, steps = [], []
    zero_idx = np.flatnonzero(base_mask)
    if len(zero_idx) >= 5:
        steps.append(dict(load_kn=0.0, stress_mpa=0.0, rho=rho0, rho_std=float(np.nanstd(rho_g[zero_idx])),
                          n=int(len(zero_idx)), branch="up", t_from=tg[zero_idx[0]], t_to=tg[zero_idx[-1]]))
    for k, j in pairs:
        qf, qs = fpk[j], spk[k]
        fi = slice(qf["i0"], qf["i1"] + 1)
        half = max((qf["i1"] - qf["i0"]) // 2, int(0.25 / dt))
        si = slice(max(0, qs["i"] - half), min(len(rho_g), qs["i"] + half + 1))
        f_val = qf["value"]
        rr = rho_g[si]
        if qf["flat"]:
            pv, rv = float(np.nanmean(press_g[fi])), float(np.nanmean(ref_g[fi]))
        else:                                   # đỉnh nhọn: giá trị lớn nhất của mỗi nguồn quanh đỉnh
            w = slice(max(0, qf["i"] - int(1 / dt)), qf["i"] + int(1 / dt) + 1)
            pv = float(np.nanmax(press_g[w])) if np.isfinite(press_g[w]).any() else np.nan
            rv = float(np.nanmax(ref_g[w])) if np.isfinite(ref_g[w]).any() else np.nan
        # chu kỳ: từ đáy lực trước đỉnh tới đáy lực sau đỉnh
        prev_end = fpk[j - 1]["i1"] if j > 0 else 0
        next_start = fpk[j + 1]["i0"] if j + 1 < len(fpk) else len(f) - 1
        i_s = prev_end + int(np.nanargmin(f[prev_end:qf["i"] + 1]))
        i_e = qf["i"] + int(np.nanargmin(f[qf["i"]:next_start + 1]))
        hy = cycle_hysteresis(f, drho, qs["i"], i_s, i_e)
        peaks.append({"t": float(tg[qs["i"]]), "dt_s": float(tg[qs["i"]] - tg[qf["i"]]),
                      "force_kn": f_val, "stress_mpa": f_val * 1000.0 / area,
                      "press_kn": _f(pv), "ref_kn": _f(rv),
                      "diff_kn": _f(rv - pv), "diff_pct": _f(100 * (rv - pv) / pv) if pv else None,
                      "rho": float(np.nanmean(rr)), "drho": float(np.nanmean(rr) - rho0), "hyst_pct": hy})
        steps.append(dict(load_kn=f_val, stress_mpa=f_val * 1000.0 / area, rho=float(np.nanmean(rr)),
                          rho_std=float(np.nanstd(rr)), n=int(np.isfinite(rr).sum()), branch="up",
                          t_from=tg[si.start], t_to=tg[si.stop - 1]))
    if len(steps) < 2:
        raise HTTPException(409, "Cần ít nhất một đỉnh và một đoạn không tải để khớp")
    async with db.pool.acquire() as con:
        async with con.transaction():
            await con.execute("DELETE FROM calib_steps WHERE run_id = $1 AND source IN ('plateau', 'ramp', 'peak')", rid)
            for s in steps:
                await con.execute(
                    """INSERT INTO calib_steps (run_id, load_kn, stress_mpa, rho, rho_std, temp, n_samples, t_from, t_to,
                                                branch, source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'peak')""",
                    rid, s["load_kn"], s["stress_mpa"], s["rho"], s["rho_std"], _f(temp), s["n"],
                    datetime.fromtimestamp(float(s["t_from"]), tz=timezone.utc),
                    datetime.fromtimestamp(float(s["t_to"]), tz=timezone.utc), s["branch"])
            params = _params(run["params"])
            params["static"] = {"source": body.source, "method": "peak", "mode": "peak", "peaks": peaks,
                                "rho0": rho0, "unmatched_force": len(fpk) - len(pairs), "unmatched_signal": len(spk) - len(pairs)}
            await con.execute("UPDATE calib_runs SET params = $2::jsonb WHERE id = $1", rid, json.dumps(params))
    hys = [q["hyst_pct"] for q in peaks if q["hyst_pct"] is not None]
    return {"mode": "peak", "n_steps": len(steps), "peaks": peaks, "rho0": rho0,
            "unmatched_force": len(fpk) - len(pairs), "unmatched_signal": len(spk) - len(pairs),
            "hysteresis": {"pct": max(hys), "max_drho": None} if hys else None,
            "loadcell": compare_forces(press_g, ref_g)}


def hysteresis(steps) -> dict | None:
    """Độ trễ: chênh Δρ lớn nhất giữa nhánh gia tải và dỡ tải tại cùng σ, theo % biên độ Δρ."""
    up = sorted((s["stress_mpa"], s["rho"]) for s in steps if s["branch"] == "up")
    dn = sorted((s["stress_mpa"], s["rho"]) for s in steps if s["branch"] == "down")
    if len(up) < 2 or len(dn) < 2:
        return None
    lo, hi = max(up[0][0], dn[0][0]), min(up[-1][0], dn[-1][0])
    if hi <= lo:
        return None
    xs = np.linspace(lo, hi, 20)
    a = np.interp(xs, *zip(*up))
    b = np.interp(xs, *zip(*dn))
    rng = max(s["rho"] for s in steps) - min(s["rho"] for s in steps)
    d = float(np.max(np.abs(a - b)))
    return {"max_drho": d, "pct": 100 * d / rng if rng > 0 else None}


def compare_forces(press, ref) -> dict | None:
    """So lực máy nén với load cell đối chiếu trên cùng lưới thời gian."""
    m = np.isfinite(press) & np.isfinite(ref)
    if m.sum() < 10 or np.ptp(press[m]) == 0:
        return None
    x, y = press[m], ref[m]
    k, c = np.polyfit(x, y, 1)
    d = y - x
    fm = float(np.max(np.abs(x)))
    return {"gain": float(k), "offset_kn": float(c), "max_diff_kn": float(np.max(np.abs(d))),
            "rms_diff_kn": float(np.sqrt(np.mean(d ** 2))), "pct": 100 * float(np.max(np.abs(d))) / fm if fm else None,
            "r2": float(np.corrcoef(x, y)[0, 1] ** 2), "n": int(m.sum())}


@router.get("/calib/runs/{rid}/static-summary")
async def static_summary(rid: int, _=Depends(current_user)):
    async with db.pool.acquire() as con:
        run = await _run(con, rid)
        steps = await con.fetch("SELECT * FROM calib_steps WHERE run_id = $1 AND branch IS NOT NULL ORDER BY t_from", rid)
        fr = await _force(con, rid)
    lc = None
    if fr and run["recording_id"]:
        tf, p, r = fr
        lc = compare_forces(p, r)
    st = _params(run["params"]).get("static") or {}
    hy = hysteresis([dict(s) for s in steps])
    if st.get("method") == "peak":
        h = [q["hyst_pct"] for q in st.get("peaks", []) if q.get("hyst_pct") is not None]
        hy = {"pct": max(h), "max_drho": None} if h else None
    return {"hysteresis": hy, "loadcell": lc, "force_file": _params(run["params"]).get("force_file"),
            "peaks": st.get("peaks"), "unmatched_force": st.get("unmatched_force"), "unmatched_signal": st.get("unmatched_signal")}


# ------------------------------------------------------------------ va đập
def detect_pulses(t, x, rate, k_sigma=8.0, merge_s=0.3, pre_s=1.0):
    """Tách xung trên chuỗi x (Us hoặc ρ). Nền = trung vị trượt 2 s; ngưỡng = k_sigma·σ nhiễu (từ sai phân)."""
    x = np.asarray(x, float)
    ok = np.isfinite(x)
    if ok.sum() < 20:
        return []
    x = np.where(ok, x, np.interp(np.arange(len(x)), np.flatnonzero(ok), x[ok]))
    w = max(int(2 * rate) | 1, 5)
    base = _moving_median(x, w)
    sigma = np.median(np.abs(np.diff(x))) * 1.4826 / math.sqrt(2) or 1e-9
    dev = x - base
    hot = np.flatnonzero(np.abs(dev) > k_sigma * sigma)
    if not len(hot):
        return []
    groups, g = [], [hot[0]]
    for i in hot[1:]:
        if i - g[-1] <= merge_s * rate:
            g.append(i)
        else:
            groups.append(g)
            g = [i]
    groups.append(g)
    out = []
    n_pre = int(pre_s * rate)
    for g in groups:
        i0, i1 = g[0], g[-1]
        pre = x[max(0, i0 - n_pre):max(1, i0 - 1)]
        b0 = float(np.median(pre)) if len(pre) else float(base[i0])
        seg = x[i0:i1 + 1] - b0
        ip = int(np.argmax(np.abs(seg)))
        peak = float(seg[ip])
        # thời gian lên: từ lúc vượt 10% đỉnh đến đỉnh
        before = np.flatnonzero(np.abs(seg[:ip + 1]) < 0.1 * abs(peak))
        rise = (ip - (before[-1] + 1 if len(before) else 0)) / rate
        # thời gian hồi: sau đỉnh đến khi |Δ| < 10% đỉnh (tìm trong 30 s)
        tail = x[i0 + ip:min(len(x), i0 + ip + int(30 * rate))] - b0
        back = np.flatnonzero(np.abs(tail) < 0.1 * abs(peak))
        rec = back[0] / rate if len(back) else None
        post = x[min(len(x) - 1, i1 + int(2 * rate)):min(len(x), i1 + int(3 * rate))]
        out.append(dict(i_peak=i0 + ip, t_peak=float(t[i0 + ip]), peak=peak, rise_s=rise, recovery_s=rec,
                        area=float(np.sum(seg) / rate), residual=float(np.median(post) - b0) if len(post) else None))
    return out


class ImpactIn(BaseModel):
    mass_kg: float = Field(..., gt=0, le=1000)
    height_m: float = Field(..., gt=0, le=20)
    k_sigma: float = Field(8.0, ge=3, le=100)


@router.post("/calib/runs/{rid}/impacts/detect")
async def impacts_detect(rid: int, body: ImpactIn, _=Depends(admin_user)):
    async with db.pool.acquire() as con:
        run = await _run(con, rid)
        ts, us, rho = await _signal(con, run)
    rate = float(run["rate_sps"] or 100)
    pulses = detect_pulses(ts, us, rate, body.k_sigma)
    if not pulses:
        raise HTTPException(409, "Không tìm thấy xung nào trong đoạn ghi (thử giảm ngưỡng)")
    rho_ok = np.isfinite(rho).sum() > 0.5 * len(rho)
    rows = []
    for p in pulses:
        d_rho = None
        if rho_ok:
            i = p["i_peak"]
            pre = rho[max(0, i - int(1.5 * rate)):max(1, i - int(0.5 * rate))]
            d_rho = _f(rho[i] - np.nanmedian(pre)) if len(pre) and np.isfinite(rho[i]) else None
        rows.append((rid, datetime.fromtimestamp(p["t_peak"], tz=timezone.utc), body.mass_kg, body.height_m,
                     p["peak"], d_rho, p["rise_s"] * 1000, p["recovery_s"], p["area"], p["residual"], int(rate)))
    async with db.pool.acquire() as con:
        async with con.transaction():
            await con.execute("DELETE FROM calib_impacts WHERE run_id = $1", rid)
            await con.executemany(
                """INSERT INTO calib_impacts (run_id, t_peak, mass_kg, height_m, d_us, d_rho, rise_ms, recovery_s,
                                              area, residual, rate_sps) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)""", rows)
            params = _params(run["params"])
            params.update(mass_kg=body.mass_kg, height_m=body.height_m, k_sigma=body.k_sigma)
            await con.execute("UPDATE calib_runs SET params = $2::jsonb WHERE id = $1", rid, json.dumps(params))
    return await impacts_list(rid, _)


def impact_summary(rows) -> dict:
    if not rows:
        return {}
    e = np.array([G * r["mass_kg"] * r["height_m"] for r in rows], float)
    y = np.array([abs(r["d_rho"]) if r["d_rho"] is not None else abs(r["d_us"]) for r in rows], float)
    unit = "rho" if all(r["d_rho"] is not None for r in rows) else "us"
    groups = {}
    for ei, yi in zip(e, y):
        groups.setdefault(round(float(ei), 3), []).append(yi)
    per = [{"energy_j": k, "n": len(v), "mean": float(np.mean(v)),
            "cv_pct": 100 * float(np.std(v) / np.mean(v)) if len(v) > 1 and np.mean(v) else None}
           for k, v in sorted(groups.items())]
    fit = None
    if len(groups) >= 2:
        k, c = np.polyfit(e, y, 1)
        pred = k * e + c
        ss = float(np.sum((y - y.mean()) ** 2))
        fit = {"slope": float(k), "intercept": float(c), "r2": 1 - float(np.sum((y - pred) ** 2)) / ss if ss else None}
    f = [(r["peak_force_kn"], yi) for r, yi in zip(rows, y) if r["peak_force_kn"]]
    kf = None
    if len(f) >= 2 and np.ptp([a for a, _ in f]) > 0:
        kf = float(np.polyfit([a for a, _ in f], [b for _, b in f], 1)[0])
    return {"unit": unit, "per_energy": per, "fit_energy": fit, "slope_per_kn": kf}


@router.get("/calib/runs/{rid}/impacts")
async def impacts_list(rid: int, _=Depends(current_user)):
    async with db.pool.acquire() as con:
        rows = await con.fetch("SELECT * FROM calib_impacts WHERE run_id = $1 ORDER BY t_peak", rid)
    items = []
    for r in rows:
        d = _row(r)
        d["energy_j"] = G * r["mass_kg"] * r["height_m"] if r["mass_kg"] and r["height_m"] else None
        d["v_ms"] = math.sqrt(2 * G * r["height_m"]) if r["height_m"] else None
        items.append(d)
    return {"items": items, "summary": impact_summary([dict(r) for r in rows])}


class ImpactEdit(BaseModel):
    mass_kg: float | None = Field(None, gt=0, le=1000)
    height_m: float | None = Field(None, gt=0, le=20)
    peak_force_kn: float | None = None
    note: str | None = Field(None, max_length=500)


@router.put("/calib/impacts/{iid}")
async def impact_edit(iid: int, body: ImpactEdit, _=Depends(admin_user)):
    async with db.pool.acquire() as con:
        n = await con.execute(
            """UPDATE calib_impacts SET mass_kg = coalesce($2, mass_kg), height_m = coalesce($3, height_m),
                      peak_force_kn = coalesce($4, peak_force_kn), note = coalesce($5, note) WHERE id = $1""",
            iid, body.mass_kg, body.height_m, body.peak_force_kn, body.note)
    if n.endswith(" 0"):
        raise HTTPException(404, "Không có lần thả này")
    return {"ok": True}


@router.delete("/calib/impacts/{iid}")
async def impact_delete(iid: int, _=Depends(admin_user)):
    async with db.pool.acquire() as con:
        await con.execute("DELETE FROM calib_impacts WHERE id = $1", iid)
    return {"ok": True}
