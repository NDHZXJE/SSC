import { t as tr, locale } from '../i18n'
import { useEffect, useMemo, useState } from 'react'
import { api, fmt } from '../api'
import Chart from '../Chart'

const ALERTS = {
  db: 'Database không trả lời, dữ liệu mới không được lưu',
  mqtt: 'Mất kết nối MQTT, không nhận được dữ liệu từ mạch',
  cpu: 'CPU đang tải cao: {v}%',
  mem: 'RAM sắp đầy: {v}%',
  disk: 'Ổ đĩa sắp đầy: {v}%',
  temp: 'CPU nóng: {v} °C',
  errors: '{v} lỗi nhận hoặc ghi dữ liệu trong 5 phút qua',
  devices: '{v} mạch đang offline',
}

const bytes = n => {
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++ }
  return `${n.toFixed(i > 2 ? 1 : 0)} ${u[i]}`
}
const duration = s => {
  const h = Math.floor(s / 3600)
  return h >= 24
    ? tr('{d} ngày {h} giờ', { d: Math.floor(h / 24), h: h % 24 })
    : tr('{h} giờ {m} phút', { h, m: Math.floor(s / 60) % 60 })
}
const clock = sec => new Date(sec * 1000).toLocaleTimeString(locale())

function Tile({ title, value, unit, pct, level, note }) {
  return (
    <div className="tile">
      <strong>{title}</strong>
      <div className="big">{value} <span className="muted">{unit}</span></div>
      {pct != null && <div className={'meter ' + (level || '')}><span style={{ width: `${Math.min(100, pct)}%` }} /></div>}
      <div className="muted">{note}</div>
    </div>
  )
}

function Service({ name, ok, state, note }) {
  return (
    <tr>
      <td><strong>{name}</strong></td>
      <td><span className={'dot ' + (ok ? 'on' : 'bad')} /> {state}</td>
      <td className="muted">{note}</td>
    </tr>
  )
}

