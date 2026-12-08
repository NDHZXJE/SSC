import { t as tr, locale } from '../i18n'
import { useEffect, useState } from 'react'
import { api, fmt, isAdmin, upload } from '../api'
import Chart from '../Chart'
import AiModel from './AiModel'

// Ba loại hiệu chuẩn: nén tĩnh trên máy nén (import file lực + load cell đối chiếu), va đập thả quả nặng,
// và gõ tay từng bậc như trước. Server: main.py (lần hiệu chuẩn, khớp mô hình) + calib2.py (ghi, file lực, xung).
const KINDS = () => [
  ['static', tr('Nén tĩnh (máy nén)'), tr('Ghi tín hiệu trong lúc máy nén chạy, sau đó import file lực của máy nén (và load cell đối chiếu). Server tự căn thời gian, tìm các bậc giữ tải và khớp Δρ = K·σ.')],
  ['impact', tr('Va đập (thả quả nặng)'), tr('Ghi tín hiệu trong lúc thả quả nặng m từ độ cao h. Server tách từng xung, đo đỉnh Δρ, thời gian lên, thời gian hồi và so với năng lượng m·g·h.')],
  ['step', tr('Gõ tay từng bậc'), tr('Cách cũ: gia tải, chờ ổn định, gõ lực đang gia rồi bấm Ghi bậc.')],
]
const kindLabel = k => (KINDS().find(x => x[0] === k) || KINDS()[2])[1]
const UNITS = ['kN', 'N', 'kgf', 'tf', 'MN']
const G = 9.81
const parseParams = p => (typeof p === 'string' ? JSON.parse(p || '{}') : p || {})

// Δρ theo σ: chấm xanh gia tải, chấm cam dỡ tải, đường đỏ là mô hình đã khớp.
function FitPlot({ steps, model }) {
  if (steps.length < 1) return null
  const W = 520, H = 260, P = 44
  const zero = steps.reduce((a, s) => (Math.abs(s.stress_mpa) < Math.abs(a.stress_mpa) ? s : a), steps[0])
  const pts = steps.map(s => [s.stress_mpa, s.rho - zero.rho, s.branch])
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1])
  const x0 = Math.min(0, ...xs), x1 = Math.max(...xs, 1e-6)
  let y0 = Math.min(0, ...ys), y1 = Math.max(0, ...ys)
  if (y1 - y0 < 1e-9) { y0 -= 1; y1 += 1 }
  const X = x => P + (x - x0) / (x1 - x0 || 1) * (W - 2 * P)
  const Y = y => H - P - (y - y0) / (y1 - y0) * (H - 2 * P)
  const c = model?.params ? parseParams(model.params).intercept || 0 : 0
  const hasDown = pts.some(p => p[2] === 'down')
  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', maxWidth: W }}>
      <line x1={P} x2={W - P} y1={Y(0)} y2={Y(0)} stroke="currentColor" opacity=".25" />
      <line x1={X(0)} x2={X(0)} y1={P / 2} y2={H - P} stroke="currentColor" opacity=".25" />
      <text x={W / 2} y={H - 8} textAnchor="middle" fontSize="12" fill="currentColor" opacity=".7">{tr('σ (MPa)')}</text>
      <text x={12} y={H / 2} fontSize="12" fill="currentColor" opacity=".7" transform={`rotate(-90 12 ${H / 2})`} textAnchor="middle">{tr('Δρ (Ω·m)')}</text>
      <text x={P - 4} y={Y(y1) + 4} textAnchor="end" fontSize="11" fill="currentColor" opacity=".6">{y1.toFixed(3)}</text>
      <text x={P - 4} y={Y(y0) + 4} textAnchor="end" fontSize="11" fill="currentColor" opacity=".6">{y0.toFixed(3)}</text>
      <text x={X(x1)} y={H - P + 14} textAnchor="middle" fontSize="11" fill="currentColor" opacity=".6">{x1.toFixed(1)}</text>
      {model && <line x1={X(x0)} y1={Y(model.k * x0 + c)} x2={X(x1)} y2={Y(model.k * x1 + c)} stroke="#d1495b" strokeWidth="1.5" />}
      {pts.map((p, i) => <circle key={i} cx={X(p[0])} cy={Y(p[1])} r="4" fill={p[2] === 'down' ? '#e8871e' : '#1f6feb'} />)}
      {hasDown && <g fontSize="11" fill="currentColor">
        <circle cx={W - P - 90} cy={P / 2} r="4" fill="#1f6feb" /><text x={W - P - 82} y={P / 2 + 4}>{tr('gia tải')}</text>
        <circle cx={W - P - 30} cy={P / 2} r="4" fill="#e8871e" /><text x={W - P - 22} y={P / 2 + 4}>{tr('dỡ tải')}</text>
      </g>}
    </svg>
  )
}

