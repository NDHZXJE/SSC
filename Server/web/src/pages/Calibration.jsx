import { t as tr, locale } from '../i18n'
import { useEffect, useRef, useState } from 'react'
import { api, download, fmt, isAdmin, upload } from '../api'
import Chart from '../Chart'
import AiModel from './AiModel'

const G = 9.80665
const KIND_LABEL = { static: 'Nén tĩnh', impact: 'Va đập', manual: 'Ghi bậc thủ công' }
const jp = v => (typeof v === 'string' ? JSON.parse(v || '{}') : v || {})
const num = v => (v === '' || v === null || v === undefined ? null : Number(v))

// ---------------------------------------------------------------- biểu đồ phân tán nhỏ (SVG)
// pts: [[x, y]], ghost: điểm phụ (vd nhánh dỡ tải), line: {k, c} vẽ y = k·x + c
function Scatter({ pts, ghost = [], line, xLabel, yLabel, height = 260 }) {
  const all = [...pts, ...ghost].filter(p => p[0] != null && p[1] != null)
  if (!all.length) return <div className="muted">{tr('Chưa có điểm.')}</div>
  const W = 520, H = height, P = 48
  const xs = all.map(p => p[0]), ys = all.map(p => p[1])
  const x0 = Math.min(0, ...xs), x1 = Math.max(...xs, 1e-9)
  let y0 = Math.min(0, ...ys), y1 = Math.max(0, ...ys)
  if (line) { for (const x of [x0, x1]) { const y = line.k * x + (line.c || 0); y0 = Math.min(y0, y); y1 = Math.max(y1, y) } }
  if (y1 - y0 < 1e-12) { y0 -= 1; y1 += 1 }
  const X = x => P + (x - x0) / (x1 - x0 || 1) * (W - 1.5 * P)
  const Y = y => H - P + 8 - (y - y0) / (y1 - y0) * (H - 1.5 * P)
  const f = v => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 1 ? v.toFixed(2) : v.toPrecision(3))
  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: W }}>
      <line x1={P} x2={W - P / 2} y1={Y(0)} y2={Y(0)} stroke="currentColor" opacity=".25" />
      <line x1={X(0)} x2={X(0)} y1={P / 2} y2={H - P + 8} stroke="currentColor" opacity=".25" />
      <text x={W / 2} y={H - 6} textAnchor="middle" fontSize="12" fill="currentColor" opacity=".7">{xLabel}</text>
      <text x={12} y={H / 2} fontSize="12" fill="currentColor" opacity=".7" transform={`rotate(-90 12 ${H / 2})`} textAnchor="middle">{yLabel}</text>
      <text x={P - 4} y={Y(y1) + 4} textAnchor="end" fontSize="11" fill="currentColor" opacity=".6">{f(y1)}</text>
      <text x={P - 4} y={Y(y0) + 4} textAnchor="end" fontSize="11" fill="currentColor" opacity=".6">{f(y0)}</text>
      <text x={X(x1)} y={H - P + 22} textAnchor="middle" fontSize="11" fill="currentColor" opacity=".6">{f(x1)}</text>
      {ghost.map((p, i) => <circle key={'g' + i} cx={X(p[0])} cy={Y(p[1])} r="2.5" fill="currentColor" opacity=".25" />)}
      {pts.map((p, i) => <circle key={i} cx={X(p[0])} cy={Y(p[1])} r={pts.length > 60 ? 2.5 : 4} fill="#1f6feb" />)}
      {line && <line x1={X(x0)} y1={Y(line.k * x0 + (line.c || 0))} x2={X(x1)} y2={Y(line.k * x1 + (line.c || 0))} stroke="#d1495b" strokeWidth="1.8" />}
    </svg>
  )
}

// Đường nhỏ của một lần va đập: t (s, tương đối) và d (Δ)
function Trace({ trace, height = 160 }) {
  if (!trace?.t?.length) return null
  const W = 520, H = height, P = 40
  const t = trace.t, d = trace.d.map(v => v ?? 0)
  const x0 = t[0], x1 = t[t.length - 1]
  let y0 = Math.min(0, ...d), y1 = Math.max(0, ...d)
  if (y1 - y0 < 1e-12) { y0 -= 1; y1 += 1 }
  const X = x => P + (x - x0) / (x1 - x0 || 1) * (W - 1.5 * P)
  const Y = y => H - 22 - (y - y0) / (y1 - y0) * (H - 36)
  const path = t.map((x, i) => `${i ? 'L' : 'M'}${X(x).toFixed(1)},${Y(d[i]).toFixed(1)}`).join('')
  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: W }}>
      <line x1={P} x2={W - P / 2} y1={Y(0)} y2={Y(0)} stroke="currentColor" opacity=".25" />
      <line x1={X(0)} x2={X(0)} y1={8} y2={H - 22} stroke="#d1495b" opacity=".5" strokeDasharray="4 3" />
      <path d={path} fill="none" stroke="#1f6feb" strokeWidth="1.5" />
      <text x={P - 4} y={Y(y1) + 4} textAnchor="end" fontSize="11" fill="currentColor" opacity=".6">{y1.toPrecision(3)}</text>
      <text x={P - 4} y={Y(y0) + 4} textAnchor="end" fontSize="11" fill="currentColor" opacity=".6">{y0.toPrecision(3)}</text>
      <text x={W / 2} y={H - 4} textAnchor="middle" fontSize="11" fill="currentColor" opacity=".6">{tr('giây tính từ đỉnh (đường đỏ: đỉnh)')}</text>
    </svg>
  )
}

function Step({ n, title, done, children, hint }) {
  return (
    <div className="card">
      <h2 style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
        <span className={'badge' + (done ? ' good' : '')} style={{ fontSize: 14 }}>{done ? '✓' : n}</span>{title}
      </h2>
      {hint && <p className="muted" style={{ marginTop: 0 }}>{hint}</p>}
      {children}
    </div>
  )
}

