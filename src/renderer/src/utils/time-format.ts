import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc'

// utc() 构造器由插件提供：把秒数当作 UTC 偏移，format 直接读时分秒，免手写补零
dayjs.extend(utc)

/**
 * 媒体时长格式化：不足 1 小时 mm:ss，超过则 hh:mm:ss。MiniControls 进度段、直播 LIVE 时长段与专辑
 * 卡片共用这一份。非有限值按 0 处理（不能只写 `seconds || 0`——Infinity 是真值，绕过短路后仍得
 * Infinity，交给 dayjs.utc 会 format 出 'Invalid Date'）。
 */
export function formatMediaTime(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0
  return dayjs.utc(total * 1000).format(total >= 3600 ? 'HH:mm:ss' : 'mm:ss')
}