// Bắt đầu / dừng đoạn ghi tín hiệu của một lần hiệu chuẩn.
function RecordBox({ run, online, onChange, act, busy, rates = [100] }) {
  const rec = run.recording
  const active = rec && !rec.t_to
  const [rate, setRate] = useState(100)
  const [now, setNow] = useState(Date.now())
  useEffect(() => { if (!active) return; const t = setInterval(() => setNow(Date.now()), 500); return () => clearInterval(t) }, [active])
  const secs = rec ? ((rec.t_to ? new Date(rec.t_to) : now) - new Date(rec.t_from)) / 1000 : 0
  const start = () => act(async () => { await api(`/calib/runs/${run.id}/record/start`, { method: 'POST', body: { rate_sps: Number(rate) } }); await onChange() })
  const stop = () => act(async () => { await api(`/calib/runs/${run.id}/record/stop`, { method: 'POST' }); await onChange() })
  return (
    <div className="row">
      {!active && rates.length > 1 && <label>{tr('Tốc độ lấy mẫu')}
        <select value={rate} onChange={e => setRate(e.target.value)}>{rates.map(r => <option key={r} value={r}>{r} {tr('mẫu/s')}</option>)}</select>
      </label>}
      {!active && <button className="rec-btn" onClick={start} disabled={busy || !online}>● {rec ? tr('Ghi lại từ đầu') : tr('Bắt đầu ghi')}</button>}
      {active && <><span className="rec-on">● REC {secs.toFixed(0)} s</span>
        <button onClick={stop} disabled={busy}>■ {tr('Dừng ghi')}</button></>}
      {rec && !active && <span className="muted">{tr('Đã ghi {s} giây, {r} mẫu/s, lúc {t}', { s: secs.toFixed(0), r: rec.rate_sps, t: new Date(rec.t_from).toLocaleString(locale()) })}</span>}
      {!online && !active && <span className="error">{tr('Cục đang offline')}</span>}
    </div>
  )
}

// Biểu đồ tín hiệu (ρ hoặc Us) chồng với lực máy nén / load cell trên cùng trục thời gian.
function SeriesView({ s }) {
  const useRho = s.rho.some(v => v != null)
  const series = [{ label: useRho ? 'ρ (Ω·m)' : 'Us (V)', color: '#1f6feb' }]
  const data = [s.t.map(x => s.t0 + x), useRho ? s.rho : s.us]
  if (s.press) { series.push({ label: tr('Lực máy nén (kN)'), color: '#d1495b', scale: 'y2' }); data.push(s.press) }
  if (s.ref) { series.push({ label: tr('Load cell (kN)'), color: '#2a9d8f', scale: 'y2' }); data.push(s.ref) }
  return <Chart series={series} data={data} height={300} yLabel={series[0].label} y2Label={s.press ? 'kN' : undefined} />
}

function ForceImport({ run, act, busy, onDone }) {
  const [file, setFile] = useState(null)
  const [pv, setPv] = useState(null)
  const [map, setMap] = useState({ time: 0, press: 1, ref: -1, unit: 'kN', ref_unit: 'kN', time_unit: 's', tz_h: 7 })
  const preview = f => act(async () => {
    setFile(f); setPv(null)
    if (!f) return
    const p = await upload(`/calib/runs/${run.id}/force/preview`, f)
    setPv(p)
    setMap(m => ({ ...m, time: p.guess.time ?? 0, press: p.guess.press ?? 1, ref: p.guess.ref ?? -1 }))
  })
  const doImport = () => act(async () => {
    const r = await upload(`/calib/runs/${run.id}/force`, file, {
      time_col: map.time, press_col: map.press, ref_col: map.ref, unit: map.unit, ref_unit: map.ref_unit,
      time_unit: map.time_unit, tz_h: map.tz_h,
    })
    setPv(null); setFile(null)
    await onDone(r)
  })
  const ff = parseParams(run.params).force_file
  const colSel = (k, none) => (
    <select value={map[k]} onChange={e => setMap({ ...map, [k]: Number(e.target.value) })}>
      {none && <option value={-1}>{tr('— không có —')}</option>}
      {pv.columns.map((c, i) => <option key={i} value={i}>{c}</option>)}
    </select>)
  return (
    <>
      {ff && <p className="muted">{tr('Đã import {name}: {n} dòng, thời gian {kind}, cột {cols}', {
        name: ff.name, n: ff.n, kind: ff.time === 'abs' ? tr('giờ tuyệt đối') : tr('tính từ lúc bắt đầu'),
        cols: ff.cols.filter(Boolean).join(' · '),
      })}</p>}
      <div className="row">
        <input type="file" accept=".csv,.txt,.tsv,.dat,.xlsx,.xls" onChange={e => preview(e.target.files[0])} disabled={busy} />
      </div>
      {pv && <>
        <p className="muted">{tr('{n} dòng số liệu. Kiểm tra các cột rồi bấm Import.', { n: pv.n })}</p>
        <div className="row">
          <label>{tr('Cột thời gian')}{colSel('time')}</label>
          <label>{tr('Đơn vị thời gian')}<select value={map.time_unit} onChange={e => setMap({ ...map, time_unit: e.target.value })}>
            {['s', 'ms', 'min'].map(u => <option key={u}>{u}</option>)}</select></label>
          <label>{tr('Cột lực máy nén')}{colSel('press')}</label>
          <label>{tr('Đơn vị')}<select value={map.unit} onChange={e => setMap({ ...map, unit: e.target.value })}>{UNITS.map(u => <option key={u}>{u}</option>)}</select></label>
          <label>{tr('Cột load cell đối chiếu')}{colSel('ref', true)}</label>
          {map.ref >= 0 && <label>{tr('Đơn vị')}<select value={map.ref_unit} onChange={e => setMap({ ...map, ref_unit: e.target.value })}>{UNITS.map(u => <option key={u}>{u}</option>)}</select></label>}
          <label title={tr('Chỉ dùng khi cột thời gian là ngày giờ không ghi múi giờ')}>{tr('Múi giờ của máy nén (UTC+)')}
            <input type="number" step="0.5" value={map.tz_h} onChange={e => setMap({ ...map, tz_h: e.target.value })} style={{ width: 80 }} /></label>
        </div>
        <div style={{ overflowX: 'auto', marginTop: 8 }}>
          <table className="small">
            <thead><tr>{pv.columns.map((c, i) => <th key={i} style={{
              color: i === map.time ? '#1f6feb' : i === map.press ? '#d1495b' : i === map.ref ? '#2a9d8f' : undefined,
            }}>{c}</th>)}</tr></thead>
            <tbody>{pv.rows.slice(0, 8).map((r, i) => <tr key={i}>{r.map((v, j) => <td key={j}>{v}</td>)}</tr>)}</tbody>
          </table>
        </div>
        <div className="row" style={{ marginTop: 8 }}><button onClick={doImport} disabled={busy}>{tr('Import')}</button></div>
      </>}
    </>
  )
}

