import { useEffect, useRef } from 'react'
import uPlot from 'uplot'
import 'uplot/dist/uPlot.min.css'

// Fast time-series chart (uPlot handles 100 samples/s without trouble).
// series: [{label, color, scale?}], data: [timesSec[], ...values[]]
const css = v => getComputedStyle(document.documentElement).getPropertyValue(v).trim() || '#888'
// nhãn trục đủ số lẻ theo bước vạch (Us đổi cỡ mV nên 3 số lẻ mặc định cho nhãn trùng nhau)
const ticks = (u, splits, ai, space, incr) => {
  const d = Math.min(8, Math.max(0, -Math.floor(Math.log10(Math.abs(incr) || 1))))
  return splits.map(v => (v == null ? '' : v.toFixed(d)))
}

export default function Chart({ series, data, height = 260, yLabel, y2Label, onPick }) {
  const pick = useRef(onPick)
  pick.current = onPick
  const el = useRef(null)
  const plot = useRef(null)

  useEffect(() => {
    const width = el.current.clientWidth || 600
    const hasY2 = series.some(s => s.scale === 'y2')
    const opts = {
      width,
      height,
      scales: { x: { time: true } },
      axes: [
        { stroke: css('--muted'), grid: { stroke: css('--grid') } },
        { label: yLabel, stroke: css('--muted'), grid: { stroke: css('--grid') }, values: ticks, size: 70 },
        ...(hasY2 ? [{ scale: 'y2', side: 1, label: y2Label, stroke: css('--muted'), grid: { show: false }, values: ticks }] : []),
      ],
      series: [{}, ...series.map(s => ({ label: s.label, stroke: s.color, width: 1.5, scale: s.scale || 'y', spanGaps: false }))],
      legend: { live: true },
    }
    plot.current = new uPlot(opts, data, el.current)
    // bấm vào biểu đồ: trả thời điểm (giây) dưới con trỏ
    const over = plot.current.over
    const click = () => {
      const u = plot.current
      if (!pick.current || !u || u.cursor.left == null || u.cursor.left < 0) return
      pick.current(u.posToVal(u.cursor.left, 'x'))
    }
    over.addEventListener('click', click)
    const ro = new ResizeObserver(() => plot.current?.setSize({ width: el.current.clientWidth, height }))
    ro.observe(el.current)
    return () => { ro.disconnect(); plot.current?.destroy(); plot.current = null }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [series.map(s => s.label).join(), height])

  useEffect(() => { plot.current?.setData(data) }, [data])

  return <div ref={el} className={'chart' + (onPick ? ' pickable' : '')} />
}
