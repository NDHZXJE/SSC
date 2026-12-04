import { t as tr, locale } from '../i18n'
import { Fragment, useEffect, useMemo, useState } from 'react'
import { api, download, fmt } from '../api'
import Chart from '../Chart'

// Quản lý dữ liệu theo cục: chọn một cục, xem lại các đợt ghi điện áp, các lần thí nghiệm ép,
// quét nhiệt, mốc lắp đặt, kiểm chứng hiện trường và ghi chú thí nghiệm đã gán cho cục đó.

const DAYS = [[7, '7 ngày'], [30, '30 ngày'], [90, '90 ngày'], [365, '1 năm']]
const dt = s => (s ? new Date(s).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' }) : '–')
const dur = m => (m < 60 ? `${m} ${tr('phút')}` : m < 1440 ? `${fmt(m / 60, 1)} ${tr('giờ')}` : `${fmt(m / 1440, 1)} ${tr('ngày')}`)

function VoltChart({ sid, start, end, code }) {
  const [d, setD] = useState(null)
  const [err, setErr] = useState('')
  useEffect(() => {
    setD(null); setErr('')
    api(`/sensors/${sid}/series?start=${new Date(start).toISOString()}&end=${new Date(end).toISOString()}`)
      .then(setD).catch(e => setErr(e.message))
  }, [sid, start, end])
  const exp = (res, f) => download(
    `/sensors/${sid}/export?start=${new Date(start).toISOString()}&end=${new Date(end).toISOString()}&resolution=${res}&fmt=${f}`,
    `${code}_${new Date(start).toISOString().slice(0, 16).replace(/[-:T]/g, '')}_${res}.${f}`)
  return (
    <div className="rec-chart">
      {err && <div className="error">{err}</div>}
      {!d && !err && <div className="muted">{tr('Đang tải…')}</div>}
      {d && (d.t.length
        ? <>
            <Chart
              series={[{ label: tr('Điện áp (V)'), color: '#1f6feb' }, { label: tr('Nhiệt độ (°C)'), color: '#2a9d8f', scale: 'y2' }]}
              data={[d.t.map(x => x / 1000), d.us, d.temp]}
              yLabel={tr('Điện áp (V)')} y2Label="°C" height={240}
            />
            <div className="muted">{tr('Mỗi điểm là trung bình {n} giây.', { n: d.bucket_s })}</div>
          </>
        : <div className="muted">{tr('Không có mẫu điện áp nào được lưu trong khoảng này.')}</div>)}
      <div className="row" style={{ marginTop: 8 }}>
        <span className="muted">{tr('Tải xuống:')}</span>
        <button className="secondary" onClick={() => exp('raw', 'csv')}>{tr('CSV gốc 100 mẫu/s')}</button>
        <button className="secondary" onClick={() => exp('1s', 'csv')}>{tr('CSV 1 giây')}</button>
        <button className="secondary" onClick={() => exp('raw', 'parquet')}>{tr('Parquet gốc')}</button>
      </div>
    </div>
  )
}

function Sessions({ s }) {
  const [days, setDays] = useState(30)
  const [data, setData] = useState(null)
  const [open, setOpen] = useState(null)
  const [err, setErr] = useState('')
  useEffect(() => {
    setData(null); setOpen(null)
    api(`/records/blocks/${s.id}/sessions?days=${days}`).then(setData).catch(e => setErr(e.message))
  }, [s.id, days])
  return (
    <>
      <div className="row spread">
        <p className="muted" style={{ margin: 0 }}>{tr('Mỗi đợt là một khoảng thiết bị gửi dữ liệu liên tục; ngắt quá {n} phút thì tính là đợt mới.', { n: 3 })}</p>
        <div className="row">
          {DAYS.map(([v, l]) => <button key={v} className={v === days ? '' : 'secondary'} onClick={() => setDays(v)}>{tr(l)}</button>)}
        </div>
      </div>
      {err && <div className="error">{err}</div>}
      {!data && !err && <div className="muted">{tr('Đang tải…')}</div>}
      {data && !data.sessions.length && <div className="muted rec-empty">{tr('Chưa có đợt ghi điện áp nào trong khoảng này.')}</div>}
      {data && data.sessions.length > 0 && (
        <div className="rec-scroll">
          <table>
            <thead><tr><th>{tr('Bắt đầu')}</th><th>{tr('Kết thúc')}</th><th>{tr('Thời lượng')}</th><th>{tr('Us trung bình (V)')}</th><th>{tr('Us thấp – cao (V)')}</th><th></th></tr></thead>
            <tbody>
              {data.sessions.map((x, i) => (
                <Fragment key={x.start}>
                  <tr className={open === i ? 'rec-open' : ''}>
                    <td>{dt(x.start)}</td><td>{dt(x.end)}</td><td>{dur(x.minutes)}</td>
                    <td>{fmt(x.us_mean, 4)}</td><td>{fmt(x.us_min, 4)} – {fmt(x.us_max, 4)}</td>
                    <td><button className="secondary" onClick={() => setOpen(open === i ? null : i)}>{open === i ? tr('Đóng') : tr('Xem')}</button></td>
                  </tr>
                  {open === i && <tr><td colSpan={6}><VoltChart sid={s.id} start={x.start} end={x.end} code={s.code} /></td></tr>}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}

function Runs({ s, runs }) {
  const [open, setOpen] = useState(null)
  if (!runs.length) return <div className="muted rec-empty">{tr('Cục này chưa có lần thí nghiệm ép nào.')} <a href={`#/calib/${s.id}`}>{tr('Hiệu chuẩn')}</a></div>
  return runs.map(r => {
    const st = r.steps
    const t0 = st.length ? new Date(st[0].t_from).getTime() - 30000 : null
    const t1 = st.length ? new Date(st[st.length - 1].t_to).getTime() + 30000 : null
    return (
      <div key={r.id} className="rec-run">
        <div className="row spread">
          <div>
            <strong>{tr('Lần ép #{n}', { n: r.id })}</strong> <span className="muted">{dt(r.created_at)}{r.created_by ? ' · ' + r.created_by : ''}</span>
            {r.note && <div className="muted">{r.note}</div>}
          </div>
          <div className="row">
            {r.model_id
              ? <span className={'badge ' + (r.active ? 'good' : '')}>K {fmt(r.k, 4)} · R² {fmt(r.r2, 3)}{r.active ? ' · ' + tr('đang dùng') : ''}</span>
              : <span className="badge">{r.status === 'fitted' ? tr('đã khớp') : tr('chưa khớp')}</span>}
            {st.length > 0 && <button className="secondary" onClick={() => setOpen(open === r.id ? null : r.id)}>{open === r.id ? tr('Đóng') : tr('Xem điện áp')}</button>}
          </div>
        </div>
        {st.length > 0
          ? <div className="rec-scroll"><table>
              <thead><tr><th>#</th><th>{tr('Tải (kN)')}</th><th>σ (MPa)</th><th>{tr('Us trung bình (V)')}</th><th>ρ (Ω·m)</th><th>T (°C)</th><th>{tr('Số mẫu')}</th><th>{tr('Thời điểm')}</th></tr></thead>
              <tbody>{st.map((x, i) => (
                <tr key={x.id}><td>{i + 1}</td><td>{fmt(x.load_kn, 2)}</td><td>{fmt(x.stress_mpa, 3)}</td><td>{fmt(x.us, 4)}</td>
                  <td>{fmt(x.rho, 4)}</td><td>{fmt(x.temp, 1)}</td><td>{x.n_samples}</td><td>{dt(x.t_from)}</td></tr>
              ))}</tbody>
            </table></div>
          : <div className="muted">{tr('Chưa có bậc tải nào.')}</div>}
        {open === r.id && t0 && <VoltChart sid={s.id} start={t0} end={t1} code={s.code} />}
      </div>
    )
  })
}

function Simple({ rows, cols, empty }) {
  if (!rows.length) return <div className="muted rec-empty">{empty}</div>
  return (
    <div className="rec-scroll"><table>
      <thead><tr>{cols.map(c => <th key={c[0]}>{c[1]}</th>)}</tr></thead>
      <tbody>{rows.map(r => <tr key={r.id}>{cols.map(c => <td key={c[0]}>{c[2] ? c[2](r[c[0]], r) : r[c[0]] ?? '–'}</td>)}</tr>)}</tbody>
    </table></div>
  )
}

function Notes({ notes }) {
  if (!notes.length) return <div className="muted rec-empty">{tr('Chưa có ghi chú thí nghiệm nào. Ghi chú được lưu khi nhập dữ liệu ở trang Nhập dữ liệu.')}</div>
  return notes.map(n => (
    <div key={n.id} className="rec-run">
      <div className="row spread">
        <span><strong>{n.sheet}</strong> <span className="muted">{dt(n.created_at)}{n.created_by ? ' · ' + n.created_by : ''}</span></span>
        <span className="muted">{tr('{n} dòng dữ liệu', { n: n.n_rows ?? 0 })}{Array.isArray(n.chat) && n.chat.length ? ' · ' + tr('{n} tin nhắn với trợ lý AI', { n: n.chat.length }) : ''}</span>
      </div>
      {n.context && <p className="rec-note">{n.context}</p>}
    </div>
  ))
}

function Block({ id }) {
  const [d, setD] = useState(null)
  const [tab, setTab] = useState('sessions')
  const [err, setErr] = useState('')
  useEffect(() => { setD(null); setErr(''); api(`/records/blocks/${id}`).then(setD).catch(e => setErr(e.message)) }, [id])
  if (err) return <div className="card error">{err}</div>
  if (!d) return <div className="card">{tr('Đang tải…')}</div>
  const s = d.sensor
  const nOther = d.temp_steps.length + d.installs.length + d.field_checks.length
  const TABS = [
    ['sessions', tr('Đợt ghi điện áp')],
    ['runs', tr('Thí nghiệm ép'), d.runs.length],
    ['other', tr('Quét nhiệt · Lắp đặt · Kiểm chứng'), nOther],
    ['notes', tr('Ghi chú thí nghiệm'), d.notes.length],
  ]
  return (
    <div className="card rec-main">
      <div className="row spread">
        <div>
          <h2 style={{ margin: 0 }}>{s.code} <span className="muted">{s.name}</span></h2>
          <div className="muted">{s.mix}{s.batch ? ' · ' + tr('mẻ') + ' ' + s.batch : ''}{s.location ? ' · ' + s.location : ''}{s.is_reference ? ' · ' + tr('cục đối chứng') : ''}</div>
        </div>
        <a href={`#/sensor/${s.id}`}><button className="secondary">{tr('Theo dõi trực tiếp')}</button></a>
      </div>
      <div className="rec-tabs">
        {TABS.map(([k, l, n]) => (
          <button key={k} className={tab === k ? '' : 'secondary'} onClick={() => setTab(k)}>
            {l}{n != null && <span className="rec-n">{n}</span>}
          </button>
        ))}
      </div>
      {tab === 'sessions' && <Sessions s={s} />}
      {tab === 'runs' && <Runs s={s} runs={d.runs} />}
      {tab === 'other' && <>
        <h3>{tr('Quét nhiệt không tải')}</h3>
        <Simple rows={d.temp_steps} empty={tr('Chưa có dữ liệu.')} cols={[
          ['t_from', tr('Thời điểm'), v => dt(v)], ['temp', 'T (°C)', v => fmt(v, 1)], ['moisture', tr('Độ ẩm (%)'), v => fmt(v, 1)],
          ['rho', 'ρ (Ω·m)', v => fmt(v, 4)], ['n_samples', tr('Số mẫu')], ['source', tr('Nguồn')]]} />
        <h3>{tr('Mốc lắp đặt')}</h3>
        <Simple rows={d.installs} empty={tr('Chưa có dữ liệu.')} cols={[
          ['time', tr('Thời điểm'), v => dt(v)], ['rho0', 'ρ0 (Ω·m)', v => fmt(v, 4)], ['temp', 'T (°C)', v => fmt(v, 1)],
          ['moisture', tr('Độ ẩm (%)'), v => fmt(v, 1)], ['rho_ref', tr('ρ cục đối chứng'), v => fmt(v, 4)], ['source', tr('Nguồn')]]} />
        <h3>{tr('Kiểm chứng hiện trường')}</h3>
        <Simple rows={d.field_checks} empty={tr('Chưa có dữ liệu.')} cols={[
          ['time', tr('Thời điểm'), v => dt(v)], ['stress_true', tr('σ thật (MPa)'), v => fmt(v, 3)], ['stress_pred', tr('σ dự đoán (MPa)'), v => fmt(v, 3)],
          ['rho', 'ρ (Ω·m)', v => fmt(v, 4)], ['temp', 'T (°C)', v => fmt(v, 1)], ['source', tr('Nguồn')]]} />
      </>}
      {tab === 'notes' && <Notes notes={d.notes} />}
    </div>
  )
}

export default function Records({ id }) {
  const [list, setList] = useState(null)
  const [q, setQ] = useState('')
  const [err, setErr] = useState('')
  useEffect(() => { api('/records/blocks').then(setList).catch(e => setErr(e.message)) }, [])
  const shown = useMemo(() => (list || []).filter(b =>
    !q || [b.code, b.name, b.location, b.mix].join(' ').toLowerCase().includes(q.toLowerCase())), [list, q])
  useEffect(() => { if (!id && list?.length) location.replace(`#/records/${list[0].id}`) }, [id, list])
  return (
    <>
      <div className="row spread"><h1>{tr('Dữ liệu cục')}</h1></div>
      {err && <div className="error">{err}</div>}
      <div className="rec-layout">
        <aside className="card rec-side">
          <input placeholder={tr('Tìm mã cục, tên, vị trí…')} value={q} onChange={e => setQ(e.target.value)} />
          {!list && <div className="muted">{tr('Đang tải…')}</div>}
          {list && !list.length && <div className="muted">{tr('Chưa có cục nào.')}</div>}
          <ul>
            {shown.map(b => {
              const n = Number(b.n_runs) + Number(b.n_temp) + Number(b.n_install) + Number(b.n_checks)
              return (
                <li key={b.id}>
                  <a href={`#/records/${b.id}`} className={b.id === id ? 'on' : ''}>
                    <strong>{b.code}</strong> <span className="muted">{b.name}</span>
                    <span className="muted rec-meta">
                      {tr('{n} thí nghiệm', { n })} · {b.last_sample ? tr('ghi lần cuối {t}', { t: dt(b.last_sample) }) : tr('chưa có điện áp')}
                    </span>
                  </a>
                </li>
              )
            })}
          </ul>
        </aside>
        <section>{id ? <Block id={id} /> : list?.length === 0 ? null : <div className="card">{tr('Đang tải…')}</div>}</section>
      </div>
    </>
  )
}