function ModelList({ run, act, busy, reload }) {
  const fit = () => act(async () => { await api(`/calib/runs/${run.id}/fit`, { method: 'POST' }); await reload() }, tr('Đã khớp mô hình. Kiểm tra R² rồi bấm Duyệt.'))
  const approve = mid => act(async () => { await api(`/calib/models/${mid}/approve`, { method: 'POST' }); await reload() }, tr('Đã duyệt. Từ giờ ứng suất của cục được tính bằng mô hình này.'))
  return <>
    <div className="row" style={{ marginTop: 12 }}>
      <button onClick={fit} disabled={busy || run.steps.length < 2}>{tr('Khớp mô hình Δρ = K·σ')}</button>
    </div>
    {run.models.map(m => (
      <div key={m.id} className="row" style={{ marginTop: 10 }}>
        <span>{tr('Mô hình')} #{m.id}: K = <strong>{fmt(m.k, 5)}</strong> Ω·m/MPa · ρ(0) = {fmt(m.rho0, 4)} ·
          R² = <strong>{fmt(m.r2, 4)}</strong> · {tr('sai số σ')} = {fmt(m.rmse_mpa, 3)} MPa · {tr('ρs0 quy về 20 °C')} = {fmt(m.rho0_ref, 4)}</span>
        {m.active ? <span className="badge good">{tr('Đang dùng')}</span> : <button onClick={() => approve(m.id)} disabled={busy}>{tr('Duyệt và dùng')}</button>}
      </div>
    ))}
  </>
}

function StepsTable({ steps, onDelete }) {
  const auto = steps.some(s => s.branch)
  return (
    <table style={{ flex: '1 1 380px' }}>
      <thead><tr><th>{tr('Lực (kN)')}</th><th>{tr('σ (MPa)')}</th><th>{tr('ρ (Ω·m)')}</th><th>{tr('± ρ')}</th>
        {auto ? <th>{tr('Nhánh')}</th> : <th>T (°C)</th>}<th>{tr('Mẫu')}</th><th></th></tr></thead>
      <tbody>{steps.map(s => (
        <tr key={s.id}>
          <td>{fmt(s.load_kn, 2)}</td><td>{fmt(s.stress_mpa, 3)}</td><td>{fmt(s.rho, 4)}</td><td>{fmt(s.rho_std, 4)}</td>
          {auto ? <td>{s.branch === 'down' ? tr('dỡ tải') : s.branch === 'up' ? tr('gia tải') : tr('gõ tay')}</td> : <td>{fmt(s.temp, 1)}</td>}
          <td>{s.n_samples}</td>
          <td><button className="link" onClick={() => onDelete(s.id)}>{tr('xoá')}</button></td>
        </tr>))}
        {!steps.length && <tr><td colSpan="7" className="muted">{tr('Chưa có bậc nào.')}</td></tr>}
      </tbody>
    </table>
  )
}

