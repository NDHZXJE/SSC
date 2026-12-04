import { t as tr, locale } from '../i18n'
import { useEffect, useMemo, useState } from 'react'
import { api, download, fmt, isAdmin } from '../api'
import Chart from '../Chart'
import Scope from '../Scope'

// Quản lý dữ liệu theo từng cục SSC: phiên ghi Us, thí nghiệm có tên, dữ liệu đã gán vào cục.

const KINDS = [['nen', 'Ép nén'], ['nhiet', 'Quét nhiệt'], ['theo-doi', 'Theo dõi dài hạn'], ['lap-dat', 'Lắp đặt'], ['khac', 'Khác']]
const kindLabel = k => tr((KINDS.find(x => x[0] === k) || [k, k])[1])
const ms = v => (v ? new Date(v).getTime() : null)
const dt = v => (v ? new Date(v).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' }) : '—')
const toInput = v => { const d = new Date(v); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16) }
const fromInput = s => new Date(s).toISOString()
function dur(a, b) {
  let s = Math.max(0, Math.round((ms(b) - ms(a)) / 1000))
  const d = Math.floor(s / 86400); s -= d * 86400
  const h = Math.floor(s / 3600); s -= h * 3600
  const m = Math.floor(s / 60)
  if (d) return tr('{d} ngày {h} giờ', { d, h })
  if (h) return tr('{h} giờ {m} phút', { h, m })
  if (m) return tr('{m} phút', { m })
  return tr('{s} giây', { s })
}
const hours = mins => (mins >= 60 ? tr('{n} giờ', { n: fmt(mins / 60, mins >= 6000 ? 0 : 1) }) : tr('{m} phút', { m: mins }))
const nRecords = c => (c.calib_runs || 0) + (c.temp_steps || 0) + (c.installs || 0) + (c.checks || 0) + (c.notes || 0)
// bản ghi tại một thời điểm: mở ±5 phút quanh nó
const around = (t, label) => ({ label, t_from: new Date(ms(t) - 300000).toISOString(), t_to: new Date(ms(t) + 300000).toISOString() })