const dur = s => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` }

// ---------------------------------------------------------------- ghi tín hiệu (dùng chung)
function RecordBar({ run, sensor, act, reload, note }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t) }, [])
  const t0 = run.t_from ? Date.parse(run.t_from) : null
  const t1 = run.t_to ? Date.parse(run.t_to) : null
  const start = () => act(async () => { await api(`/calib/runs/${run.id}/record/start`, { method: 'POST', body: { rate_sps: 100 } }); await reload() }, tr('Đang ghi 100 mẫu/giây.'))
  const stop = () => act(async () => { await api(`/calib/runs/${run.id}/record/stop`, { method: 'POST' }); await reload() }, tr('Đã dừng ghi.'))
  return (
    <div className="row">
      {run.recording
        ? <><span className="badge warn">● {tr('Đang ghi')} {t0 && dur((now - t0) / 1000)}</span>
            <button onClick={stop}>{tr('Dừng ghi')}</button></>
        : <><button onClick={start} disabled={!sensor?.online}>{t0 ? tr('Ghi tiếp') : tr('Bắt đầu ghi')}</button>
            {t0 && <span className="muted">{tr('Đã ghi')} {new Date(t0).toLocaleTimeString(locale())} → {t1 ? new Date(t1).toLocaleTimeString(locale()) : '…'} ({dur(((t1 || now) - t0) / 1000)})</span>}</>}
      {!sensor?.online && <span className="error">{tr('Cục đang offline')}</span>}
      {sensor?.latest && <span className="muted">Us {fmt(sensor.latest.us, 6)} V · ρ {fmt(sensor.latest.rho, 4)} Ω·m</span>}
      {note && <span className="muted">{note}</span>}
    </div>
  )
}

function ParamsForm({ run, fields, act, reload }) {
  const p = jp(run.params)
  const [v, setV] = useState(() => Object.fromEntries(fields.map(f => [f.key, p[f.key] ?? ''])))
  useEffect(() => { setV(Object.fromEntries(fields.map(f => [f.key, jp(run.params)[f.key] ?? '']))) }, [run.id])
  const save = () => act(async () => {
    const params = Object.fromEntries(fields.map(f => [f.key, f.type === 'number' ? num(v[f.key]) : v[f.key]]))
    await api(`/calib/runs/${run.id}`, { method: 'PUT', body: { params } }); await reload()
  }, tr('Đã lưu thông số.'))
  return (
    <div className="form">
      {fields.map(f => (
        <label key={f.key}>{tr(f.label)}
          <input type={f.type || 'text'} step="any" value={v[f.key]} placeholder={f.placeholder || ''} onChange={e => setV({ ...v, [f.key]: e.target.value })} />
        </label>))}
      <button className="secondary" onClick={save}>{tr('Lưu thông số')}</button>
    </div>
  )
}

// ---------------------------------------------------------------- nén tĩnh
const SRC = { press: 'Máy nén', loadcell: 'Load cell đối chiếu' }

function SeriesBox({ run, source, info, act, reload }) {
  const [unit, setUnit] = useState('auto')
  const [scale, setScale] = useState('1')
  const [adv, setAdv] = useState(false)
  const [cols, setCols] = useState({ time_col: '', force_col: '', tz_offset_h: '7', dt_s: '0' })
  const file = useRef(null)
  const send = f => f && act(async () => {
    const r = await upload(`/calib/runs/${run.id}/series`, f, { source, unit, scale, ...cols })
    await reload()
    return r
  }, tr('Đã nhập file lực.'))
  const del = () => act(async () => { await api(`/calib/runs/${run.id}/series/${source}`, { method: 'DELETE' }); await reload() })
  return (
    <div style={{ flex: '1 1 360px', border: '1px solid var(--line)', borderRadius: 8, padding: 12 }}>
      <strong>{tr(SRC[source])}</strong>
      {info
        ? <div className="muted" style={{ margin: '6px 0' }}>
            {info.filename} · {info.rows} {tr('dòng')} · {fmt(info.duration_s, 1)} s · F<sub>max</sub> = <strong>{fmt(info.f_max_kn, 2)} kN</strong> · {tr('đơn vị')} {info.unit}{info.unit === 'v' || info.unit === 'mv' ? ` × ${info.scale} kN/V` : ''}
            <br />{tr('Thời gian')}: {info.absolute ? tr('giờ thật trong file') : tr('tương đối')} · {tr('căn')}: {
              { none: tr('chưa căn'), absolute: tr('theo giờ thật'), auto: tr('tự động'), manual: tr('nhập tay') }[info.align]}
            {info.corr != null && <> · r = {fmt(info.corr, 3)}</>}
            {' '}<button className="link" onClick={del}>{tr('xoá')}</button>
          </div>
        : <div className="muted" style={{ margin: '6px 0' }}>{tr('Chưa nhập.')}</div>}
      <div className="row">
        <label>{tr('Đơn vị lực')}
          <select value={unit} onChange={e => setUnit(e.target.value)}>
            <option value="auto">{tr('tự nhận')}</option><option value="kn">kN</option><option value="n">N</option>
            <option value="kgf">kgf</option><option value="tf">tf</option><option value="v">V</option><option value="mv">mV</option>
          </select></label>
        {(unit === 'v' || unit === 'mv') && <label>{tr('Hệ số (kN/V)')}<input type="number" step="any" value={scale} onChange={e => setScale(e.target.value)} style={{ width: 110 }} /></label>}
        <input ref={file} type="file" accept=".csv,.txt,.tsv,.xlsx,.xls" style={{ display: 'none' }} onChange={e => { send(e.target.files[0]); e.target.value = '' }} />
        <button onClick={() => file.current.click()}>{info ? tr('Nhập lại file') : tr('Chọn file CSV / Excel')}</button>
        <button className="link" onClick={() => setAdv(!adv)}>{adv ? tr('ẩn tuỳ chọn') : tr('tuỳ chọn cột…')}</button>
      </div>
      {adv && <div className="form" style={{ marginTop: 8 }}>
        <label>{tr('Cột thời gian (tên hoặc số thứ tự)')}<input value={cols.time_col} onChange={e => setCols({ ...cols, time_col: e.target.value })} placeholder={tr('tự tìm')} /></label>
        <label>{tr('Cột lực (tên hoặc số thứ tự)')}<input value={cols.force_col} onChange={e => setCols({ ...cols, force_col: e.target.value })} placeholder={tr('tự tìm')} /></label>
        <label>{tr('Múi giờ của file (giờ)')}<input type="number" value={cols.tz_offset_h} onChange={e => setCols({ ...cols, tz_offset_h: e.target.value })} /></label>
        <label>{tr('Không có cột thời gian: bước (s)')}<input type="number" step="any" value={cols.dt_s} onChange={e => setCols({ ...cols, dt_s: e.target.value })} /></label>
      </div>}
    </div>
  )
}

const BR = { load: 'gia tải', peak: 'đỉnh', unload: 'dỡ tải' }  // nhánh của bậc giữ tải
const sgn = (v, d) => (v == null ? '–' : (v > 0 ? '+' : '') + Number(v).toFixed(d))

function Analysis({ a, t0 }) {
  if (!a) return <p className="muted">{tr('Cần tín hiệu đã ghi và ít nhất một file lực đã căn thời gian.')}</p>
  const h = a.hysteresis, c = a.press_vs_loadcell
  const rel = t => (t0 != null && t != null ? fmt(t - t0, 1) + ' s' : '–')
  const loadPts = a.steps.filter(s => s.branch !== 'unload').map(s => [s.sigma_mpa, s.d_rho])
  const unlPts = a.steps.filter(s => s.branch !== 'load').map(s => [s.sigma_mpa, s.d_rho])
  return (
    <>
      <div className="row" style={{ alignItems: 'stretch' }}>
        <div className="tile" style={{ flex: '1 1 220px' }}>
          <div className="muted">{tr('Đỉnh tải')} ({tr(SRC[a.source])})</div>
          <div style={{ fontSize: 22 }}><strong>{fmt(a.f_max_kn, 2)} kN</strong></div>
          <div className="muted">σ<sub>max</sub> = {fmt(a.sigma_max_mpa, 3)} MPa · Δρ = {a.d_rho_peak?.toPrecision(4)} Ω·m · {tr('lúc')} {rel(a.t_peak)}</div>
          <div className="muted">{tr('Gia tải')} {fmt(a.load_time_s, 1)} s · {tr('dỡ tải')} {fmt(a.unload_time_s, 1)} s</div>
        </div>
        <div className="tile" style={{ flex: '1 1 220px' }}>
          <div className="muted">{tr('Độ trễ gia tải – dỡ tải (vòng trễ)')}</div>
          {h ? <>
            <div style={{ fontSize: 22 }}><strong>{fmt(h.max_pct, 2)} %</strong> <span className="muted" style={{ fontSize: 14 }}>{tr('của Δρ đỉnh')}</span></div>
            <div className="muted">{tr('lớn nhất tại σ = {s} MPa: Δρ lệch {d} Ω·m ≈ {m} MPa', { s: fmt(h.at_mpa, 2), d: h.max_abs.toPrecision(3), m: fmt(h.max_mpa, 3) })}</div>
            {h.residual != null && <div className="muted">{tr('Còn lại sau khi dỡ hết')}: {h.residual.toPrecision(3)} Ω·m ({fmt(h.residual_pct, 2)} %)</div>}
            <div className="muted">{h.from_steps ? tr('tính từ các bậc giữ tải') : tr('tính trên đường liên tục')}</div>
          </> : <div className="muted">{tr('Chưa đủ dữ liệu cả hai nhánh.')}</div>}
        </div>
        <div className="tile" style={{ flex: '1 1 220px' }}>
          <div className="muted">{tr('Trễ thời gian của ρ so với lực')}</div>
          <div style={{ fontSize: 22 }}><strong>{a.lag_s != null ? sgn(a.lag_s, 1) + ' s' : '–'}</strong></div>
          <div className="muted">{tr('dương: ρ đổi chậm hơn lực')} · r = {fmt(a.lag_corr, 3)}</div>
        </div>
        <div className="tile" style={{ flex: '1 1 220px' }}>
          <div className="muted">{tr('Lệch load cell so với máy nén')}</div>
          {c ? <>
            <div style={{ fontSize: 22 }}><strong>{sgn(c.peak_diff_pct, 2)} %</strong> <span className="muted" style={{ fontSize: 14 }}>{tr('tại đỉnh')}</span></div>
            <div className="muted">{tr('Đỉnh')}: {fmt(c.f_max_press, 2)} / {fmt(c.f_max_loadcell, 2)} kN ({sgn(c.peak_diff_kn, 3)} kN)</div>
            {c.max_diff_kn != null && <div className="muted">{tr('Lệch lớn nhất')} {sgn(c.max_diff_kn, 3)} kN ({sgn(c.max_diff_pct, 2)} %) {tr('tại')} {fmt(c.at_kn, 1)} kN · {tr('trung bình')} {sgn(c.mean_diff_pct, 2)} %</div>}
            {Math.abs(c.peak_dt_s) >= 0.2 && <div className="muted">{tr('Đỉnh load cell lệch {s} s so với máy nén: kiểm tra căn thời gian', { s: sgn(c.peak_dt_s, 1) })}</div>}
          </> : <div className="muted">{tr('Nhập và căn cả file load cell để so.')}</div>}
        </div>
      </div>

      {a.steps.length > 0 && <div className="row" style={{ alignItems: 'flex-start', marginTop: 12 }}>
        <table style={{ flex: '1 1 520px' }}>
          <thead><tr><th>#</th><th>{tr('Nhánh')}</th><th>{tr('Lúc')}</th><th>{tr('Giữ (s)')}</th><th>{tr('Máy nén (kN)')}</th><th>{tr('Load cell (kN)')}</th>
            <th>{tr('Lệch')}</th><th>σ (MPa)</th><th>ρ (Ω·m)</th><th>Δρ</th></tr></thead>
          <tbody>{a.steps.map((s, i) => (
            <tr key={i}>
              <td>{i + 1}</td><td><span className={'badge' + (s.branch === 'peak' ? ' warn' : '')}>{tr(BR[s.branch])}</span></td>
              <td>{rel(s.t_from)}</td><td>{fmt(s.dur_s, 1)}</td>
              <td>{fmt(s.f_press_kn, 2)}</td><td>{fmt(s.f_loadcell_kn, 2)}</td>
              <td>{s.diff_kn != null ? `${sgn(s.diff_kn, 3)} kN (${sgn(s.diff_pct, 2)} %)` : '–'}</td>
              <td>{fmt(s.sigma_mpa, 3)}</td><td>{fmt(s.rho, 4)}</td><td>{s.d_rho?.toPrecision(4) ?? '–'}</td>
            </tr>))}</tbody>
        </table>
        <div style={{ flex: '1 1 360px' }}>
          <Scatter pts={loadPts} ghost={unlPts} xLabel={tr('σ (MPa)')} yLabel={tr('Δρ (Ω·m)')} height={220} />
          <div className="muted">{tr('Điểm xanh: bậc gia tải và đỉnh · điểm mờ: bậc dỡ tải')}</div>
        </div>
      </div>}
      {!a.steps.length && <p className="muted">{tr('Không thấy bậc giữ tải nào (gia tải liên tục): vòng trễ tính trên đường liên tục.')}</p>}
    </>
  )
}

function StaticRun({ runId, sensor, act }) {
  const [d, setD] = useState(null)
  const [fitOpt, setFitOpt] = useState({ source: 'press', branch: 'loading', sigma_max_mpa: '' })
  const [offIn, setOffIn] = useState({})
  const reload = () => api(`/calib/runs/${runId}/static`).then(setD)
  useEffect(() => { setD(null); reload() }, [runId])
  useEffect(() => {
    if (!d?.recording) return
    const t = setInterval(reload, 3000)
    return () => clearInterval(t)
  }, [d?.recording, runId])
  if (!d) return <div className="card muted">{tr('Đang tải…')}</div>

  const series = Object.fromEntries(d.series.map(s => [s.source, s]))
  const fc = sensor?.fc_mpa
  const area = d.load_area_mm2
  const lim = fc ? 0.2 * fc : null
  const tr0 = d.trace
  const hasRho = tr0 && tr0.rho.some(v => v != null)
  const yLab = hasRho ? 'ρ (Ω·m)' : 'Us (V)'
  const chartSeries = [{ label: yLab, color: '#1f6feb' }]
  const chartData = tr0 ? [tr0.t, hasRho ? tr0.rho : tr0.us] : null
  if (tr0) for (const s of ['press', 'loadcell']) if (tr0[s]) { chartSeries.push({ label: tr(SRC[s]) + ' (kN)', color: s === 'press' ? '#d1495b' : '#2a9d55', scale: 'y2' }); chartData.push(tr0[s]) }
  const alignAuto = source => act(async () => { const r = await api(`/calib/runs/${runId}/align`, { method: 'POST', body: { source, auto: true } }); await reload(); return r }, tr('Đã căn tự động.'))
  const shift = (source, s) => act(async () => { await api(`/calib/runs/${runId}/align`, { method: 'POST', body: { source, shift_s: s } }); await reload() })
  const setOff = source => act(async () => {
    const v = num(offIn[source]); if (v == null) return
    const cur = series[source]; const base = cur.offset_s ?? 0
    await api(`/calib/runs/${runId}/align`, { method: 'POST', body: { source, offset_s: base + v } }); await reload()
  })
  const fit = () => act(async () => {
    await api(`/calib/runs/${runId}/fit-static`, { method: 'POST', body: { source: fitOpt.source, branch: fitOpt.branch, sigma_max_mpa: num(fitOpt.sigma_max_mpa) } })
    await reload()
  }, tr('Đã khớp mô hình. Kiểm tra R² rồi bấm Duyệt.'))
  const approve = mid => act(async () => { await api(`/calib/models/${mid}/approve`, { method: 'POST' }); await reload() }, tr('Đã duyệt. Từ giờ ứng suất của cục được tính bằng mô hình này.'))
  const m = d.models[0]
  const mp = m ? jp(m.params) : null

  return (
    <>
      <Step n="1" title={tr('Chuẩn bị')} done={!!d.t_from}
        hint={tr('Đặt cục vào máy nén, lót load cell đối chiếu cùng trục lực. Diện tích chịu nén Ac = {a} mm². σ = F / Ac.', { a: area })}>
        <ParamsForm run={d} act={act} reload={reload} fields={[
          { key: 'press', label: 'Máy nén (tên, số hiệu)' },
          { key: 'loadcell', label: 'Load cell đối chiếu (loại, tải định mức)' },
          { key: 'rate', label: 'Tốc độ gia tải (vd 0,5 MPa/s)' },
        ]} />
        <p className="muted">{fc ? tr('Cường độ nén fc = {fc} MPa → nên giữ σ ≤ 20% fc = {lim} MPa (≈ {kn} kN) để cục còn đàn hồi.', { fc, lim: fmt(lim, 2), kn: fmt(lim * area / 1000, 1) }) : tr('Chưa nhập cường độ nén fc của cục: nên giữ σ dưới 20% fc.')}</p>
      </Step>

      <Step n="2" title={tr('Ghi tín hiệu cục trong lúc nén')} done={!!d.t_to && !d.recording}
        hint={tr('Bấm Bắt đầu ghi trước khi gia tải ít nhất 10 giây (để lấy ρ lúc chưa tải), gia tải, giữ, dỡ tải, rồi bấm Dừng ghi.')}>
        <RecordBar run={d} sensor={sensor} act={act} reload={reload} />
      </Step>

      <Step n="3" title={tr('Nhập dữ liệu lực')} done={!!series.press}
        hint={tr('Xuất file lực từ phần mềm máy nén (CSV, TXT hoặc Excel: một cột thời gian, một cột lực). Load cell đối chiếu nhập tương tự để so. Hệ thống tự tìm dòng tiêu đề, cột, đơn vị và dấu thập phân.')}>
        <div className="row" style={{ alignItems: 'stretch' }}>
          <SeriesBox run={d} source="press" info={series.press} act={act} reload={reload} />
          <SeriesBox run={d} source="loadcell" info={series.loadcell} act={act} reload={reload} />
        </div>
        <p className="muted"><button className="link" onClick={() => download('/calib/template.csv', 'mau_file_luc_may_nen.csv')}>{tr('Tải file mẫu')}</button></p>
      </Step>

      <Step n="4" title={tr('Căn thời gian lực với tín hiệu cục')} done={d.series.some(s => s.align !== 'none')}
        hint={tr('Đồng hồ máy nén và server lệch nhau. "Tự động căn" dời file lực tới vị trí khớp nhất với ρ (tương quan chéo). Kiểm tra trên biểu đồ: lúc lực tăng thì ρ phải đổi cùng lúc.')}>
        {chartData ? <Chart series={chartSeries} data={chartData} height={300} yLabel={yLab} y2Label="F (kN)" /> : <p className="muted">{tr('Chưa có tín hiệu đã ghi.')}</p>}
        {d.series.map(s => (
          <div key={s.source} className="row" style={{ marginTop: 8 }}>
            <strong style={{ minWidth: 150 }}>{tr(SRC[s.source])}</strong>
            <button onClick={() => alignAuto(s.source)}>{tr('Tự động căn')}</button>
            {[-1, -0.1, 0.1, 1].map(x => <button key={x} className="secondary" onClick={() => shift(s.source, x)}>{x > 0 ? '+' : ''}{x} s</button>)}
            <input type="number" step="any" placeholder={tr('dời thêm (s)')} value={offIn[s.source] || ''} onChange={e => setOffIn({ ...offIn, [s.source]: e.target.value })} style={{ width: 110 }} />
            <button className="secondary" onClick={() => setOff(s.source)}>{tr('Dời')}</button>
            {s.t_start != null && <span className="muted">{tr('đầu file lúc')} {new Date(s.t_start * 1000).toLocaleTimeString(locale())}{s.corr != null && <> · r = {fmt(s.corr, 3)}</>}</span>}
          </div>))}
      </Step>

      <Step n="5" title={tr('Kết quả tự động')} done={!!d.analysis}
        hint={tr('Hệ thống tự tìm đỉnh lực, chia nhánh gia tải / dỡ tải, tìm các bậc giữ tải (lực gần như không đổi ≥ 2 s) và gán lực, σ, ρ cho từng bậc.')}>
        <Analysis a={d.analysis} t0={d.trace?.t?.[0]} />
      </Step>

      <Step n="6" title={tr('Khớp mô hình Δρ = K·σ')} done={!!m}
        hint={tr('ρ(0) lấy từ đoạn chưa tải đầu bản ghi. Mặc định chỉ dùng nhánh gia tải và bỏ điểm σ > 20% fc.')}>
        <div className="row">
          <label>{tr('Lực dùng để tính σ')}<select value={fitOpt.source} onChange={e => setFitOpt({ ...fitOpt, source: e.target.value })}>
            <option value="press">{tr('Máy nén')}</option><option value="loadcell">{tr('Load cell đối chiếu')}</option></select></label>
          <label>{tr('Nhánh')}<select value={fitOpt.branch} onChange={e => setFitOpt({ ...fitOpt, branch: e.target.value })}>
            <option value="loading">{tr('chỉ gia tải')}</option><option value="all">{tr('gia + dỡ tải')}</option></select></label>
          <label>{tr('σ tối đa (MPa)')}<input type="number" step="any" value={fitOpt.sigma_max_mpa} placeholder={lim ? fmt(lim, 2) : tr('không giới hạn')} onChange={e => setFitOpt({ ...fitOpt, sigma_max_mpa: e.target.value })} style={{ width: 120 }} /></label>
          <button onClick={fit} disabled={!d.series.length}>{tr('Khớp')}</button>
        </div>
        {m && <div className="row" style={{ alignItems: 'flex-start', marginTop: 12 }}>
          <div style={{ flex: '1 1 420px' }}>
            <Scatter pts={mp.points || []} ghost={mp.unloading || []} line={{ k: m.k, c: mp.intercept }} xLabel={tr('σ (MPa)')} yLabel={tr('Δρ (Ω·m)')} />
            <div className="muted">{tr('Điểm xanh: dùng để khớp · điểm mờ: nhánh dỡ tải · đường đỏ: mô hình')}</div>
          </div>
          <div style={{ flex: '1 1 300px' }}>
            {mp.loadcell
              ? <>
                  <strong>{tr('So lực máy nén với load cell')}</strong>
                  <table><tbody>
                    <tr><td>{tr('Load cell = a·Máy nén + b')}</td><td>a = {fmt(mp.loadcell.slope, 4)}, b = {fmt(mp.loadcell.offset_kn, 3)} kN</td></tr>
                    <tr><td>R²</td><td>{fmt(mp.loadcell.r2, 4)}</td></tr>
                    <tr><td>{tr('Lệch lớn nhất')}</td><td>{fmt(mp.loadcell.max_diff_kn, 3)} kN ({fmt(mp.loadcell.max_diff_pct, 2)} %)</td></tr>
                    <tr><td>{tr('Lệch trung bình')}</td><td>{fmt(mp.loadcell.mean_diff_kn, 3)} kN</td></tr>
                  </tbody></table>
                  <Scatter pts={mp.loadcell.points} line={{ k: 1, c: 0 }} xLabel={tr('Máy nén (kN)')} yLabel={tr('Load cell (kN)')} height={200} />
                </>
              : <p className="muted">{tr('Nhập cả file máy nén và load cell rồi căn thời gian cả hai để so lực.')}</p>}
          </div>
        </div>}
        {d.models.map(x => (
          <div key={x.id} className="row" style={{ marginTop: 10 }}>
            <span>{tr('Mô hình')} #{x.id}: K = <strong>{fmt(x.k, 5)}</strong> Ω·m/MPa · ρ(0) = {fmt(x.rho0, 4)} · R² = <strong>{fmt(x.r2, 4)}</strong> ·
              {' '}{tr('sai số σ')} = {fmt(x.rmse_mpa, 3)} MPa · {jp(x.params).n_points} {tr('điểm')} · {tr(SRC[jp(x.params).source] || '')}</span>
            {x.active ? <span className="badge good">{tr('Đang dùng')}</span> : <button onClick={() => approve(x.id)}>{tr('Duyệt và dùng')}</button>}
          </div>))}
      </Step>
    </>
  )
}

// ---------------------------------------------------------------- va đập
const XOPT = { energy: ['Năng lượng E = m·g·h (J)', 'energy_j'], velocity: ['Vận tốc chạm v = √(2gh) (m/s)', 'velocity_ms'], momentum: ['Xung lượng p = m·v (kg·m/s)', 'momentum_kgms'] }

function ImpactRun({ runId, sensor, act }) {
  const [d, setD] = useState(null)
  const [h, setH] = useState('0.5')
  const [mass, setMass] = useState('')
  const [open, setOpen] = useState(null)
  const [fitOpt, setFitOpt] = useState({ x: 'energy', use: 'peak' })
  const reload = () => api(`/calib/runs/${runId}/impact`).then(setD)
  useEffect(() => { setD(null); setOpen(null); reload() }, [runId])
  const pending = d?.drops.some(x => x.metrics?.provisional)
  useEffect(() => {
    if (!d?.recording && !pending) return
    const t = setInterval(reload, 2000)
    return () => clearInterval(t)
  }, [d?.recording, pending, runId])
  if (!d) return <div className="card muted">{tr('Đang tải…')}</div>

  const p = jp(d.params)
  const m = num(mass) || p.mass_kg
  const hh = num(h)
  const drop = () => act(async () => {
    await api(`/calib/runs/${runId}/drops`, { method: 'POST', body: { height_m: hh, mass_kg: num(mass) } }); await reload()
  }, tr('Đã đánh dấu lần thả. Kết quả có sau khoảng 15 giây.'))
  const del = id => act(async () => { await api(`/calib/drops/${id}`, { method: 'DELETE' }); await reload() })
  const shift = (id, s) => act(async () => { await api(`/calib/drops/${id}/shift`, { method: 'POST', body: { shift_s: s } }); await reload() })
  const fit = () => act(async () => { await api(`/calib/runs/${runId}/fit-impact`, { method: 'POST', body: fitOpt }); await reload() }, tr('Đã khớp.'))
  const mod = d.models[0]
  const mp = mod ? jp(mod.params) : null
  const q = d.drops.find(x => x.metrics?.quantity)?.metrics.quantity || 'rho'
  const unitQ = q === 'rho' ? 'Ω·m' : 'V'
  const openDrop = d.drops.find(x => x.id === open)

  return (
    <>
      <Step n="1" title={tr('Chuẩn bị')} done={!!p.mass_kg}
        hint={tr('Đặt cục trên đế cứng, quả nặng rơi thẳng đứng vào tâm mặt trên (nên có tấm thép mỏng để lực phân bố đều). Đo độ cao từ đáy quả nặng tới mặt cục.')}>
        <ParamsForm run={d} act={act} reload={reload} fields={[
          { key: 'mass_kg', label: 'Khối lượng quả nặng (kg)', type: 'number' },
          { key: 'striker', label: 'Quả nặng (hình dạng, đầu va)' },
          { key: 'pad', label: 'Tấm đệm / đế' },
        ]} />
      </Step>

      <Step n="2" title={tr('Ghi tín hiệu')} done={!!d.t_from}
        hint={tr('Trong lúc ghi va đập, mạch ghi 100 mẫu/giây và tự tắt lọc gai (cả ở mạch và server) để không xoá xung va đập; dừng ghi thì bật lại. Ở 100 mẫu/giây chỉ thấy được đỉnh và phần hồi phục, không thấy dạng xung vài mili giây.')}>
        <RecordBar run={d} sensor={sensor} act={act} reload={reload} />
      </Step>

      <Step n="3" title={tr('Thả quả nặng')} done={d.drops.length > 0}
        hint={tr('Nhập độ cao, bấm Thả đúng lúc quả nặng chạm cục (lệch 1–2 giây vẫn được: hệ thống tìm đỉnh trong khoảng −2…+4 s quanh mốc). Chờ khoảng 10 giây giữa hai lần thả để tín hiệu hồi về.')}>
        <div className="row">
          <label>{tr('Độ cao h (m)')}<input type="number" step="any" min="0" value={h} onChange={e => setH(e.target.value)} style={{ width: 110 }} /></label>
          <label>{tr('Khối lượng (kg)')}<input type="number" step="any" value={mass} placeholder={p.mass_kg ?? ''} onChange={e => setMass(e.target.value)} style={{ width: 110 }} /></label>
          {m && hh > 0 && <span className="muted">E = {fmt(m * G * hh, 2)} J · v = {fmt(Math.sqrt(2 * G * hh), 2)} m/s</span>}
          <button onClick={drop} disabled={!d.recording || !m || !(hh > 0)} style={{ fontSize: 18, padding: '10px 28px' }}>{tr('Thả!')}</button>
          {!d.recording && <span className="muted">{tr('Bấm Bắt đầu ghi ở bước 2 trước.')}</span>}
        </div>
        <table style={{ marginTop: 12 }}>
          <thead><tr><th>#</th><th>{tr('Giờ')}</th><th>m (kg)</th><th>h (m)</th><th>E (J)</th><th>v (m/s)</th>
            <th>{tr('Đỉnh')} Δ{q === 'rho' ? 'ρ' : 'Us'} ({unitQ})</th><th>ΔUs (mV)</th><th>{tr('Còn lại')}</th><th>{tr('Hồi phục (s)')}</th><th>SNR</th><th></th></tr></thead>
          <tbody>{d.drops.map((x, i) => {
            const mt = x.metrics || {}
            const st = { ok: '', weak: tr('yếu'), pending: tr('đang chờ dữ liệu…'), no_data: tr('không có dữ liệu') }[mt.status]
            return (
              <tr key={x.id} style={open === x.id ? { background: 'var(--bg)' } : null}>
                <td>{i + 1}</td><td>{new Date(x.t_mark).toLocaleTimeString(locale())}</td><td>{fmt(x.mass_kg, 3)}</td><td>{fmt(x.height_m, 3)}</td>
                <td>{fmt(x.energy_j, 2)}</td><td>{fmt(x.velocity_ms, 2)}</td>
                <td>{mt.peak != null ? <strong>{mt.peak.toPrecision(4)}</strong> : '–'} {st && <span className="muted">{st}</span>}</td>
                <td>{mt.peak_us != null ? fmt(mt.peak_us * 1000, 3) : '–'}</td>
                <td>{mt.residual != null ? mt.residual.toPrecision(3) : '–'}</td>
                <td>{fmt(mt.recovery_s, 2)}</td><td>{fmt(mt.snr, 0)}</td>
                <td style={{ whiteSpace: 'nowrap' }}>
                  <button className="link" onClick={() => setOpen(open === x.id ? null : x.id)}>{tr('xem')}</button>{' '}
                  <button className="link" onClick={() => del(x.id)}>{tr('xoá')}</button>
                </td>
              </tr>)
          })}
            {!d.drops.length && <tr><td colSpan="12" className="muted">{tr('Chưa có lần thả nào.')}</td></tr>}
          </tbody>
        </table>
        {openDrop && <div style={{ marginTop: 10 }}>
          <div className="row">
            <strong>{tr('Lần thả lúc')} {new Date(openDrop.t_mark).toLocaleTimeString(locale())}</strong>
            {openDrop.metrics?.dt_peak_s != null && <span className="muted">{tr('đỉnh cách mốc')} {fmt(openDrop.metrics.dt_peak_s, 2)} s · {tr('độ rộng nửa đỉnh')} {fmt(openDrop.metrics.fwhm_s, 2)} s</span>}
            <span className="muted">{tr('Dời mốc nếu bấm Thả quá sớm/muộn:')}</span>
            {[-2, -0.5, 0.5, 2].map(s => <button key={s} className="secondary" onClick={() => shift(openDrop.id, s)}>{s > 0 ? '+' : ''}{s} s</button>)}
          </div>
          <Trace trace={openDrop.metrics?.trace} />
        </div>}
      </Step>

      <Step n="4" title={tr('Khớp đáp ứng theo mức va đập')} done={!!mod}
        hint={tr('Δ đỉnh (hoặc độ lệch còn lại) theo năng lượng, vận tốc hoặc xung lượng. Mô hình va đập để đánh giá độ nhạy, không dùng để tính ứng suất tĩnh.')}>
        <div className="row">
          <label>{tr('Trục ngang')}<select value={fitOpt.x} onChange={e => setFitOpt({ ...fitOpt, x: e.target.value })}>
            {Object.entries(XOPT).map(([k, v]) => <option key={k} value={k}>{tr(v[0])}</option>)}</select></label>
          <label>{tr('Đại lượng')}<select value={fitOpt.use} onChange={e => setFitOpt({ ...fitOpt, use: e.target.value })}>
            <option value="peak">{tr('Δ đỉnh')}</option><option value="residual">{tr('Δ còn lại sau 6–11 s')}</option></select></label>
          <button onClick={fit} disabled={d.drops.length < 2}>{tr('Khớp')}</button>
        </div>
        {mod && <div className="row" style={{ alignItems: 'flex-start', marginTop: 12 }}>
          <div style={{ flex: '1 1 420px' }}>
            <Scatter pts={(mp.points || []).map(p2 => [p2[0], p2[1]])} line={{ k: mod.k, c: mp.intercept }}
              xLabel={tr(XOPT[mp.x]?.[0] || '')} yLabel={`Δ${mp.quantity === 'rho' ? 'ρ' : 'Us'} (${mp.quantity === 'rho' ? 'Ω·m' : 'V'})`} />
          </div>
          <div style={{ flex: '1 1 300px' }}>
            <table><tbody>
              <tr><td>{tr('Độ nhạy (độ dốc)')}</td><td><strong>{mod.k.toPrecision(4)}</strong></td></tr>
              <tr><td>{tr('Hệ số chặn')}</td><td>{mp.intercept.toPrecision(3)}</td></tr>
              <tr><td>{tr('Qua gốc toạ độ')}</td><td>{mp.slope_origin.toPrecision(4)}</td></tr>
              <tr><td>R²</td><td>{fmt(mod.r2, 4)}</td></tr>
              {mp.power && <tr><td>{tr('Dạng luỹ thừa')}</td><td>Δ = {mp.power.a.toPrecision(3)} · x<sup>{fmt(mp.power.b, 3)}</sup></td></tr>}
              <tr><td>{tr('Số lần thả dùng')}</td><td>{mp.points.length}</td></tr>
            </tbody></table>
          </div>
        </div>}
      </Step>
    </>
  )
}

// ---------------------------------------------------------------- ghi bậc thủ công (cách cũ)
function ManualRun({ runId, sensor, act, setMsg }) {
  const [run, setRun] = useState(null)
  const [loadKn, setLoadKn] = useState('0')
  const [windowS, setWindowS] = useState('3')
  const reload = () => api(`/calib/runs/${runId}`).then(setRun)
  useEffect(() => { setRun(null); reload() }, [runId])
  if (!run) return <div className="card muted">{tr('Đang tải…')}</div>
  const addStep = () => act(async () => {
    const st = await api(`/calib/runs/${run.id}/steps`, { method: 'POST', body: { load_kn: Number(loadKn), window_s: Number(windowS) } })
    await reload()
    setMsg(tr('Đã ghi bậc {kn} kN: ρ = {rho} ± {sd} Ω·m ({n} mẫu)', { kn: st.load_kn, rho: fmt(st.rho, 4), sd: fmt(st.rho_std, 4), n: st.n_samples }))
  })
  const delStep = id => act(async () => { await api(`/calib/steps/${id}`, { method: 'DELETE' }); await reload() })
  const fit = () => act(async () => { await api(`/calib/runs/${run.id}/fit`, { method: 'POST' }); await reload() }, tr('Đã khớp mô hình. Kiểm tra R² rồi bấm Duyệt.'))
  const approve = mid => act(async () => { await api(`/calib/models/${mid}/approve`, { method: 'POST' }); await reload() }, tr('Đã duyệt. Từ giờ ứng suất của cục được tính bằng mô hình này.'))
  const latest = run.models?.[0]
  const zero = run.steps.length ? run.steps.reduce((a, s) => (Math.abs(s.stress_mpa) < Math.abs(a.stress_mpa) ? s : a), run.steps[0]) : null
  return (
    <div className="card">
      <h2>{tr('Lần #{n}: ghi từng bậc tải', { n: run.id })}</h2>
      <p className="muted">
        {tr('Gia tải trên máy nén, chờ tín hiệu ổn định, nhập lực đang gia rồi bấm')} <strong>{tr('Ghi bậc')}</strong>.{' '}
        {tr('Hệ thống lấy trung bình ρ trong {n} giây gần nhất. Nên ghi bậc 0 kN đầu tiên và giữ ứng suất dưới 20% cường độ nén.', { n: windowS })}
      </p>
      <div className="row">
        <label>{tr('Lực đang gia (kN)')}<input type="number" step="any" value={loadKn} onChange={e => setLoadKn(e.target.value)} style={{ width: 140 }} /></label>
        <label>{tr('Lấy trung bình (giây)')}<input type="number" min="0.5" max="60" step="0.5" value={windowS} onChange={e => setWindowS(e.target.value)} style={{ width: 120 }} /></label>
        <button onClick={addStep} disabled={!sensor?.online}>{tr('Ghi bậc')}</button>
        {!sensor?.online && <span className="error">{tr('Cục đang offline')}</span>}
      </div>
      <div className="row" style={{ alignItems: 'flex-start', marginTop: 12 }}>
        <table style={{ flex: '1 1 380px' }}>
          <thead><tr><th>{tr('Lực (kN)')}</th><th>{tr('σ (MPa)')}</th><th>{tr('ρ (Ω·m)')}</th><th>{tr('± ρ')}</th><th>T (°C)</th><th>{tr('Mẫu')}</th><th></th></tr></thead>
          <tbody>{run.steps.map(s => (
            <tr key={s.id}>
              <td>{s.load_kn}</td><td>{fmt(s.stress_mpa, 3)}</td><td>{fmt(s.rho, 4)}</td><td>{fmt(s.rho_std, 4)}</td>
              <td>{fmt(s.temp, 1)}</td><td>{s.n_samples}</td>
              <td><button className="link" onClick={() => delStep(s.id)}>{tr('xoá')}</button></td>
            </tr>))}
            {!run.steps.length && <tr><td colSpan="7" className="muted">{tr('Chưa có bậc nào.')}</td></tr>}
          </tbody>
        </table>
        <div style={{ flex: '1 1 380px' }}>
          <Scatter pts={run.steps.map(s => [s.stress_mpa, s.rho - zero.rho])} line={latest ? { k: latest.k, c: jp(latest.params).intercept || 0 } : null} xLabel={tr('σ (MPa)')} yLabel={tr('Δρ (Ω·m)')} />
        </div>
      </div>
      <div className="row" style={{ marginTop: 12 }}>
        <button onClick={fit} disabled={run.steps.length < 2}>{tr('Khớp mô hình Δρ = K·σ')}</button>
      </div>
      {run.models.map(m => (
        <div key={m.id} className="row" style={{ marginTop: 10 }}>
          <span>{tr('Mô hình')} #{m.id}: K = <strong>{fmt(m.k, 5)}</strong> Ω·m/MPa · ρ(0) = {fmt(m.rho0, 4)} ·
            R² = <strong>{fmt(m.r2, 4)}</strong> · {tr('sai số σ')} = {fmt(m.rmse_mpa, 3)} MPa · {tr('ρs0 quy về 20 °C')} = {fmt(m.rho0_ref, 4)}</span>
          {m.active ? <span className="badge good">{tr('Đang dùng')}</span> : <button onClick={() => approve(m.id)}>{tr('Duyệt và dùng')}</button>}
        </div>
      ))}
    </div>
  )
}

// ---------------------------------------------------------------- trang
const KIND_CARDS = [
  ['static', 'Nén tĩnh', 'Cục đặt trong máy nén, có load cell đối chiếu. Ghi tín hiệu cục trong cả lần nén rồi nhập file lực của máy nén và load cell để khớp Δρ = K·σ.'],
  ['impact', 'Va đập', 'Thả quả nặng khối lượng m từ độ cao h lên cục. Mỗi lần thả bấm một nút, hệ thống tìm đỉnh đáp ứng và khớp theo năng lượng va đập.'],
  ['manual', 'Ghi bậc thủ công', 'Cách cũ: giữ từng bậc tải trên máy nén, nhập lực bằng tay, hệ thống lấy trung bình ρ vài giây.'],
]

export default function Calibration({ sensorId }) {
  const [sensors, setSensors] = useState([])
  const [sid, setSid] = useState(sensorId)
  const [runs, setRuns] = useState([])
  const [runId, setRunId] = useState(null)
  const [kind, setKind] = useState('static')
  const [note, setNote] = useState('')
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const sensor = sensors.find(s => s.id === sid)
  const run = runs.find(r => r.id === runId)

  useEffect(() => {
    const load = () => api('/overview').then(setSensors).catch(e => setErr(e.message))
    load()
    const t = setInterval(load, 2000)
    return () => clearInterval(t)
  }, [])
  const loadRuns = () => sid && api(`/calib/runs?sensor_id=${sid}`).then(setRuns).catch(e => setErr(e.message))
  useEffect(() => { setRunId(null); loadRuns() }, [sid])

  const act = async (fn, okMsg) => {
    setErr(''); setMsg(''); setBusy(true)
    try { const r = await fn(); if (okMsg) setMsg(okMsg); return r } catch (e) { setErr(e.message) } finally { setBusy(false) }
  }
  const newRun = () => act(async () => {
    const r = await api('/calib/runs', { method: 'POST', body: { sensor_id: sid, note, kind } })
    setNote(''); await loadRuns(); setRunId(r.id)
  }, tr('Đã tạo lần hiệu chuẩn mới.'))
  const delRun = id => act(async () => {
    if (!confirm(tr('Xoá lần hiệu chuẩn này? Mẫu đã ghi của cục vẫn giữ.'))) return
    await api(`/calib/runs/${id}`, { method: 'DELETE' }); if (runId === id) setRunId(null); await loadRuns()
  })
  const eq14 = () => act(async () => {
    const m = await api(`/sensors/${sid}/models/eq14`, { method: 'POST' })
    setMsg(tr('Đã tạo mô hình Eq.14: ρ(0) = {rho} Ω·m, K = {k}. Vào trang cục để duyệt.', { rho: fmt(m.rho0, 4), k: fmt(m.k, 5) }))
  })

  if (!isAdmin()) return <div className="card">{tr('Chỉ quản trị viên được hiệu chuẩn. Kết quả hiệu chuẩn xem ở trang từng cục.')}</div>
  const runKind = run?.kind || 'manual'
  const progress = r => r.kind === 'impact' ? `${r.n_drops} ${tr('lần thả')}` : r.kind === 'static' ? `${r.n_series} ${tr('file lực')}` : `${r.n_steps} ${tr('bậc')}`

  return (
    <>
      <h1>{tr('Hiệu chuẩn')}</h1>
      <div style={{ position: 'sticky', top: 0, zIndex: 5 }}>
        {err && <div className="error card" style={{ padding: 10 }}>{err}</div>}
        {msg && <div className="ok card" style={{ padding: 10 }}>{msg}</div>}
      </div>

      <div className="card">
        <div className="form">
          <label>{tr('Cục cần hiệu chuẩn')}
            <select value={sid || ''} onChange={e => setSid(Number(e.target.value) || null)}>
              <option value="">{tr('— chọn —')}</option>
              {sensors.map(s => <option key={s.id} value={s.id}>{s.code} {s.name} {s.online ? '' : '(offline)'}</option>)}
            </select>
          </label>
          {sensor && <div className="muted">
            <span className={'dot' + (sensor.online ? ' on' : '')} /> {sensor.online ? 'online' : 'offline'} ·
            {' '}{tr('ρ hiện tại')} <strong>{fmt(sensor.latest?.rho, 4)}</strong> Ω·m · {fmt(sensor.latest?.temp, 1)} °C ·
            {' '}{tr('diện tích nén')} {sensor.load_area_mm2} mm²{sensor.fc_mpa ? ` · fc ${sensor.fc_mpa} MPa` : ''}
          </div>}
        </div>
      </div>

      {sid && <div className="card">
        <h2>{tr('Bắt đầu lần hiệu chuẩn mới')}</h2>
        <div className="row" style={{ alignItems: 'stretch' }}>
          {KIND_CARDS.map(([k, title, desc]) => (
            <label key={k} className="tile" style={{ flex: '1 1 240px', cursor: 'pointer', borderColor: kind === k ? 'var(--accent)' : undefined, borderWidth: kind === k ? 2 : 1 }}>
              <input type="radio" name="kind" checked={kind === k} onChange={() => setKind(k)} style={{ marginRight: 8 }} />
              <strong>{tr(title)}</strong>
              <div className="muted" style={{ marginTop: 6 }}>{tr(desc)}</div>
            </label>))}
        </div>
        <div className="row" style={{ marginTop: 12 }}>
          <input placeholder={tr('Ghi chú (người làm, mẫu, điều kiện…)')} value={note} onChange={e => setNote(e.target.value)} style={{ flex: 1 }} />
          <button onClick={newRun} disabled={busy}>{tr('Bắt đầu lần mới')}</button>
          <button className="secondary" onClick={eq14} disabled={busy} title={tr('Không có máy nén: đo ρ(0) lúc không tải, lấy K từ Eq. 14/15')}>{tr('Tạo nhanh từ Eq.14')}</button>
        </div>

        <h2 style={{ marginTop: 18 }}>{tr('Các lần đã làm')}</h2>
        <table>
          <thead><tr><th>#</th><th>{tr('Kiểu')}</th><th>{tr('Ngày')}</th><th>{tr('Người làm')}</th><th>{tr('Ghi chú')}</th><th>{tr('Tiến độ')}</th><th>{tr('Trạng thái')}</th><th></th></tr></thead>
          <tbody>{runs.map(r => (
            <tr key={r.id} style={r.id === runId ? { background: 'var(--bg)' } : null}>
              <td>{r.id}</td><td><span className="badge">{tr(KIND_LABEL[r.kind || 'manual'])}</span></td>
              <td>{new Date(r.created_at).toLocaleString(locale())}</td><td>{r.created_by}</td>
              <td>{r.note}</td><td>{progress(r)}</td><td>{r.status === 'fitted' ? tr('đã khớp') : tr('đang làm')}</td>
              <td style={{ whiteSpace: 'nowrap' }}>
                <button className="secondary" onClick={() => setRunId(r.id)}>{tr('Mở')}</button>{' '}
                <button className="link" onClick={() => delRun(r.id)}>{tr('xoá')}</button>
              </td>
            </tr>))}
            {!runs.length && <tr><td colSpan="8" className="muted">{tr('Chưa có lần nào.')}</td></tr>}
          </tbody>
        </table>
      </div>}

      {run && <h2>{tr('Lần #{n}', { n: run.id })} · {tr(KIND_LABEL[runKind])}{run.note ? ` · ${run.note}` : ''}</h2>}
      {run && runKind === 'static' && <StaticRun runId={run.id} sensor={sensor} act={act} />}
      {run && runKind === 'impact' && <ImpactRun runId={run.id} sensor={sensor} act={act} />}
      {run && runKind === 'manual' && <ManualRun runId={run.id} sensor={sensor} act={act} setMsg={setMsg} />}

      {sid && <AiModel sid={sid} online={!!sensor?.online} />}
    </>
  )
}