function StaticRun({ run, sensor, act, busy, reload, setMsg }) {
  const [s, setS] = useState(null)
  const [off, setOff] = useState(run.offset_s || 0)
  const [opt, setOpt] = useState({ source: 'press', method: 'peak', min_hold_s: 5 })
  const [sum, setSum] = useState(null)
  const rec = run.recording
  const recDone = rec && rec.t_to
  const ff = parseParams(run.params).force_file
  const loadSeries = () => api(`/calib/runs/${run.id}/series`).then(x => { setS(x); setOff(Number((x.offset_s || 0).toFixed(2))) }).catch(() => setS(null))
  const loadSum = () => api(`/calib/runs/${run.id}/static-summary`).then(setSum).catch(() => {})
  useEffect(() => { setOff(Number((run.offset_s || 0).toFixed(2))); if (recDone) { loadSeries(); loadSum() } else setS(null) }, [run.id, recDone, run.offset_s])

  const saveOff = v => act(async () => { await api(`/calib/runs/${run.id}/offset`, { method: 'PUT', body: { offset_s: Number(v) } }); await reload(); await loadSeries() })
  const auto = () => act(async () => {
    const r = await api(`/calib/runs/${run.id}/align`, { method: 'POST' })
    await reload(); await loadSeries()
    setMsg(r.method === 'peaks'
      ? tr('Đã căn thời gian theo {n} đỉnh tải: lệch {s} s', { n: r.n_peaks, s: fmt(r.offset_s, 2) })
      : tr('Đã căn thời gian: lệch {s} s (độ khớp {c})', { s: fmt(r.offset_s, 2), c: fmt(r.corr, 3) }))
  })
  const findSteps = () => act(async () => {
    const r = await api(`/calib/runs/${run.id}/static-steps`, { method: 'POST', body: { source: opt.source, method: opt.method, min_hold_s: Number(opt.min_hold_s) } })
    await reload(); await loadSum()
    setMsg(r.mode === 'peak'
      ? tr('Tìm được {n} đỉnh tải và đã gán lực cho từng đỉnh tín hiệu.', { n: r.peaks.length })
      : r.mode === 'plateau'
        ? tr('Tìm được {n} bậc giữ tải.', { n: r.n_steps })
        : tr('Không thấy đoạn giữ tải nên chia đường gia tải liên tục thành {n} khoảng lực.', { n: r.n_steps }))
  })
  const delStep = id => act(async () => { await api(`/calib/steps/${id}`, { method: 'DELETE' }); await reload() })
  const lc = sum?.loadcell, hy = sum?.hysteresis

  return <>
    <h3>1. {tr('Ghi tín hiệu')}</h3>
    <p className="muted">{tr('Bấm Bắt đầu ghi trước khi chạy máy nén, chạy hết chương trình gia tải và dỡ tải, rồi bấm Dừng ghi. Nên để cục không tải khoảng 30 giây ở đầu và cuối.')}</p>
    <RecordBox run={run} online={!!sensor?.online} onChange={reload} act={act} busy={busy} />

    <h3>2. {tr('Import file lực của máy nén')}</h3>
    {!recDone ? <p className="muted">{tr('Dừng ghi trước, rồi import file.')}</p>
      : <ForceImport run={run} act={act} busy={busy} onDone={async r => {
        await reload(); await loadSeries(); await loadSum()
        setMsg(tr('Đã import {n} dòng, lực lớn nhất {kn} kN.', { n: r.n, kn: fmt(r.max_kn, 2) }) +
          (r.auto_offset != null ? ' ' + tr('Tự căn thời gian: lệch {s} s.', { s: fmt(r.auto_offset, 2) }) : ''))
      }} />}

    {s && <>
      <h3>3. {tr('Căn thời gian')}</h3>
      <p className="muted">{tr('Đồng hồ máy nén và server lệch nhau. Đường lực phải trùng hình dạng với đường tín hiệu; nếu chưa trùng, bấm Tự căn hoặc chỉnh số giây lệch.')}</p>
      <SeriesView s={s} />
      {ff && <div className="row" style={{ marginTop: 8 }}>
        <label>{tr('Lệch (giây)')}<input type="number" step="0.1" value={off} onChange={e => setOff(e.target.value)} style={{ width: 110 }} /></label>
        {[-1, -0.1, 0.1, 1].map(d => <button key={d} className="secondary" disabled={busy} onClick={() => saveOff((Number(off) + d).toFixed(2))}>{d > 0 ? '+' : ''}{d} s</button>)}
        <button className="secondary" onClick={() => saveOff(off)} disabled={busy}>{tr('Áp dụng')}</button>
        <button onClick={auto} disabled={busy}>{tr('Tự căn')}</button>
      </div>}
    </>}

    {s && ff && <>
      <h3>4. {tr('Bậc tải và mô hình')}</h3>
      <div className="row">
        <label>{tr('Lấy lực từ')}<select value={opt.source} onChange={e => setOpt({ ...opt, source: e.target.value })}>
          <option value="press">{tr('Máy nén')}</option>
          <option value="ref" disabled={!ff.has_ref}>{tr('Load cell đối chiếu')}</option></select></label>
        <label>{tr('Cách lấy điểm')}<select value={opt.method} onChange={e => setOpt({ ...opt, method: e.target.value })}>
          <option value="peak">{tr('Tự tìm đỉnh tải')}</option>
          <option value="hold">{tr('Các bậc giữ tải')}</option></select></label>
        {opt.method === 'hold' && <label>{tr('Giữ tải tối thiểu (giây)')}<input type="number" min="1" step="1" value={opt.min_hold_s} onChange={e => setOpt({ ...opt, min_hold_s: e.target.value })} style={{ width: 90 }} /></label>}
        <button onClick={findSteps} disabled={busy}>{opt.method === 'peak' ? tr('Tìm đỉnh và gán lực') : tr('Tìm bậc tải')}</button>
      </div>
      {(lc || hy) && <div className="kv" style={{ marginTop: 8 }}>
        {lc && <div>{tr('Máy nén so với load cell')}: {tr('lệch lớn nhất')} <strong>{fmt(lc.max_diff_kn, 2)} kN</strong> ({fmt(lc.pct, 1)}%) ·
          {' '}{tr('hệ số')} {fmt(lc.gain, 4)} · {tr('bù')} {fmt(lc.offset_kn, 2)} kN · R² {fmt(lc.r2, 4)}</div>}
        {hy && <div>{tr('Độ trễ gia tải / dỡ tải')}: <strong>{fmt(hy.pct, 1)}%</strong> {tr('biên độ Δρ')}{hy.max_drho != null && ` (${fmt(hy.max_drho, 4)} Ω·m)`}</div>}
      </div>}
      {sum?.peaks?.length > 0 && <>
        <table className="small" style={{ marginTop: 10 }}>
          <thead><tr><th>{tr('Đỉnh')}</th><th>{tr('Thời điểm')}</th><th>{tr('Lực gán (kN)')}</th><th>{tr('σ (MPa)')}</th><th>Δρ (Ω·m)</th>
            <th>{tr('Máy nén (kN)')}</th><th>{tr('Load cell (kN)')}</th><th>{tr('Lệch load cell')}</th><th>{tr('Độ trễ chu kỳ')}</th><th>{tr('Lệch đỉnh (s)')}</th></tr></thead>
          <tbody>{sum.peaks.map((q, i) => <tr key={i}>
            <td>{i + 1}</td><td>{new Date(q.t * 1000).toLocaleTimeString(locale())}</td><td><strong>{fmt(q.force_kn, 2)}</strong></td>
            <td>{fmt(q.stress_mpa, 3)}</td><td>{fmt(q.drho, 4)}</td><td>{fmt(q.press_kn, 2)}</td><td>{fmt(q.ref_kn, 2)}</td>
            <td>{q.diff_kn != null ? `${fmt(q.diff_kn, 2)} kN (${fmt(q.diff_pct, 1)}%)` : '–'}</td>
            <td>{q.hyst_pct != null ? fmt(q.hyst_pct, 1) + '%' : '–'}</td><td>{fmt(q.dt_s, 1)}</td>
          </tr>)}</tbody>
        </table>
        {(sum.unmatched_force > 0 || sum.unmatched_signal > 0) && <p className="error">{tr('Có {f} đỉnh lực và {s} đỉnh tín hiệu không ghép được. Kiểm tra căn thời gian.', { f: sum.unmatched_force, s: sum.unmatched_signal })}</p>}
      </>}
    </>}
    <div className="row" style={{ alignItems: 'flex-start', marginTop: 12 }}>
      <StepsTable steps={run.steps} onDelete={delStep} />
      <div style={{ flex: '1 1 380px' }}><FitPlot steps={run.steps} model={run.models?.[0]} /></div>
    </div>
    <ModelList run={run} act={act} busy={busy} reload={reload} />
  </>
}

