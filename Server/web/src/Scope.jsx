import { useEffect, useRef, useState } from 'react'
import { api, isAdmin } from './api'
import { t as tr } from './i18n'

// Dao động ký trực tuyến cho điện áp Us của một cục SSC.
// Trực tiếp: node gửi gói 100 mẫu mỗi giây; trang hỏi /scope mỗi 300 ms rồi vẽ trễ đúng bằng độ trễ của gói,
// nên vệt sóng trôi đều như trên máy hiện sóng thay vì nhảy từng giây.
// Ghi: bấm ● Ghi (chọn tốc độ lấy mẫu) rồi ■ Dừng ghi; server đặt tốc độ cho mạch và đánh dấu đoạn ghi.
// Xem lại: chỉ xem trong các đoạn đã ghi, đọc mẫu gốc đã lưu trong bảng samples (/raw), kéo hoặc bấm ◀ ▶ để dời.

const TDIV = [0.05, 0.1, 0.2, 0.5, 1, 2, 5]                       // giây / ô
const TDIV_REVIEW = [...TDIV, 10, 30, 60]                         // xem lại: tới 10 phút một màn
const VDIV = [1e-5, 2e-5, 5e-5, 1e-4, 2e-4, 5e-4, 1e-3, 2e-3, 5e-3, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5]
const NX = 10, NY = 8                                             // số ô ngang, dọc
const KEEP_MS = 120_000                                           // giữ tối đa 120 s (bằng LIVE_BUFFER_S của server)
const C1 = '#f5c518', C2 = '#2ec4f1'
const REC_RATES = [100, 50, 25, 10, 5]                            // tốc độ mạch nhận (mẫu/giây)
const fmtDur = s => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(x).padStart(2, '0')}` }

export function fmtV(v, digits = 3) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '–'
  const a = Math.abs(v)
  if (a !== 0 && a < 1e-3) return (v * 1e6).toFixed(Math.max(0, digits - 2)) + ' µV'
  if (a !== 0 && a < 1) return (v * 1e3).toFixed(digits) + ' mV'
  return v.toFixed(digits + 2) + ' V'
}
const fmtDiv = v => (v < 1e-3 ? `${+(v * 1e6).toFixed(3)} µV` : v < 1 ? `${+(v * 1e3).toFixed(3)} mV` : `${v} V`)
const fmtT = s => (s < 1 ? `${+(s * 1e3).toFixed(1)} ms` : `${s} s`)
// ms -> giá trị cho <input type="datetime-local"> theo giờ máy
const toInput = ms => new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 19)

// bước 1-2-5 nhỏ nhất mà khoảng `span` vừa trong `divs` ô
function niceDiv(span, divs) {
  const need = span / divs
  return VDIV.find(v => v >= need) ?? VDIV[VDIV.length - 1]
}

function stats(arr, i0, i1) {
  let n = 0, s = 0, s2 = 0, mn = Infinity, mx = -Infinity
  for (let i = i0; i < i1; i++) {
    const v = arr[i]
    if (v === null || !Number.isFinite(v)) continue
    n++; s += v; s2 += v * v
    if (v < mn) mn = v
    if (v > mx) mx = v
  }
  if (!n) return null
  const mean = s / n
  return { n, mean, min: mn, max: mx, pp: mx - mn, rms: Math.sqrt(Math.max(0, s2 / n - mean * mean)) }
}

function lowerBound(a, x) {
  let lo = 0, hi = a.length
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m }
  return lo
}

// chiều cao mặc định: khoảng 2/3 màn hình (440–980 px); toàn màn hình thì chiếm hết
export default function Scope({ sensorId, height: fixedHeight, jump }) {
  const wrap = useRef(null)
  const [full, setFull] = useState(false)
  const [winH, setWinH] = useState(() => window.innerHeight)
  const height = full ? Math.max(300, winH - 190) : (fixedHeight ?? Math.round(Math.min(Math.max(winH * 0.66, 440), 980)))
  const [hoff, setHoff] = useState(0)                               // trực tiếp: lùi về quá khứ trong bộ đệm (ms)
  const cv = useRef(null)
  const buf = useRef({ t: [], us: [], up: [] })
  const rbuf = useRef({ t: [], us: [], up: [] })                   // dữ liệu đang xem lại
  const drag = useRef(null)
  const clock = useRef({ offset: 0, lags: [], lag: 1200, last: 0 })   // offset: giờ trình duyệt − giờ server
  const view = useRef({ c1: null, d1: null, c2: null, d2: null, frozen: null, hover: null })
  const [run, setRun] = useState(true)
  const [tdiv, setTdiv] = useState(1)
  const [vdiv, setVdiv] = useState('auto')
  const [ac, setAc] = useState(false)
  const [ch2, setCh2] = useState(false)
  const [meas, setMeas] = useState(null)
  const [mode, setMode] = useState('live')                          // live | review
  const [rStart, setRStart] = useState(null)                        // mép trái khi xem lại (ms)
  const [rInfo, setRInfo] = useState({ first: null, last: null, loading: false })
  const [noLive, setNoLive] = useState(false)
  const [recs, setRecs] = useState(null)                            // các đoạn ghi, mới nhất trước
  const [recId, setRecId] = useState(null)                          // đoạn đang xem lại
  const [recRate, setRecRate] = useState(100)
  const [recName, setRecName] = useState('')
  const [recErr, setRecErr] = useState('')
  const [notice, setNotice] = useState('')
  const [, setTickN] = useState(0)                                  // làm mới đồng hồ đang ghi
  const recsRef = useRef([])
  const opts = useRef({})
  const span = tdiv * NX * 1000
  opts.current = { run, tdiv, vdiv, ac, ch2, mode, rStart, hoff, loading: rInfo.loading }
  const active = recs?.find(r => r.active)
  const sel = recs?.find(r => r.id === recId) || null
  const admin = isAdmin()

  const loadRecs = async () => {
    const r = await api(`/sensors/${sensorId}/recordings`).catch(() => null)
    if (r) { recsRef.current = r; setRecs(r) }
    return r || recsRef.current
  }
  useEffect(() => {
    setRecs(null); setRecId(null); loadRecs()
    const h = setInterval(loadRecs, 5000)
    const k = setInterval(() => setTickN(n => n + 1), 1000)
    return () => { clearInterval(h); clearInterval(k) }
  }, [sensorId])   // eslint-disable-line react-hooks/exhaustive-deps

  const recEnd = r => (r.t_to ? Date.parse(r.t_to) : Date.now() - clock.current.offset)
  // giữ khung xem trong đoạn ghi: khung dài hơn đoạn thì đặt mép trái ở đầu đoạn
  const clamp = (start, r, sp) => {
    if (!r) return start
    const a = Date.parse(r.t_from), b = recEnd(r)
    if (b - a <= sp) return a
    return Math.min(Math.max(start, a), b - sp)
  }
  const review = (start, td = tdiv, r = sel) => {
    if (!TDIV_REVIEW.includes(td)) td = 1
    setTdiv(td); setMode('review'); setRStart(clamp(start, r, td * NX * 1000))
    if (!view.current.posLock) { view.current.c1 = null; view.current.d1 = null }
  }
  const openRec = (r, where = 'start', td = tdiv) => {
    if (!r) { setRecId(null); setMode('review'); setRStart(null); rbuf.current = { t: [], us: [], up: [] }; return }
    if (!TDIV_REVIEW.includes(td)) td = 1
    const sp = td * NX * 1000
    setRecId(r.id)
    view.current.posLock = false; view.current.c1 = null; view.current.d1 = null
    review(where === 'end' ? recEnd(r) - sp : Date.parse(r.t_from), td, r)
  }
  const goLive = () => {
    if (!TDIV.includes(tdiv)) setTdiv(5)
    setNotice(''); setMode('live'); setHoff(0); view.current.posLock = false; view.current.c1 = null; view.current.d1 = null
  }
  const latest = async () => {                                     // mở đoạn ghi mới nhất, xem phần cuối
    setNotice('')
    const r = await loadRecs()
    openRec(r[0], 'end')
  }

  const startRec = async () => {
    setRecErr('')
    try {
      await api(`/sensors/${sensorId}/recordings`, { method: 'POST', body: { rate_sps: recRate, name: recName } })
      setRecName('')
    } catch (e) { setRecErr(e.message || String(e)) }
    loadRecs()
  }
  const stopRec = async () => {
    setRecErr('')
    try { await api(`/recordings/${active.id}/stop`, { method: 'POST' }) } catch (e) { setRecErr(e.message || String(e)) }
    loadRecs()
  }
  const delRec = async r => {
    if (!window.confirm(tr('Xoá đoạn ghi "{n}"? Mẫu đã lưu vẫn còn, chỉ mất mốc đoạn ghi.', { n: r.name || new Date(r.t_from).toLocaleString() }))) return
    await api(`/recordings/${r.id}`, { method: 'DELETE' }).catch(e => setRecErr(e.message || String(e)))
    const l = await loadRecs()
    openRec(l[0], 'start')
  }

  // nhảy tới thời điểm được chọn từ biểu đồ lịch sử: chỉ trong đoạn ghi chứa thời điểm đó (hoặc đoạn gần nhất)
  useEffect(() => {
    if (!jump?.t) return
    (async () => {
      const l = await loadRecs()
      if (!l.length) { setNotice(tr('Chưa có đoạn ghi nào. Bấm ● Ghi ở chế độ Trực tiếp để ghi.')); openRec(null); return }
      const dist = r => { const a = Date.parse(r.t_from), b = recEnd(r); return jump.t < a ? a - jump.t : jump.t > b ? jump.t - b : 0 }
      const r = l.reduce((x, y) => (dist(y) < dist(x) ? y : x))
      setNotice(dist(r) ? tr('Thời điểm đã chọn không nằm trong đoạn ghi nào; đang mở đoạn ghi gần nhất.') : '')
      setRecId(r.id)
      review(jump.t - span / 2, tdiv, r)
    })()
  }, [jump?.n])   // eslint-disable-line react-hooks/exhaustive-deps

  // tải mẫu đã lưu cho khung đang xem lại
  useEffect(() => {
    if (mode !== 'review' || rStart === null) return
    let stop = false
    setRInfo(x => ({ ...x, loading: true }))
    const h = setTimeout(async () => {
      try {
        const end = new Date(rStart + span).toISOString()
        const r = await api(`/sensors/${sensorId}/raw?end=${encodeURIComponent(end)}&seconds=${span / 1000}`)
        if (stop) return
        const rr = recsRef.current.find(x => x.id === recId)
        if (rr) {                                                   // chỉ giữ mẫu trong đoạn ghi
          const a = Date.parse(rr.t_from), b = rr.t_to ? Date.parse(rr.t_to) : Infinity
          const i0 = lowerBound(r.t, a), i1 = lowerBound(r.t, b)
          r.t = r.t.slice(i0, i1); r.us = r.us.slice(i0, i1); r.up = r.up.slice(i0, i1)
        }
        rbuf.current = { t: r.t, us: r.us, up: r.up }
        setRInfo({ first: r.first, last: r.last, loading: false })
      } catch { if (!stop) setRInfo(x => ({ ...x, loading: false })) }
    }, 120)
    return () => { stop = true; clearTimeout(h) }
  }, [mode, rStart, span, sensorId, recId])

  // ---- lấy dữ liệu
  useEffect(() => {
    buf.current = { t: [], us: [], up: [] }
    clock.current = { offset: 0, lags: [], lag: 1200, last: 0 }
    let stop = false
    const tick = async () => {
      try {
        const c = clock.current
        const r = await api(`/sensors/${sensorId}/scope?since=${c.last}`)
        if (stop) return
        c.offset = Date.now() - r.now
        const b = buf.current
        if (r.t.length) {
          b.t.push(...r.t); b.us.push(...r.us); b.up.push(...r.up)
          c.last = r.t[r.t.length - 1]
        }
        setNoLive(!c.last || r.now - c.last > 5000)
        if (!c.last) return
        // độ trễ hiển thị = khoảng cách lớn nhất giữa giờ server và mẫu mới nhất trong ~2,4 s gần đây
        // (đo cả lúc chưa có gói mới, nên bao trọn chu kỳ 1 gói/giây) + 100 ms: mép phải luôn có dữ liệu.
        // Có thể âm nếu đồng hồ node chạy nhanh hơn server.
        c.lags.push(r.now - c.last)
        if (c.lags.length > 8) c.lags.shift()
        c.lag = Math.min(Math.max(...c.lags) + 100, 10000)
        const cut = lowerBound(b.t, c.last - KEEP_MS)
        if (cut) { b.t.splice(0, cut); b.us.splice(0, cut); b.up.splice(0, cut) }
      } catch {}
    }
    tick()
    const h = setInterval(tick, 300)
    return () => { stop = true; clearInterval(h) }
  }, [sensorId])

  // ---- vẽ
  useEffect(() => {
    let raf = 0, lastMeas = 0
    const draw = now => {
      raf = requestAnimationFrame(draw)
      const el = cv.current
      if (!el) return
      const o = opts.current, v = view.current, c = clock.current
      const rv = o.mode === 'review'
      const b = rv ? rbuf.current : buf.current
      const dpr = window.devicePixelRatio || 1
      const W = el.clientWidth, H = height
      if (el.width !== Math.round(W * dpr) || el.height !== Math.round(H * dpr)) {
        el.width = Math.round(W * dpr); el.height = Math.round(H * dpr)
      }
      const g = el.getContext('2d')
      g.setTransform(dpr, 0, 0, dpr, 0, 0)

      const span = o.tdiv * NX * 1000
      let tEnd = Date.now() - c.offset - c.lag
      if (rv) tEnd = (o.rStart ?? 0) + span + (v.panMs || 0)
      else {
        if (!o.run) tEnd = v.frozen ?? (v.frozen = tEnd)
        else v.frozen = null
        tEnd -= o.hoff
      }
      const t0 = tEnd - span
      const i0 = lowerBound(b.t, t0), i1 = lowerBound(b.t, tEnd)
      const s1 = stats(b.us, i0, i1)
      const s2 = o.ch2 ? stats(b.up, i0, i1) : null

      // thang dọc CH1: tự động có trễ để vệt không nhảy thang liên tục
      if (s1) {
        const base = o.ac ? 0 : s1.mean
        if (o.vdiv === 'auto') {
          const want = niceDiv(Math.max(s1.pp, 1e-6) * 1.25, NY * 0.75)
          if (!v.d1 || want > v.d1 || want < v.d1 / 2.5) v.d1 = want
        } else v.d1 = o.vdiv
        const lo = (o.ac ? s1.min - s1.mean : s1.min), hi = (o.ac ? s1.max - s1.mean : s1.max)
        // vị trí dọc do người dùng kéo/zoom (posLock) thì giữ nguyên, không tự canh giữa
        if (v.c1 === null || o.ac !== v.acPrev ||
            (!v.posLock && (lo < v.c1 - v.d1 * NY * 0.45 || hi > v.c1 + v.d1 * NY * 0.45)))
          v.c1 = v.posLock && v.c1 !== null && o.ac === v.acPrev ? v.c1 : Math.round(base / v.d1) * v.d1
        v.acPrev = o.ac
      }
      if (s2) {
        const want = niceDiv(Math.max(s2.pp, 1e-4) * 1.25, NY * 0.5)
        if (!v.d2 || want > v.d2 || want < v.d2 / 2.5) v.d2 = want
        if (v.c2 === null || s2.min < v.c2 - v.d2 * NY * 0.45 || s2.max > v.c2 + v.d2 * NY * 0.45)
          v.c2 = Math.round(s2.mean / v.d2) * v.d2
      }

      // nền + lưới
      g.fillStyle = '#0a0e13'; g.fillRect(0, 0, W, H)
      const dx = W / NX, dy = H / NY
      g.lineWidth = 1
      for (let i = 0; i <= NX; i++) {
        g.strokeStyle = i === NX / 2 ? 'rgba(200,220,240,.28)' : 'rgba(200,220,240,.12)'
        g.beginPath(); g.moveTo(Math.round(i * dx) + 0.5, 0); g.lineTo(Math.round(i * dx) + 0.5, H); g.stroke()
      }
      for (let j = 0; j <= NY; j++) {
        g.strokeStyle = j === NY / 2 ? 'rgba(200,220,240,.28)' : 'rgba(200,220,240,.12)'
        g.beginPath(); g.moveTo(0, Math.round(j * dy) + 0.5); g.lineTo(W, Math.round(j * dy) + 0.5); g.stroke()
      }
      g.strokeStyle = 'rgba(200,220,240,.3)'
      for (let i = 0; i < NX * 5; i++) {                       // vạch nhỏ trên trục giữa
        const x = Math.round(i * dx / 5) + 0.5
        g.beginPath(); g.moveTo(x, H / 2 - 3); g.lineTo(x, H / 2 + 3); g.stroke()
      }
      for (let j = 0; j < NY * 5; j++) {
        const y = Math.round(j * dy / 5) + 0.5
        g.beginPath(); g.moveTo(W / 2 - 3, y); g.lineTo(W / 2 + 3, y); g.stroke()
      }

      const trace = (arr, center, div, color, sub) => {
        if (!div) return
        const X = t => (t - t0) / span * W
        const Y = val => H / 2 - (val - sub - center) / div * dy
        g.strokeStyle = color; g.lineWidth = 1.4
        g.shadowColor = color; g.shadowBlur = 4
        g.beginPath()
        const n = i1 - i0
        if (n <= W * 1.5) {                                      // ít điểm: nối thẳng từng mẫu
          let pen = false
          for (let i = Math.max(0, i0 - 1); i < Math.min(b.t.length, i1 + 1); i++) {
            const val = arr[i]
            if (val === null || !Number.isFinite(val)) { pen = false; continue }
            const x = X(b.t[i]), y = Y(val)
            if (pen) g.lineTo(x, y); else { g.moveTo(x, y); pen = true }
          }
        } else {                                                 // nhiều điểm: min/max theo từng cột điểm ảnh
          let col = -1, mn = 0, mx = 0
          const flush = () => { if (col >= 0) { g.moveTo(col + 0.5, Y(mx)); g.lineTo(col + 0.5, Y(mn) + 0.01) } }
          for (let i = i0; i < i1; i++) {
            const val = arr[i]
            if (val === null || !Number.isFinite(val)) continue
            const x = Math.floor(X(b.t[i]))
            if (x !== col) { flush(); col = x; mn = mx = val } else { if (val < mn) mn = val; if (val > mx) mx = val }
          }
          flush()
        }
        g.stroke(); g.shadowBlur = 0
      }
      if (s2) trace(b.up, v.c2, v.d2, C2, 0)
      if (s1) trace(b.us, v.c1, v.d1, C1, o.ac ? s1.mean : 0)

      // mốc 0 V của CH1 (như ký hiệu "1▶" trên máy hiện sóng)
      if (s1 && v.d1) {
        const y0 = H / 2 - (0 - v.c1) / v.d1 * dy
        const yy = Math.min(Math.max(y0, 8), H - 8)
        g.fillStyle = C1; g.beginPath()
        g.moveTo(0, yy - 7); g.lineTo(11, yy); g.lineTo(0, yy + 7); g.fill()
        if (y0 !== yy) { g.font = '10px ui-monospace, monospace'; g.textBaseline = 'middle'; g.fillText(y0 < yy ? '▲' : '▼', 13, yy) }
      }
      // chữ trên màn hình
      g.font = '13px ui-monospace, SFMono-Regular, Consolas, monospace'
      g.textBaseline = 'top'
      if (s1 && v.d1) {
        g.fillStyle = C1
        g.fillText(`CH1 Us  ${fmtDiv(v.d1)}/div  ${o.ac ? 'AC' : 'DC'}`, 8, 6)
        g.fillStyle = 'rgba(245,197,24,.75)'
        for (let j = 1; j < NY; j++) {
          const val = v.c1 + (NY / 2 - j) * v.d1
          g.fillText(o.ac ? fmtV(val, 2) : fmtV(val, 3), 16, j * dy + 2)
        }
      }
      if (s2 && v.d2) {
        g.fillStyle = C2
        g.textAlign = 'right'
        g.fillText(`CH2 Up  ${fmtDiv(v.d2)}/div  tâm ${fmtV(v.c2, 2)}`, W - 8, 6)
        g.textAlign = 'left'
      }
      g.fillStyle = 'rgba(220,230,240,.8)'
      g.textBaseline = 'bottom'
      g.fillText(`${fmtT(o.tdiv)}/div`, 8, H - 6)
      g.textAlign = 'right'
      if (rv) {
        g.fillStyle = '#d2a8ff'
        g.fillText(`${tr('XEM LẠI')}  ${new Date(t0).toLocaleString()} → ${new Date(tEnd).toLocaleTimeString()}`, W - 8, H - 6)
      } else {
        g.fillStyle = o.run ? '#3fb950' : '#f85149'
        g.fillText((o.hoff ? `◀ −${(o.hoff / 1000).toFixed(1)} s   ` : '') + (o.run ? 'RUN' : 'STOP'), W - 8, H - 6)
      }
      g.textAlign = 'left'
      if (!s1) {
        g.fillStyle = 'rgba(220,230,240,.6)'; g.textAlign = 'center'; g.textBaseline = 'middle'
        g.font = '14px system-ui, sans-serif'
        g.fillText(rv ? (o.loading ? tr('Đang tải dữ liệu đã lưu…') : tr('Không có dữ liệu đã lưu trong khoảng này'))
          : b.t.length ? tr('Không có mẫu trong khung này')
          : tr('Chưa có tín hiệu trực tiếp: node đang offline. Bấm "Xem lại" để xem dữ liệu đã lưu.'), W / 2, H / 2)
        g.textAlign = 'left'
      }

      // con trỏ khi rê chuột
      if (v.hover !== null && s1) {
        const x = v.hover, t = t0 + x / W * span
        const k = Math.min(Math.max(lowerBound(b.t, t), i0), Math.max(i1 - 1, i0))
        if (b.t[k] !== undefined) {
          g.strokeStyle = 'rgba(255,255,255,.5)'; g.setLineDash([4, 4])
          g.beginPath(); g.moveTo(x + 0.5, 0); g.lineTo(x + 0.5, H); g.stroke(); g.setLineDash([])
          const txt = `${rv ? new Date(b.t[k]).toLocaleDateString() + ' ' : ''}${new Date(b.t[k]).toLocaleTimeString()}.${String(Math.round(b.t[k]) % 1000).padStart(3, '0')}  Us ${fmtV(b.us[k], 4)}` +
            (o.ch2 ? `  Up ${fmtV(b.up[k], 3)}` : '')
          g.font = '12px ui-monospace, SFMono-Regular, Consolas, monospace'
          const w = g.measureText(txt).width + 12
          const bx = Math.min(Math.max(x + 8, 4), W - w - 4)
          g.fillStyle = 'rgba(10,14,19,.85)'; g.fillRect(bx, 26, w, 20)
          g.fillStyle = '#fff'; g.textBaseline = 'middle'; g.fillText(txt, bx + 6, 36)
        }
      }

      if (now - lastMeas > 250) {
        lastMeas = now
        setMeas(s1 ? { ...s1, fs: s1.n / (span / 1000), up: s2?.mean, lag: c.lag } : null)
      }
    }
    raf = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(raf)
  }, [height])   // eslint-disable-line react-hooks/exhaustive-deps

  // ---- chuột: lăn = đổi thời gian/ô (quanh con trỏ); Shift+lăn hoặc lăn trên trục trái = đổi biên độ/ô;
  // kéo ngang = dời theo thời gian, kéo dọc = dời vị trí dọc; nhấp đúp = đặt lại như ban đầu.
  const AXIS_W = 90
  const pos = e => { const r = cv.current.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top, W: r.width, H: r.height } }
  const zoomV = (dir, y, H) => {
    const v = view.current
    const cur = v.d1 ?? (vdiv === 'auto' ? 1e-3 : vdiv)
    let i = VDIV.findIndex(x => x >= cur * 0.999); if (i < 0) i = VDIV.length - 1
    const ni = Math.min(Math.max(i + dir, 0), VDIV.length - 1), nd = VDIV[ni]
    if (nd === cur) return
    if (v.c1 !== null) {                                            // giữ nguyên giá trị dưới con trỏ
      const k = (H / 2 - y) / (H / NY)
      v.c1 = v.c1 + k * cur - k * nd
      v.posLock = true
    }
    v.d1 = nd; setVdiv(nd)
  }
  const zoomT = (dir, x, W) => {
    const list = mode === 'review' ? TDIV_REVIEW : TDIV
    let i = list.indexOf(tdiv); if (i < 0) i = list.indexOf(1)
    const ni = Math.min(Math.max(i + dir, 0), list.length - 1), td = list[ni]
    if (td === tdiv) return
    if (mode === 'review' && rStart !== null) {                     // giữ thời điểm dưới con trỏ
      const tc = rStart + x / W * span
      review(tc - x / W * td * NX * 1000, td)
    } else {
      setTdiv(td)
      setHoff(h => Math.max(0, Math.min(h, KEEP_MS - td * NX * 1000)))
    }
  }
  const wheelRef = useRef(null)
  wheelRef.current = e => {
    e.preventDefault()
    const p = pos(e), dir = e.deltaY > 0 ? 1 : -1                   // lăn xuống = thu nhỏ (div lớn hơn)
    if (e.shiftKey || e.ctrlKey || p.x < AXIS_W) zoomV(dir, p.y, p.H); else zoomT(dir, p.x, p.W)
  }
  useEffect(() => {
    const el = cv.current
    const h = e => wheelRef.current(e)
    el.addEventListener('wheel', h, { passive: false })
    return () => el.removeEventListener('wheel', h)
  }, [])
  useEffect(() => {                                                 // toàn màn hình
    const onFs = () => setFull(document.fullscreenElement === wrap.current)
    const onRs = () => setWinH(window.innerHeight)
    document.addEventListener('fullscreenchange', onFs); window.addEventListener('resize', onRs)
    return () => { document.removeEventListener('fullscreenchange', onFs); window.removeEventListener('resize', onRs) }
  }, [])
  const toggleFull = () => (document.fullscreenElement ? document.exitFullscreen() : wrap.current?.requestFullscreen?.())

  const onDown = e => {
    if (e.button !== 0) return
    const p = pos(e)
    drag.current = { x: p.x, y: p.y, axis: null, start: rStart, hoff, c1: view.current.c1 }
    cv.current.setPointerCapture?.(e.pointerId)
  }
  const onMove = e => {
    const p = pos(e), v = view.current
    v.hover = p.x
    const d = drag.current
    if (!d) return
    const dx = p.x - d.x, dyy = p.y - d.y
    if (!d.axis && Math.hypot(dx, dyy) > 5) d.axis = Math.abs(dx) >= Math.abs(dyy) ? 'x' : 'y'
    if (d.axis === 'y' && v.d1 && d.c1 !== null) {                  // kéo dọc: dời vết lên/xuống
      v.c1 = d.c1 + dyy / (p.H / NY) * v.d1
      v.posLock = true
    } else if (d.axis === 'x') {                                    // kéo ngang: sang phải = lùi về quá khứ
      const ms = dx / p.W * span
      if (mode === 'review') v.panMs = -ms
      else setHoff(Math.max(0, Math.min(d.hoff + ms, KEEP_MS - span)))
    }
  }
  const onUp = e => {
    const d = drag.current; drag.current = null
    cv.current.releasePointerCapture?.(e.pointerId)
    const v = view.current
    if (d?.axis === 'x' && mode === 'review') {
      const pan = v.panMs || 0
      v.panMs = 0
      review(d.start + pan)
    }
  }
  const onLeave = () => { view.current.hover = null }
  const onDbl = () => {                                             // đặt lại vị trí và thang
    const v = view.current
    v.posLock = false; v.c1 = null; v.d1 = null
    setVdiv('auto'); setHoff(0)
  }
  const step = f => review(rStart + f * span)

  return (
    <div className={'scope' + (full ? ' scope-full' : '')} ref={wrap}>
      <div className="row scope-ctl">
        <div className="seg">
          <button className={mode === 'live' ? '' : 'secondary'} onClick={goLive}>{tr('Trực tiếp')}</button>
          <button className={mode === 'review' ? '' : 'secondary'} onClick={() => (mode === 'review' ? null : latest())}>{tr('Xem lại')}</button>
        </div>
        {active
          ? <span className="rec-on">● REC {fmtDur((recEnd(active) - Date.parse(active.t_from)) / 1000)} · {active.rate_sps} {tr('mẫu/s')}</span>
          : null}
        {mode === 'live' && <button className={run ? 'secondary' : ''} onClick={() => setRun(!run)}>{run ? tr('Dừng') : tr('Chạy')}</button>}
        <label>{tr('Thời gian')}
          <select value={tdiv} onChange={e => {
            const td = Number(e.target.value)
            if (mode === 'review' && rStart !== null) review(rStart + span / 2 - td * NX * 500, td); else setTdiv(td)
          }}>
            {(mode === 'review' ? TDIV_REVIEW : TDIV).map(x => <option key={x} value={x}>{fmtT(x)}/div</option>)}
          </select>
        </label>
        <label>{tr('Biên độ')}
          <select value={vdiv} onChange={e => { setVdiv(e.target.value === 'auto' ? 'auto' : Number(e.target.value)); view.current.c1 = null }}>
            <option value="auto">{tr('Tự động')}</option>
            {VDIV.map(x => <option key={x} value={x}>{fmtDiv(x)}/div</option>)}
          </select>
        </label>
        <label className="chk"><input type="checkbox" checked={ac} onChange={e => setAc(e.target.checked)} /> {tr('Ghép AC (bỏ thành phần DC)')}</label>
        <label className="chk"><input type="checkbox" checked={ch2} onChange={e => setCh2(e.target.checked)} /> {tr('CH2: điện áp nguồn Up')}</label>
        <button className="secondary" onClick={onDbl} title={tr('Nhấp đúp lên màn hình cũng đặt lại')}>{tr('Đặt lại')}</button>
        <button className="secondary" onClick={toggleFull}>{full ? tr('Thoát toàn màn hình') : '⛶ ' + tr('Toàn màn hình')}</button>
      </div>
      {mode === 'live' && <div className="row scope-ctl">
        {active
          ? <>
            <span className="small">{tr('Đang ghi')} <b>{active.name || new Date(active.t_from).toLocaleTimeString()}</b> · {tr('từ')} {new Date(active.t_from).toLocaleString()} · {active.rate_sps} {tr('mẫu/s')}</span>
            {admin && <button className="danger" onClick={stopRec}>■ {tr('Dừng ghi')}</button>}
          </>
          : admin ? <>
            <label>{tr('Tốc độ ghi')}
              <select value={recRate} onChange={e => setRecRate(Number(e.target.value))}>
                {REC_RATES.map(x => <option key={x} value={x}>{x} {tr('mẫu/s')}</option>)}
              </select>
            </label>
            <input placeholder={tr('Tên đoạn ghi (tuỳ chọn)')} value={recName} maxLength={200}
              onChange={e => setRecName(e.target.value)} style={{ width: 220 }} />
            <button className="rec-btn" onClick={startRec}>● {tr('Ghi')}</button>
            <span className="muted small">{tr('Khi ghi, mạch chuyển sang tốc độ đã chọn; dừng ghi thì trả về tốc độ cũ.')}</span>
          </> : <span className="muted small">{tr('Chỉ quản trị viên được bắt đầu ghi.')}</span>}
        {recErr && <span className="error small">{recErr}</span>}
      </div>}
      {mode === 'review' && <div className="row scope-ctl">
        <label>{tr('Đoạn ghi')}
          <select value={recId ?? ''} onChange={e => { setNotice(''); openRec(recs?.find(r => r.id === Number(e.target.value))) }}>
            {!recs?.length && <option value="">{tr('Chưa có đoạn ghi')}</option>}
            {recs?.map(r => <option key={r.id} value={r.id}>
              {r.active ? '● ' : ''}{r.name ? `${r.name} · ` : ''}{new Date(r.t_from).toLocaleString()} · {fmtDur(r.seconds)} · {r.rate_sps} {tr('mẫu/s')}
            </option>)}
          </select>
        </label>
        {sel && <button className="secondary" onClick={() => openRec(sel, 'start')}>{tr('Đầu đoạn')}</button>}
        {sel && <button className="secondary" onClick={() => openRec(sel, 'end')}>{tr('Cuối đoạn')}</button>}
        {sel && admin && !sel.active && <button className="secondary" onClick={() => delRec(sel)}>{tr('Xoá đoạn ghi')}</button>}
        {notice && <span className="muted small">{notice}</span>}
        {recs && !recs.length && <span className="muted small">{tr('Chưa có đoạn ghi nào. Bấm ● Ghi ở chế độ Trực tiếp để ghi.')}</span>}
      </div>}
      {mode === 'review' && rStart !== null && sel && <div className="row scope-ctl">
        <label>{tr('Từ lúc')}
          <input type="datetime-local" step="1" value={toInput(rStart)}
            onChange={e => { const ms = new Date(e.target.value).getTime(); if (Number.isFinite(ms)) review(ms) }} />
        </label>
        <button className="secondary" title={tr('Lùi một màn')} onClick={() => step(-1)}>⏪</button>
        <button className="secondary" title={tr('Lùi nửa màn')} onClick={() => step(-0.5)}>◀</button>
        <button className="secondary" title={tr('Tới nửa màn')} onClick={() => step(0.5)}>▶</button>
        <button className="secondary" title={tr('Tới một màn')} onClick={() => step(1)}>⏩</button>
        <span className="muted small">
          {tr('Đoạn ghi từ {a} đến {b}. Kéo sóng sang trái/phải để dời.', {
            a: new Date(sel.t_from).toLocaleString(), b: sel.t_to ? new Date(sel.t_to).toLocaleString() : tr('nay (đang ghi)') })}
        </span>
      </div>}
      {mode === 'live' && noLive && <div className="row scope-ctl">
        <span className="muted small">{tr('Không có tín hiệu trực tiếp.')}</span>
        <button className="secondary" onClick={latest}>{tr('Xem lại đoạn ghi gần nhất')}</button>
      </div>}
      <canvas ref={cv} style={{ width: '100%', height, display: 'block', borderRadius: 6, cursor: drag.current ? 'grabbing' : 'crosshair', touchAction: 'none' }}
        onPointerMove={onMove} onPointerLeave={onLeave} onPointerDown={onDown} onPointerUp={onUp} onDoubleClick={onDbl} />
      <div className="muted small scope-hint">{tr('Lăn chuột: thời gian/ô · Shift+lăn hoặc lăn trên cột số bên trái: biên độ/ô · Kéo ngang: dời thời gian · Kéo dọc: dời vị trí · Nhấp đúp: đặt lại')}</div>
      <div className="scope-meas mono">
        <span><b style={{ color: C1 }}>{tr('Trung bình')}</b> {fmtV(meas?.mean, 4)}</span>
        <span><b>Min</b> {fmtV(meas?.min, 4)}</span>
        <span><b>Max</b> {fmtV(meas?.max, 4)}</span>
        <span><b>Vpp</b> {fmtV(meas?.pp, 3)}</span>
        <span><b>{tr('Nhiễu RMS')}</b> {fmtV(meas?.rms, 3)}</span>
        <span><b>{tr('Mẫu/s')}</b> {meas ? meas.fs.toFixed(1) : '–'}</span>
        {ch2 && <span><b style={{ color: C2 }}>Up</b> {fmtV(meas?.up, 3)}</span>}
        {mode === 'live' && <span className="muted">{tr('trễ')} {meas ? (meas.lag / 1000).toFixed(1) : '–'} s</span>}
      </div>
    </div>
  )
}