export default function ServerStatus() {
  const [d, setD] = useState(null)
  const [err, setErr] = useState('')
  useEffect(() => {
    let stop = false
    const load = () => api('/server')
      .then(r => { if (!stop) { setD(r); setErr('') } })
      .catch(e => !stop && setErr(e.message))
    load()
    const id = setInterval(load, 5000)
    return () => { stop = true; clearInterval(id) }
  }, [])

  const h = d?.history
  const load = useMemo(() => h && [h.t, h.cpu, h.mem], [h])
  const flow = useMemo(() => h && [h.t, h.pps, h.db_ms], [h])

  const head = (
    <div className="row spread">
      <h1>{tr('Trạng thái máy chủ')}</h1>
      <span className="muted">{tr('cập nhật mỗi 5 giây')}</span>
    </div>
  )
  if (!d) return <>{head}{err ? <div className="error">{err}</div> : <div className="muted">{tr('Đang tải…')}</div>}</>

  const { host, db, mqtt, ingest, devices, alerts } = d
  const level = code => alerts.find(a => a.code === code)?.level
  const online = devices?.filter(x => x.online).length
  const wait = <div className="muted">{tr('Đang gom số liệu cho biểu đồ…')}</div>
  return (
    <>
      {head}
      <ul className="srv-alerts">
        {err && <li className="bad">{tr('Không lấy được số liệu mới: {m}. Số liệu bên dưới là lần cuối nhận được lúc {t}.', { m: err, t: clock(d.time) })}</li>}
        {alerts.map(a => <li key={a.code} className={a.level}>{tr(ALERTS[a.code], { v: a.value })}</li>)}
        {!err && !alerts.length && <li className="ok">{tr('Mọi thứ hoạt động bình thường')}</li>}
      </ul>

      <div className="grid srv-tiles">
        <Tile title="CPU" value={fmt(host.cpu, 0)} unit="%" pct={host.cpu} level={level('cpu')}
          note={tr('trung bình 1 phút · {n} nhân · tải {l}', { n: host.cores, l: host.load[0] })} />
        <Tile title="RAM" value={fmt(host.mem.pct, 0)} unit="%" pct={host.mem.pct} level={level('mem')}
          note={`${bytes(host.mem.used)} / ${bytes(host.mem.total)}`} />
        <Tile title={tr('Ổ đĩa')} value={fmt(host.disk.pct, 0)} unit="%" pct={host.disk.pct} level={level('disk')}
          note={tr('còn trống {f} / {t}', { f: bytes(host.disk.free), t: bytes(host.disk.total) })} />
        <Tile title={tr('Nhiệt độ CPU')} value={fmt(host.temp, 0)} unit="°C" pct={host.temp} level={level('temp')}
          note={host.temp == null ? tr('máy không có cảm biến') : ''} />
        <Tile title={tr('Máy đã chạy')} value={duration(host.uptime_s)} note={tr('API chạy được {t}', { t: duration(d.api.uptime_s) })} />
      </div>

      <div className="card">
        <h2>{tr('Dịch vụ')}</h2>
        <div className="srv-scroll">
          <table>
            <tbody>
              <Service name="Database" ok={db.ok} state={db.ok ? tr('đang chạy') : tr('không trả lời')}
                note={db.ok && `${db.timescale ? 'TimescaleDB' : 'PostgreSQL'} ${db.version} · ` +
                  tr('trả lời {ms} ms · dung lượng {s} · {c} kết nối', { ms: db.ms, s: bytes(db.size), c: db.connections })} />
              <Service name="MQTT" ok={mqtt.ok} state={mqtt.ok ? tr('đã kết nối') : tr('mất kết nối')}
                note={ingest.last_packet
                  ? tr('{p} gói/giây · gói gần nhất {t}', { p: fmt(ingest.pps, 1), t: new Date(ingest.last_packet * 1000).toLocaleString(locale()) })
                  : tr('chưa có gói nào')} />
              <Service name={tr('Nhận dữ liệu')} ok={!ingest.errors_5m} state={ingest.errors_5m ? tr('{v} lỗi nhận hoặc ghi dữ liệu trong 5 phút qua', { v: ingest.errors_5m }) : tr('đang chạy')}
                note={tr('{n} gói từ lúc khởi động · {e} lỗi · {q} chờ xử lý', { n: ingest.packets.toLocaleString(locale()), e: ingest.errors, q: ingest.queue })} />
            </tbody>
          </table>
        </div>
      </div>

      <div className="card">
        <h2>{tr('CPU và RAM, 1 giờ gần nhất')}</h2>
        {h.t.length < 2 ? wait : <Chart height={220} yLabel="%" data={load}
          series={[{ label: 'CPU (%)', color: '#1f6feb' }, { label: 'RAM (%)', color: '#b26a00' }]} />}
      </div>
      <div className="card">
        <h2>{tr('Gói dữ liệu và độ trễ database, 1 giờ gần nhất')}</h2>
        {h.t.length < 2 ? wait : <Chart height={220} yLabel={tr('Gói/giây')} y2Label="ms" data={flow}
          series={[{ label: tr('Gói/giây'), color: '#1a7f37' }, { label: tr('Database (ms)'), color: '#8250df', scale: 'y2' }]} />}
      </div>

      <div className="card">
        <h2>{devices ? tr('Mạch đọc: {a}/{b} online', { a: online, b: devices.length }) : tr('Thiết bị')}</h2>
        {!devices && <div className="muted">{tr('Không đọc được danh sách mạch vì database không trả lời.')}</div>}
        {devices?.length === 0 && <div className="muted">{tr('Chưa có mạch nào được ghép.')}</div>}
        {devices?.length > 0 && (
          <div className="srv-scroll">
            <table>
              <thead><tr><th>{tr('Thiết bị')}</th><th>{tr('Trạng thái')}</th><th>{tr('Cục')}</th><th>Wi-Fi</th><th>{tr('Lần cuối')}</th></tr></thead>
              <tbody>
                {devices.map(x => (
                  <tr key={x.id}>
                    <td><strong>{x.id}</strong></td>
                    <td><span className={'dot' + (x.online ? ' on' : '')} /> {x.online ? 'online' : 'offline'}</td>
                    <td>{x.sensor_code || tr('chưa gán cục')}</td>
                    <td>{x.rssi != null ? `${x.rssi} dBm` : '—'}</td>
                    <td>{x.last_seen ? new Date(x.last_seen).toLocaleString(locale()) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  )
}