function ImpactRun({ run, sensor, act, busy, reload, setMsg }) {
  const p = parseParams(run.params)
  const [opt, setOpt] = useState({ mass_kg: p.mass_kg ?? 1, height_m: p.height_m ?? 0.5, k_sigma: p.k_sigma ?? 8 })
  const [data, setData] = useState(null)
  const [s, setS] = useState(null)
  const rec = run.recording
  const recDone = rec && rec.t_to
  const load = () => api(`/calib/runs/${run.id}/impacts`).then(setData).catch(() => {})
  useEffect(() => {
    load()
    if (recDone) api(`/calib/runs/${run.id}/series?max_points=6000`).then(setS).catch(() => setS(null))
  }, [run.id, recDone])
  const detect = () => act(async () => {
    const r = await api(`/calib/runs/${run.id}/impacts/detect`, { method: 'POST', body: { mass_kg: Number(opt.mass_kg), height_m: Number(opt.height_m), k_sigma: Number(opt.k_sigma) } })
    setData(r); setMsg(tr('Tách được {n} lần thả.', { n: r.items.length }))
  })
  const edit = (id, body) => act(async () => { await api(`/calib/impacts/${id}`, { method: 'PUT', body }); await load() })
  const del = id => act(async () => { await api(`/calib/impacts/${id}`, { method: 'DELETE' }); await load() })
  const e = G * Number(opt.mass_kg) * Number(opt.height_m)
  const sm = data?.summary || {}
  const yUnit = sm.unit === 'us' ? 'V' : 'Ω·m'

  return <>
    <div className="error" style={{ background: 'transparent' }}>
      {tr('Lưu ý: xung va đập chỉ kéo dài vài mili giây, mạch hiện gửi tối đa 100 mẫu/giây (10 ms một mẫu) nên đỉnh đo được thấp hơn đỉnh thật. Cần chế độ chụp nhanh trong firmware để đo chính xác.')}
    </div>
    <h3>1. {tr('Thông số quả nặng')}</h3>
    <div className="row">
      <label>{tr('Khối lượng m (kg)')}<input type="number" step="any" value={opt.mass_kg} onChange={e => setOpt({ ...opt, mass_kg: e.target.value })} style={{ width: 110 }} /></label>
      <label>{tr('Độ cao thả h (m)')}<input type="number" step="any" value={opt.height_m} onChange={e => setOpt({ ...opt, height_m: e.target.value })} style={{ width: 110 }} /></label>
      <span className="muted">E = m·g·h = <strong>{fmt(e, 2)} J</strong> · v = √(2gh) = <strong>{fmt(Math.sqrt(2 * G * Number(opt.height_m)), 2)} m/s</strong></span>
    </div>
    <h3>2. {tr('Ghi tín hiệu')}</h3>
    <p className="muted">{tr('Bấm Bắt đầu ghi, thả quả nặng nhiều lần (cách nhau vài giây để tín hiệu kịp hồi), rồi bấm Dừng ghi. Đổi độ cao giữa các lần thả thì sửa cột h trong bảng sau khi tách.')}</p>
    <RecordBox run={run} online={!!sensor?.online} onChange={reload} act={act} busy={busy} rates={[100, 50, 25]} />
    {s && <div style={{ marginTop: 8 }}><SeriesView s={s} /></div>}
    {recDone && <>
      <h3>3. {tr('Tách xung')}</h3>
      <div className="row">
        <label title={tr('Xung phải vượt k lần độ nhiễu nền')}>{tr('Ngưỡng (k·σ nhiễu)')}<input type="number" min="3" step="1" value={opt.k_sigma} onChange={e => setOpt({ ...opt, k_sigma: e.target.value })} style={{ width: 90 }} /></label>
        <button onClick={detect} disabled={busy}>{tr('Tách xung')}</button>
      </div>
    </>}
    {data?.items?.length > 0 && <>
      <table style={{ marginTop: 12 }}>
        <thead><tr><th>#</th><th>{tr('Thời điểm')}</th><th>m (kg)</th><th>h (m)</th><th>E (J)</th><th>ΔUs (mV)</th><th>Δρ (Ω·m)</th>
          <th>{tr('Lên (ms)')}</th><th>{tr('Hồi (s)')}</th><th>{tr('Còn lại (mV)')}</th><th>{tr('Lực đỉnh (kN)')}</th><th></th></tr></thead>
        <tbody>{data.items.map((r, i) => (
          <tr key={r.id}>
            <td>{i + 1}</td><td>{new Date(r.t_peak).toLocaleTimeString(locale())}</td>
            <td><input type="number" step="any" defaultValue={r.mass_kg} style={{ width: 70 }} onBlur={e => Number(e.target.value) !== r.mass_kg && edit(r.id, { mass_kg: Number(e.target.value) })} /></td>
            <td><input type="number" step="any" defaultValue={r.height_m} style={{ width: 70 }} onBlur={e => Number(e.target.value) !== r.height_m && edit(r.id, { height_m: Number(e.target.value) })} /></td>
            <td>{fmt(r.energy_j, 2)}</td><td>{fmt(r.d_us * 1000, 3)}</td><td>{fmt(r.d_rho, 4)}</td>
            <td>{fmt(r.rise_ms, 0)}</td><td>{fmt(r.recovery_s, 2)}</td><td>{fmt(r.residual != null ? r.residual * 1000 : null, 3)}</td>
            <td><input type="number" step="any" defaultValue={r.peak_force_kn ?? ''} placeholder="—" style={{ width: 80 }} onBlur={e => e.target.value !== '' && Number(e.target.value) !== r.peak_force_kn && edit(r.id, { peak_force_kn: Number(e.target.value) })} /></td>
            <td><button className="link" onClick={() => del(r.id)}>{tr('xoá')}</button></td>
          </tr>))}
        </tbody>
      </table>
      <h3>4. {tr('Kết quả')}</h3>
      <table className="small">
        <thead><tr><th>E (J)</th><th>{tr('Số lần thả')}</th><th>{tr('Đỉnh trung bình')} ({yUnit})</th><th>{tr('Độ lặp lại (CV)')}</th></tr></thead>
        <tbody>{(sm.per_energy || []).map(g => <tr key={g.energy_j}><td>{fmt(g.energy_j, 2)}</td><td>{g.n}</td><td>{fmt(g.mean, 4)}</td><td>{g.cv_pct != null ? fmt(g.cv_pct, 1) + '%' : '–'}</td></tr>)}</tbody>
      </table>
      {sm.fit_energy && <p>{tr('Đỉnh theo năng lượng')}: |Δ| = <strong>{fmt(sm.fit_energy.slope, 5)}</strong> {yUnit}/J · E + {fmt(sm.fit_energy.intercept, 4)} · R² = {fmt(sm.fit_energy.r2, 4)}</p>}
      {!sm.fit_energy && <p className="muted">{tr('Thả ở ít nhất 2 độ cao khác nhau để có đường đỉnh theo năng lượng.')}</p>}
      {sm.slope_per_kn != null && <p>{tr('Hệ số động theo lực đỉnh')}: <strong>{fmt(sm.slope_per_kn, 5)}</strong> {yUnit}/kN</p>}
    </>}
  </>
}