// ---------------------------------------------------------------- xem một khoảng
function RangeView({ sensor, sel, onClose, onSaved }) {
  const [series, setSeries] = useState(null)
  const [env, setEnv] = useState(null)
  const [stats, setStats] = useState(null)
  const [jump, setJump] = useState({ t: ms(sel.t_from) + 5000, n: Date.now() })
  const blank = () => ({
    name: exp?.name || '', kind: exp?.kind || 'khac', note: exp?.note || '',
    t_from: toInput(sel.t_from), t_to: toInput(sel.t_to) })
  const exp = sel.exp
  const [form, setForm] = useState(sel.openForm && isAdmin() ? blank : null)
  const [err, setErr] = useState('')
  const q = `start=${encodeURIComponent(sel.t_from)}&end=${encodeURIComponent(sel.t_to)}`

  useEffect(() => {
    setSeries(null); setEnv(null); setStats(null); setErr('')
    api(`/sensors/${sensor.id}/series?${q}`).then(setSeries).catch(e => setErr(e.message))
    api(`/sensors/${sensor.id}/env?${q}`).then(setEnv).catch(() => {})
    api(`/sensors/${sensor.id}/stats?${q}`).then(setStats).catch(() => {})
  }, [sensor.id, sel.t_from, sel.t_to])   // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    try {
      const body = { sensor_id: sensor.id, name: form.name, kind: form.kind, note: form.note,
                     t_from: fromInput(form.t_from), t_to: fromInput(form.t_to) }
      await api(exp ? `/experiments/${exp.id}` : '/experiments', { method: exp ? 'PUT' : 'POST', body })
      setForm(null); onSaved()
    } catch (e) { setErr(e.message) }
  }
  const exportData = (resolution, f) => download(`/sensors/${sensor.id}/export?${q}&resolution=${resolution}&fmt=${f}`,
    `${sensor.code}_${(exp?.name || 'du-lieu').replace(/[^\w-]+/g, '_')}_${resolution}.${f}`)
  const st = stats, e = stats?.env

  return (
    <div className="card lib-view">
      <div className="row spread">
        <div>
          <h2 style={{ marginBottom: 4 }}>{sel.label}</h2>
          <div className="muted">{dt(sel.t_from)} → {dt(sel.t_to)} · {dur(sel.t_from, sel.t_to)}
            {exp && <> · {kindLabel(exp.kind)}{exp.created_by && <> · {tr('tạo bởi')} {exp.created_by}</>}</>}</div>
          {exp?.note && <div style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>{exp.note}</div>}
        </div>
        <div className="row">
          {isAdmin() && !form && <button onClick={() => setForm(blank())}>{exp ? tr('Sửa thí nghiệm') : tr('Lưu thành thí nghiệm')}</button>}
          <button className="secondary" onClick={onClose}>{tr('Đóng')}</button>
        </div>
      </div>
      {err && <div className="error">{err}</div>}

      {form && <div className="lib-form">
        <label>{tr('Tên thí nghiệm')}<input value={form.name} autoFocus onChange={ev => setForm({ ...form, name: ev.target.value })} placeholder={tr('vd: Ép 3 chu kỳ 0–20 kN')} /></label>
        <label>{tr('Loại')}<select value={form.kind} onChange={ev => setForm({ ...form, kind: ev.target.value })}>
          {KINDS.map(([k, l]) => <option key={k} value={k}>{tr(l)}</option>)}</select></label>
        <label>{tr('Từ')}<input type="datetime-local" value={form.t_from} onChange={ev => setForm({ ...form, t_from: ev.target.value })} /></label>
        <label>{tr('Đến')}<input type="datetime-local" value={form.t_to} onChange={ev => setForm({ ...form, t_to: ev.target.value })} /></label>
        <label className="wide">{tr('Ghi chú')}<textarea rows="2" value={form.note} onChange={ev => setForm({ ...form, note: ev.target.value })} placeholder={tr('Điều kiện thí nghiệm, máy nén, người đo…')} /></label>
        <div className="row wide">
          <button disabled={!form.name.trim()} onClick={save}>{tr('Lưu')}</button>
          <button className="secondary" onClick={() => setForm(null)}>{tr('Hủy')}</button>
        </div>
      </div>}

      <div className="lib-stats">
        <div><span className="muted">{tr('Us trung bình')}</span><strong>{fmt(st?.us_mean, 5)} V</strong></div>
        <div><span className="muted">{tr('Us min – max')}</span><strong>{fmt(st?.us_min, 4)} – {fmt(st?.us_max, 4)} V</strong></div>
        <div><span className="muted">{tr('Độ lệch chuẩn Us')}</span><strong>{st?.us_std == null ? '–' : fmt(st.us_std * 1000, 3) + ' mV'}</strong></div>
        <div><span className="muted">{tr('Up trung bình')}</span><strong>{fmt(st?.up_mean, 4)} V</strong></div>
        <div><span className="muted">{st?.source === '1s' ? tr('Số điểm (trung bình 1 s)') : tr('Số mẫu gốc')}</span><strong>{st ? Number(st.n).toLocaleString(locale()) : '–'}</strong></div>
        <div><span className="muted">{tr('Nhiệt độ')}</span><strong>{e?.n ? `${fmt(e.temp_min, 1)} – ${fmt(e.temp_max, 1)} °C` : '–'}</strong></div>
        <div><span className="muted">{tr('Độ ẩm')}</span><strong>{e?.n ? `${fmt(e.rh_min, 0)} – ${fmt(e.rh_max, 0)} %` : '–'}</strong></div>
      </div>

      {series && (series.t.length
        ? <>
            <Chart series={[{ label: tr('Us trung bình (V)'), color: '#1f6feb' }]}
              data={[series.t.map(x => x / 1000), series.us]} height={230} yLabel="Us (V)"
              onPick={t => setJump({ t: t * 1000, n: Date.now() })} />
            <div className="muted">{tr('Mỗi điểm là trung bình {n} giây. Kéo chuột trên biểu đồ để phóng to, bấm đúp để thu lại; bấm một điểm để xem dạng sóng gốc ở dao động ký bên dưới.', { n: series.bucket_s })}</div>
          </>
        : <div className="muted">{tr('Không có mẫu Us nào trong khoảng này.')}</div>)}

      {env?.t?.length > 0 && <Chart
        series={[{ label: tr('Nhiệt độ (°C)'), color: '#e76f51' }, { label: tr('Độ ẩm (%)'), color: '#2a9d8f', scale: 'y2' }]}
        data={[env.t.map(x => x / 1000), env.temp, env.rh]} height={150} yLabel="°C" y2Label="%" />}

      <h3 style={{ margin: '14px 0 6px' }}>{tr('Dạng sóng gốc 100 mẫu/giây')}</h3>
      <Scope sensorId={sensor.id} jump={jump} height={280} />

      <div className="row" style={{ marginTop: 12 }}>
        <span className="muted">{tr('Tải dữ liệu khoảng này:')}</span>
        <button className="secondary" onClick={() => exportData('raw', 'csv')}>{tr('CSV gốc 100 mẫu/s')}</button>
        <button className="secondary" onClick={() => exportData('1s', 'csv')}>{tr('CSV 1 giây')}</button>
        <button className="secondary" onClick={() => exportData('raw', 'parquet')}>{tr('Parquet gốc')}</button>
        <button className="secondary" onClick={() => exportData('env', 'csv')}>{tr('CSV nhiệt độ, độ ẩm')}</button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- các tab
function Sessions({ sensor, onView, onNew, reload }) {
  const [gap, setGap] = useState(5)
  const [rows, setRows] = useState(null)
  useEffect(() => {
    setRows(null)
    api(`/sensors/${sensor.id}/sessions?gap_min=${gap}`).then(setRows).catch(() => setRows([]))
  }, [sensor.id, gap, reload])
  return (
    <>
      <div className="row spread" style={{ marginBottom: 8 }}>
        <div className="muted">{tr('Mỗi phiên là một đoạn ghi Us liên tục; mất tín hiệu quá {n} phút thì tách phiên mới.', { n: gap })}</div>
        <div className="row" style={{ gap: 6 }}>
          <span className="muted">{tr('Tách khi nghỉ quá')}</span>
          {[5, 30, 120].map(g => <button key={g} className={g === gap ? '' : 'secondary'} onClick={() => setGap(g)}>{g < 60 ? `${g}′` : `${g / 60} h`}</button>)}
        </div>
      </div>
      <table>
        <thead><tr><th>{tr('Bắt đầu')}</th><th>{tr('Kết thúc')}</th><th>{tr('Thời lượng')}</th><th>{tr('Us TB (V)')}</th><th>{tr('Us min – max (V)')}</th><th>{tr('Thí nghiệm')}</th><th /></tr></thead>
        <tbody>
          {rows?.map(r => (
            <tr key={r.t_from}>
              <td>{dt(r.t_from)}</td><td>{dt(r.t_to)}</td><td>{dur(r.t_from, r.t_to)}</td>
              <td className="mono">{fmt(r.us_mean, 5)}</td><td className="mono">{fmt(r.us_min, 4)} – {fmt(r.us_max, 4)}</td>
              <td>{r.experiments.map(e => <span key={e.id} className="badge" style={{ marginRight: 4 }}>{e.name}</span>)}</td>
              <td className="nowrap">
                <button className="secondary" onClick={() => onView({ label: tr('Phiên ghi {d}', { d: dt(r.t_from) }), t_from: r.t_from, t_to: r.t_to })}>{tr('Xem')}</button>
                {isAdmin() && <button className="link" onClick={() => onNew(r)}>{tr('+ Thí nghiệm')}</button>}
              </td>
            </tr>
          ))}
          {rows && !rows.length && <tr><td colSpan="7" className="muted">{tr('Cục này chưa có dữ liệu Us nào được lưu.')}</td></tr>}
          {!rows && <tr><td colSpan="7" className="muted">{tr('Đang tải…')}</td></tr>}
        </tbody>
      </table>
    </>
  )
}

function Experiments({ list, onView, onAdd, onDelete }) {
  return (
    <>
      <div className="row spread" style={{ marginBottom: 8 }}>
        <div className="muted">{tr('Thí nghiệm là một khoảng thời gian có tên trên cục. Xóa thí nghiệm chỉ xóa nhãn, dữ liệu điện áp vẫn giữ nguyên.')}</div>
        {isAdmin() && <button onClick={onAdd}>{tr('+ Thêm thí nghiệm')}</button>}
      </div>
      <table>
        <thead><tr><th>{tr('Tên')}</th><th>{tr('Loại')}</th><th>{tr('Bắt đầu')}</th><th>{tr('Thời lượng')}</th><th>{tr('Ghi chú')}</th><th>{tr('Người tạo')}</th><th /></tr></thead>
        <tbody>
          {list?.map(x => (
            <tr key={x.id}>
              <td><strong>{x.name}</strong></td><td>{kindLabel(x.kind)}</td><td>{dt(x.t_from)}</td><td>{dur(x.t_from, x.t_to)}</td>
              <td className="clip" title={x.note}>{x.note}</td><td>{x.created_by || '—'}</td>
              <td className="nowrap">
                <button className="secondary" onClick={() => onView({ label: x.name, t_from: x.t_from, t_to: x.t_to, exp: x })}>{tr('Xem')}</button>
                {isAdmin() && <button className="link danger" onClick={() => onDelete(x)}>{tr('Xóa')}</button>}
              </td>
            </tr>
          ))}
          {list && !list.length && <tr><td colSpan="7" className="muted">{tr('Chưa có thí nghiệm nào. Mở một phiên ghi rồi bấm “Lưu thành thí nghiệm”, hoặc thêm theo khoảng thời gian.')}</td></tr>}
        </tbody>
      </table>
    </>
  )
}

function Records({ rec, onView }) {
  if (!rec) return <div className="muted">{tr('Đang tải…')}</div>
  const viewBtn = sel => <button className="secondary" onClick={() => onView(sel)}>{tr('Xem Us')}</button>
  const sec = (title, n, body) => (
    <details className="lib-sec" open={n > 0}>
      <summary><strong>{title}</strong> <span className="badge">{n}</span></summary>
      {n ? body : <div className="muted">{tr('Chưa có.')}</div>}
    </details>
  )
  return (
    <>
      {sec(tr('Lần ép hiệu chuẩn'), rec.calib_runs.length,
        <table>
          <thead><tr><th>#</th><th>{tr('Ghi chú')}</th><th>{tr('Số bậc')}</th><th>{tr('Tải lớn nhất (kN)')}</th><th>{tr('σ lớn nhất (MPa)')}</th><th>{tr('Thời gian')}</th><th>{tr('Trạng thái')}</th><th /></tr></thead>
          <tbody>{rec.calib_runs.map(r => (
            <tr key={r.id}>
              <td>{r.id}</td><td>{r.note || '—'}</td><td>{r.n_steps}</td><td>{fmt(r.max_load_kn, 2)}</td><td>{fmt(r.max_stress_mpa, 3)}</td>
              <td>{r.t_from ? `${dt(r.t_from)} · ${dur(r.t_from, r.t_to)}` : dt(r.created_at)}</td>
              <td>{r.status === 'fitted' ? <span className="badge good">{tr('đã khớp')}</span> : <span className="badge">{tr('đang mở')}</span>}</td>
              <td>{r.t_from && viewBtn({ label: tr('Lần ép #{id}', { id: r.id }) + (r.note ? ` · ${r.note}` : ''), t_from: r.t_from, t_to: r.t_to })}</td>
            </tr>))}
          </tbody>
        </table>)}
      {rec.calib_runs.some(r => r.steps.length) && sec(tr('Các bậc tải'), rec.calib_runs.reduce((a, r) => a + r.steps.length, 0),
        <table>
          <thead><tr><th>{tr('Lần ép')}</th><th>{tr('Tải (kN)')}</th><th>σ (MPa)</th><th>ρ (Ω·m)</th><th>Rs (Ω)</th><th>T (°C)</th><th>{tr('Số mẫu')}</th><th>{tr('Thời điểm')}</th><th /></tr></thead>
          <tbody>{rec.calib_runs.flatMap(r => r.steps.map(s => (
            <tr key={s.id}>
              <td>#{r.id}</td><td>{fmt(s.load_kn, 2)}</td><td>{fmt(s.stress_mpa, 3)}</td><td>{fmt(s.rho, 4)}</td><td>{fmt(s.rs, 1)}</td><td>{fmt(s.temp, 1)}</td>
              <td>{s.n_samples}</td><td>{dt(s.t_from)}</td>
              <td>{viewBtn({ label: tr('Bậc {kn} kN, lần ép #{id}', { kn: fmt(s.load_kn, 1), id: r.id }), t_from: s.t_from, t_to: s.t_to })}</td>
            </tr>)))}
          </tbody>
        </table>)}
      {sec(tr('Quét nhiệt không tải'), rec.temp_steps.length,
        <table>
          <thead><tr><th>T (°C)</th><th>W (%)</th><th>ρ (Ω·m)</th><th>{tr('Số mẫu')}</th><th>{tr('Thời điểm')}</th><th>{tr('Nguồn')}</th><th /></tr></thead>
          <tbody>{rec.temp_steps.map(s => (
            <tr key={s.id}>
              <td>{fmt(s.temp, 1)}</td><td>{fmt(s.moisture, 1)}</td><td>{fmt(s.rho, 4)}</td><td>{s.n_samples}</td><td>{dt(s.t_from || s.created_at)}</td><td>{s.source}</td>
              <td>{s.t_from && s.t_to && viewBtn({ label: tr('Quét nhiệt {t} °C', { t: fmt(s.temp, 1) }), t_from: s.t_from, t_to: s.t_to })}</td>
            </tr>))}
          </tbody>
        </table>)}
      {sec(tr('Mốc lắp đặt'), rec.installs.length,
        <table>
          <thead><tr><th>{tr('Thời điểm')}</th><th>ρ0 (Ω·m)</th><th>T (°C)</th><th>W (%)</th><th>{tr('ρ đối chứng')}</th><th>{tr('Nguồn')}</th><th /></tr></thead>
          <tbody>{rec.installs.map(s => (
            <tr key={s.id}>
              <td>{dt(s.time)}</td><td>{fmt(s.rho0, 4)}</td><td>{fmt(s.temp, 1)}</td><td>{fmt(s.moisture, 1)}</td><td>{fmt(s.rho_ref, 4)}</td><td>{s.source}</td>
              <td>{viewBtn(around(s.time, tr('Mốc lắp đặt {d}', { d: dt(s.time) })))}</td>
            </tr>))}
          </tbody>
        </table>)}
      {sec(tr('Kiểm chứng hiện trường'), rec.checks.length,
        <table>
          <thead><tr><th>{tr('Thời điểm')}</th><th>{tr('σ thật (MPa)')}</th><th>{tr('σ dự đoán (MPa)')}</th><th>ρ (Ω·m)</th><th>T (°C)</th><th /></tr></thead>
          <tbody>{rec.checks.map(s => (
            <tr key={s.id}>
              <td>{dt(s.time)}</td><td>{fmt(s.stress_true, 3)}</td><td>{fmt(s.stress_pred, 3)}</td><td>{fmt(s.rho, 4)}</td><td>{fmt(s.temp, 1)}</td>
              <td>{viewBtn(around(s.time, tr('Kiểm chứng {d}', { d: dt(s.time) })))}</td>
            </tr>))}
          </tbody>
        </table>)}
      {sec(tr('Ghi chú nhập liệu'), rec.notes.length,
        <table>
          <thead><tr><th>{tr('Thời điểm')}</th><th>{tr('Bảng')}</th><th>{tr('Số dòng')}</th><th>{tr('Bối cảnh thí nghiệm')}</th><th>{tr('Người nhập')}</th></tr></thead>
          <tbody>{rec.notes.map(s => (
            <tr key={s.id}><td>{dt(s.created_at)}</td><td>{s.sheet}</td><td>{s.n_rows}</td><td style={{ whiteSpace: 'pre-wrap' }}>{s.context || '—'}</td><td>{s.created_by}</td></tr>))}
          </tbody>
        </table>)}
      {sec(tr('Mô hình hiệu chuẩn'), rec.models.length,
        <table>
          <thead><tr><th>#</th><th>{tr('Loại')}</th><th>{tr('K (Ω·m/MPa)')}</th><th>R²</th><th>{tr('Sai số σ (MPa)')}</th><th>{tr('Ngày tạo')}</th><th>{tr('Trạng thái')}</th></tr></thead>
          <tbody>{rec.models.map(m => (
            <tr key={m.id}><td>{m.id}</td><td>{m.kind}</td><td>{fmt(m.k, 5)}</td><td>{fmt(m.r2, 4)}</td><td>{fmt(m.rmse_mpa, 3)}</td><td>{dt(m.created_at)}</td>
              <td>{m.active ? <span className="badge good">{tr('Đang dùng')}</span> : '—'}</td></tr>))}
          </tbody>
        </table>)}
    </>
  )
}

// ---------------------------------------------------------------- trang
export default function Library({ id }) {
  const [list, setList] = useState(null)
  const [q, setQ] = useState('')
  const [tab, setTab] = useState('sessions')
  const [exps, setExps] = useState(null)
  const [rec, setRec] = useState(null)
  const [sel, setSel] = useState(null)
  const [reload, setReload] = useState(0)
  const [err, setErr] = useState('')

  useEffect(() => { api('/library').then(setList).catch(e => setErr(e.message)) }, [reload])
  useEffect(() => {
    setSel(null); setExps(null); setRec(null)
    if (!id) return
    api(`/sensors/${id}/experiments`).then(setExps).catch(() => setExps([]))
    api(`/sensors/${id}/records`).then(setRec).catch(() => {})
  }, [id])
  const refreshExps = () => { api(`/sensors/${id}/experiments`).then(setExps).catch(() => {}); setReload(x => x + 1) }

  const shown = useMemo(() => {
    const s = q.trim().toLowerCase()
    return (list || []).filter(x => !s || `${x.code} ${x.name} ${x.location} ${x.device_id || ''}`.toLowerCase().includes(s))
  }, [list, q])
  const sensor = list?.find(x => x.id === id)

  const view = s => { setSel(s); setTimeout(() => document.querySelector('.lib-view')?.scrollIntoView({ behavior: 'smooth' }), 50) }
  const newFromSession = r => view({ label: tr('Phiên ghi {d}', { d: dt(r.t_from) }), t_from: r.t_from, t_to: r.t_to, openForm: true })
  const addManual = () => {
    const end = new Date(), start = new Date(end - 3600_000)
    view({ label: tr('Thí nghiệm mới'), t_from: start.toISOString(), t_to: end.toISOString(), openForm: true })
  }
  const delExp = async x => {
    if (!confirm(tr('Xóa thí nghiệm “{n}”? Dữ liệu điện áp trong khoảng này vẫn được giữ.', { n: x.name }))) return
    try { await api(`/experiments/${x.id}`, { method: 'DELETE' }); if (sel?.exp?.id === x.id) setSel(null); refreshExps() } catch (e) { setErr(e.message) }
  }
  const onSaved = () => { refreshExps(); setSel(null); setTab('experiments') }

  return (
    <>
      <h1>{tr('Dữ liệu các cục SSC')}</h1>
      {err && <div className="error">{err}</div>}
      <div className="lib">
        <aside className="card lib-list">
          <input placeholder={tr('Tìm mã cục, tên, vị trí…')} value={q} onChange={e => setQ(e.target.value)} />
          {!list && <div className="muted">{tr('Đang tải…')}</div>}
          {shown.map(s => (
            <a key={s.id} href={`#/library/${s.id}`} className={'lib-item' + (s.id === id ? ' active' : '')}>
              <div className="row spread" style={{ gap: 6 }}>
                <strong>{s.code}</strong>
                <span className={'dot' + (s.online ? ' on' : '')} title={s.online ? 'online' : 'offline'} />
              </div>
              {s.name && <div className="muted">{s.name}</div>}
              <div className="muted">{s.minutes ? `${hours(s.minutes)} · ${tr('đến')} ${dt(s.last)}` : tr('chưa có dữ liệu')}</div>
              <div className="muted">{tr('{e} thí nghiệm · {r} bản ghi', { e: s.counts.experiments || 0, r: nRecords(s.counts) })}</div>
            </a>
          ))}
        </aside>

        <section>
          {!id && list && <div className="card">
            <h2>{tr('Tổng hợp dữ liệu đã lưu')}</h2>
            <table>
              <thead><tr><th>{tr('Mã cục')}</th><th>{tr('Thiết bị')}</th><th>{tr('Dữ liệu từ')}</th><th>{tr('Đến')}</th><th>{tr('Có ghi')}</th><th>{tr('Thí nghiệm')}</th><th>{tr('Bản ghi gán')}</th></tr></thead>
              <tbody>{list.map(s => (
                <tr key={s.id}>
                  <td><a href={`#/library/${s.id}`}><strong>{s.code}</strong></a> <span className="muted">{s.name}</span></td>
                  <td>{s.device_id || '—'}</td><td>{dt(s.first)}</td><td>{dt(s.last)}</td><td>{s.minutes ? hours(s.minutes) : '—'}</td>
                  <td>{s.counts.experiments || 0}</td><td>{nRecords(s.counts)}</td>
                </tr>))}
              </tbody>
            </table>
            <div className="muted" style={{ marginTop: 8 }}>{tr('Chọn một cục bên trái để xem các phiên ghi điện áp, thí nghiệm và dữ liệu đã gán.')}</div>
          </div>}

          {id && !sensor && list && <div className="card">{tr('Không tìm thấy cục')}</div>}
          {sensor && <>
            <div className="card">
              <div className="row spread">
                <div>
                  <h2 style={{ marginBottom: 4 }}>{sensor.code} <span className="muted">{sensor.name}</span></h2>
                  <div className="muted">
                    {[sensor.mix, sensor.location, sensor.device_id && `${sensor.device_id} · ${sensor.online ? 'online' : 'offline'}`].filter(Boolean).join(' · ')}
                  </div>
                  <div className="muted">{sensor.minutes
                    ? tr('Us đã lưu từ {a} đến {b}, tổng {h} có ghi.', { a: dt(sensor.first), b: dt(sensor.last), h: hours(sensor.minutes) })
                    : tr('chưa có dữ liệu')}</div>
                </div>
                <a href={`#/sensor/${sensor.id}`}><button className="secondary">{tr('Trang theo dõi trực tiếp')}</button></a>
              </div>
              <div className="row lib-tabs">
                {[['sessions', tr('Phiên ghi điện áp')], ['experiments', tr('Thí nghiệm') + (exps ? ` (${exps.length})` : '')],
                  ['records', tr('Dữ liệu đã gán') + ` (${nRecords(sensor.counts)})`]].map(([k, l]) =>
                  <button key={k} className={tab === k ? '' : 'secondary'} onClick={() => setTab(k)}>{l}</button>)}
              </div>
              {tab === 'sessions' && <Sessions sensor={sensor} onView={view} onNew={newFromSession} reload={reload} />}
              {tab === 'experiments' && <Experiments list={exps} onView={view} onAdd={addManual} onDelete={delExp} />}
              {tab === 'records' && <Records rec={rec} onView={view} />}
            </div>
            {sel && <RangeView key={`${sel.t_from}|${sel.t_to}|${sel.exp?.id || ''}`} sensor={sensor} sel={sel} onClose={() => setSel(null)} onSaved={onSaved} />}
          </>}
        </section>
      </div>
    </>
  )
}
