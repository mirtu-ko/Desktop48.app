import { sourceUrl } from '@renderer/utils/tools'

/**
 * 房间聊天背景的取值优先级（对齐官方 App 主聊天流）：
 * 当前用户在该房间的设置（`userChatConfig.bgImg`）→ 房间级设置（`roomSetting.roomBg`）→ 空串（保留应用默认背景）。
 * 当 `userChatConfigBgImg` 显式为 `'default'` 时，视为用户重置为默认背景，直接返回空串而不回退到 `roomBgImg`。
 * `channelInfo.bgImg` 不是聊天背景，不参与。
 */
export function resolveRoomBackgroundValue(
  meta: { userChatConfigBgImg?: string, roomBgImg?: string } | null | undefined,
): string {
  const value = (meta?.userChatConfigBgImg || meta?.roomBgImg || '').trim()
  if (!value || value.toLowerCase() === 'default')
    return ''
  return value
}

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const IMAGE_PATH_RE = /^(?:https?:\/\/.+|\/(?!\/).+)$/i

export type RoomBackgroundTone = 'light' | 'dark'

export type ResolvedRoomBackground
  = | { kind: 'color', color: string, tone: RoomBackgroundTone }
    | { kind: 'image', url: string, tone: 'dark' }

interface ParsedColor {
  r: number
  g: number
  b: number
  a: number
}

/**
 * 解析服务端下发的十六进制颜色（官方 APK `loadBg` 使用 `android.graphics.Color.parseColor`）：
 * 8 位为 `#AARRGGBB`，4 位按 `#ARGB` 展开，与 CSS 的 `#RRGGBBAA` 字节序相反。
 */
function parseHexColor(hex: string): ParsedColor | null {
  if (!HEX_COLOR_RE.test(hex))
    return null
  const body = hex.slice(1)
  if (body.length === 3) {
    const [r, g, b] = body.split('').map(ch => Number.parseInt(ch + ch, 16))
    return { r, g, b, a: 255 }
  }
  if (body.length === 4) {
    const [a, r, g, b] = body.split('').map(ch => Number.parseInt(ch + ch, 16))
    return { r, g, b, a }
  }
  if (body.length === 6) {
    return {
      r: Number.parseInt(body.slice(0, 2), 16),
      g: Number.parseInt(body.slice(2, 4), 16),
      b: Number.parseInt(body.slice(4, 6), 16),
      a: 255,
    }
  }
  return {
    a: Number.parseInt(body.slice(0, 2), 16),
    r: Number.parseInt(body.slice(2, 4), 16),
    g: Number.parseInt(body.slice(4, 6), 16),
    b: Number.parseInt(body.slice(6, 8), 16),
  }
}

function formatCssColor({ r, g, b, a }: ParsedColor): string {
  const hex = `#${[r, g, b].map(ch => ch.toString(16).padStart(2, '0')).join('')}`
  if (a >= 255)
    return hex
  const alpha = Number((a / 255).toFixed(4))
  return `rgb(${r} ${g} ${b} / ${alpha})`
}

function relativeLuminance({ r, g, b }: ParsedColor): number {
  const channel = (value: number) => {
    const srgb = value / 255
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

/**
 * 解析 room/info 的背景值与内容色调（供 `.main-chat[data-bg-tone]` 切换房间作用域变量）：
 * - 实色（Android `#RGB` / `#ARGB` / `#RRGGBB` / `#AARRGGBB`）：转为合法 CSS 颜色并按 WCAG 相对亮度判定 `light` / `dark`（全透明色视为无背景）；
 * - 图片（`http(s)://...` 或以单 `/` 开头的相对路径）：归一为完整 URL，由渲染层在图片加载完成后再启用 `dark` 色调与 scrim 遮罩。
 */
export function resolveRoomBackground(raw: string | undefined): ResolvedRoomBackground | null {
  const value = (raw || '').trim()
  if (!value || value.toLowerCase() === 'default')
    return null
  if (value.startsWith('#')) {
    const parsed = parseHexColor(value)
    if (!parsed || parsed.a === 0)
      return null
    return {
      kind: 'color',
      color: formatCssColor(parsed),
      tone: relativeLuminance(parsed) < 0.35 ? 'dark' : 'light',
    }
  }
  if (!IMAGE_PATH_RE.test(value))
    return null
  const url = sourceUrl(value)
  return url ? { kind: 'image', url, tone: 'dark' } : null
}

/**
 * 头像/方形/竖图作为背景时，水平铺满会从上下居中裁切、把人物头部裁掉；
 * 这类图把焦点放在偏上位置（20%）优先保留头部；横图/风景图仍居中。
 */
export function roomBackgroundPositionForSize(width: number, height: number): string {
  if (!width || !height)
    return 'center'
  return width / height <= 1.2 ? 'center 20%' : 'center'
}