function StepRun({ run, sensor, act, busy, reload, setMsg }) {
  const [loadKn, setLoadKn] = useState('0')
  const [windowS, setWindowS] = useState('3')
  const addStep = () => act(async () => {
    const st = await api(`/calib/runs/${run.id}/steps`, { method: 'POST', body: { load_kn: Number(loadKn), window_s: Number(windowS) } })
    await reload()
    setMsg(tr('Đã ghi bậc {kn} kN: ρ = {rho} ± {sd} Ω·m ({n} mẫu)', { kn: st.load_kn, rho: fmt(st.rho, 4), sd: fmt(st.rho_std, 4), n: st.n_samples }))
  })
  const delStep = id => act(async () => { await api(`/calib/steps/${id}`, { method: 'DELETE' }); await reload() })
  return <>
    <p className="muted">
      {tr('Gia tải trên máy nén, chờ tín hiệu ổn định, nhập lực đang gia rồi bấm')} <strong>{tr('Ghi bậc')}</strong>.{' '}
      {tr('Hệ thống lấy trung bình ρ trong {n} giây gần nhất. Nên ghi bậc 0 kN đầu tiên và giữ ứng suất dưới 20% cường độ nén.', { n: windowS })}
    </p>
    <div className="row">
      <label>{tr('Lực đang gia (kN)')}<input type="number" step="any" value={loadKn} onChange={e => setLoadKn(e.target.value)} style={{ width: 140 }} /></label>
      <label>{tr('Lấy trung bình (giây)')}<input type="number" min="0.5" max="60" step="0.5" value={windowS} onChange={e => setWindowS(e.target.value)} style={{ width: 120 }} /></label>
      <button onClick={addStep} disabled={busy || !sensor?.online}>{tr('Ghi bậc')}</button>
      {!sensor?.online && <span className="error">{tr('Cục đang offline')}</span>}
    </div>
    <div className="row" style={{ alignItems: 'flex-start', marginTop: 12 }}>
      <StepsTable steps={run.steps} onDelete={delStep} />
      <div style={{ flex: '1 1 380px' }}><FitPlot steps={run.steps} model={run.models?.[0]} /></div>
    </div>
    <ModelList run={run} act={act} busy={busy} reload={reload} />
  </>
}

export default function Calibration({ sensorId }) {
  const [sensors, setSensors] = useState([])
  const [sid, setSid] = useState(sensorId)
  const [runs, setRuns] = useState([])
  const [run, setRun] = useState(null)
  const [kind, setKind] = useState('static')
  const [area, setArea] = useState('')
  const [note, setNote] = useState('')
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const sensor = sensors.find(s => s.id === sid)

  useEffect(() => {
    const load = () => api('/overview').then(setSensors).catch(e => setErr(e.message))
    load()
    const t = setInterval(load, 2000)
    return () => clearInterval(t)
  }, [])
  const loadRuns = () => sid && api(`/calib/runs?sensor_id=${sid}`).then(setRuns).catch(e => setErr(e.message))
  useEffect(() => { setRun(null); loadRuns() }, [sid])
  useEffect(() => { setArea(sensor?.load_area_mm2 ?? '') }, [sensor?.id])
  const openRun = id => api(`/calib/runs/${id}`).then(setRun).catch(e => setErr(e.message))
  const reload = async () => { if (run) await openRun(run.id); await loadRuns() }

  const act = async (fn, okMsg) => {
    setErr(''); setMsg(''); setBusy(true)
    try { await fn(); if (okMsg) setMsg(okMsg) } catch (e) { setErr(e.message) } finally { setBusy(false) }
  }
  const newRun = () => act(async () => {
    const r = await api('/calib/runs', { method: 'POST', body: { sensor_id: sid, note, kind, area_mm2: kind === 'impact' || !area ? null : Number(area) } })
    setNote(''); await loadRuns(); await openRun(r.id)
  }, kind === 'step' ? tr('Đã tạo lần hiệu chuẩn mới. Bắt đầu với bậc 0 kN.') : tr('Đã tạo lần hiệu chuẩn mới. Bấm Bắt đầu ghi khi sẵn sàng.'))
  const eq14 = () => act(async () => {
    const m = await api(`/sensors/${sid}/models/eq14`, { method: 'POST' })
    setMsg(tr('Đã tạo mô hình Eq.14: ρ(0) = {rho} Ω·m, K = {k}. Vào trang cục để duyệt.', { rho: fmt(m.rho0, 4), k: fmt(m.k, 5) }))
  })
  const kinds = KINDS()

  if (!isAdmin()) return <div className="card">{tr('Chỉ quản trị viên được hiệu chuẩn. Kết quả hiệu chuẩn xem ở trang từng cục.')}</div>
  const props = { run, sensor, act, busy, reload, setMsg }

  return (
    <>
      <h1>{tr('Hiệu chuẩn')}</h1>
      {err && <div className="error">{err}</div>}
      {msg && <div className="ok">{msg}</div>}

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
            {tr('ρ hiện tại')} <strong>{fmt(sensor.latest?.rho, 4)}</strong> Ω·m · {fmt(sensor.latest?.temp, 1)} °C ·
            {tr('diện tích nén')} {sensor.load_area_mm2} mm²
          </div>}
        </div>
      </div>

      {sid && <div className="card">
        <h2>{tr('Lần hiệu chuẩn mới')}</h2>
        <div className="row lib-tabs">
          {kinds.map(([k, l]) => <button key={k} className={kind === k ? '' : 'secondary'} onClick={() => setKind(k)}>{l}</button>)}
        </div>
        <p className="muted">{kinds.find(k => k[0] === kind)[2]}</p>
        <div className="row">
          {kind !== 'impact' && <label>{tr('Diện tích chịu nén (mm²)')}<input type="number" step="any" value={area} onChange={e => setArea(e.target.value)} style={{ width: 130 }} /></label>}
          <input placeholder={tr('Ghi chú (máy nén, người làm…)')} value={note} onChange={e => setNote(e.target.value)} style={{ flex: 1 }} />
          <button onClick={newRun} disabled={busy}>{tr('Bắt đầu lần mới')}</button>
          {kind === 'step' && <button className="secondary" onClick={eq14} disabled={busy} title={tr('Không có máy nén: đo ρ(0) lúc không tải, lấy K từ Eq. 14/15')}>{tr('Tạo nhanh từ Eq.14')}</button>}
        </div>

        <h2 style={{ marginTop: 18 }}>{tr('Các lần đã làm')}</h2>
        <table>
          <thead><tr><th>#</th><th>{tr('Loại')}</th><th>{tr('Ngày')}</th><th>{tr('Người làm')}</th><th>{tr('Ghi chú')}</th><th>{tr('Số bậc')}</th><th>{tr('Trạng thái')}</th><th></th></tr></thead>
          <tbody>{runs.map(r => (
            <tr key={r.id} style={run?.id === r.id ? { fontWeight: 600 } : undefined}>
              <td>{r.id}</td><td>{kindLabel(r.kind)}</td><td>{new Date(r.created_at).toLocaleString(locale())}</td><td>{r.created_by}</td>
              <td>{r.note}</td><td>{r.kind === 'impact' ? '–' : r.n_steps}</td><td>{r.status === 'fitted' ? tr('đã khớp') : tr('đang làm')}</td>
              <td><button className="secondary" onClick={() => openRun(r.id)}>{tr('Mở')}</button></td>
            </tr>))}
            {!runs.length && <tr><td colSpan="8" className="muted">{tr('Chưa có lần nào.')}</td></tr>}
          </tbody>
        </table>
      </div>}

      {run && <div className="card">
        <h2>{tr('Lần #{n}', { n: run.id })}: {kindLabel(run.kind)}
          {run.kind !== 'impact' && <span className="muted" style={{ fontWeight: 400, fontSize: 14 }}> · {tr('diện tích')} {run.area_mm2 || sensor?.load_area_mm2} mm²</span>}</h2>
        {run.kind === 'static' && <StaticRun key={run.id} {...props} />}
        {run.kind === 'impact' && <ImpactRun key={run.id} {...props} />}
        {(!run.kind || run.kind === 'step') && <StepRun key={run.id} {...props} />}
      </div>}

      {sid && <AiModel sid={sid} online={!!sensor?.online} />}
    </>
  )
}
