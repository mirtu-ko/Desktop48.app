/**
 * 房间 QChat 气泡皮肤样式（纯函数，node 环境可单测）。
 *
 * 主进程按消息 bubbleId 解出左右两侧资源（见 main/pocket48/pocket-room-bubble-skin.ts）：
 * - 别人发的消息用 left 底板，自己发的消息用 right 底板；
 * - 每侧含 .9.png 底板 data URL、物理像素切片 slice、CSS px 内边距 insets、文字色；
 * - 复用直播弹幕的九宫格样式生成，保证切片四角不拉伸、中心区可延展。
 */
import type { PocketBubbleSkin, PocketRoomBubbleSide, PocketRoomBubbleSkin } from '@preload/ipc-contract'
import { buildDanmakuBubbleSkinStyle } from '@renderer/utils/danmaku-bubble-skin'

export type RoomBubbleSkinSide = 'left' | 'right'

/** 当前消息该用哪一侧：自己发的消息用 right，别人发的用 left */
export function resolveRoomBubbleSkinSide(isOwn: boolean): RoomBubbleSkinSide {
  return isOwn ? 'right' : 'left'
}

/** 取某侧的底板数据（供渲染层叠加角标/GIF 四角等装饰） */
export function getRoomBubbleSide(
  skin: PocketRoomBubbleSkin | null | undefined,
  side: RoomBubbleSkinSide,
): PocketRoomBubbleSide | undefined {
  if (!skin || skin.isDefault)
    return undefined
  return side === 'right' ? skin.right : skin.left
}

/**
 * 房间气泡皮肤 → 气泡容器内联样式；返回 undefined 表示该侧无资源/默认皮肤，继续用本地气泡。
 * 文字色经 `--room-skin-text` 交给气泡正文消费；`--room-skin-nick` 仅随皮肤保留，
 * 消息昵称渲染在气泡底板之外，不使用该值。
 */
export function buildRoomBubbleSkinStyle(
  skin: PocketRoomBubbleSkin | null | undefined,
  side: RoomBubbleSkinSide,
  options?: { fontScale?: number },
): Record<string, string> | undefined {
  const part = getRoomBubbleSide(skin, side)
  if (!part?.image)
    return undefined
  const pseudo: PocketBubbleSkin = {
    image: part.image,
    scale: part.scale,
    textColor: part.textColor,
    nickColor: part.nickColor,
    insets: part.insets,
    slice: part.slice,
    imageSize: part.imageSize,
    minSize: part.minSize,
  }
  const baseStyle = buildDanmakuBubbleSkinStyle(pseudo, {
    minHorizontalPadding: 12,
    minVerticalPadding: 7,
    // 消息字号三档（12/13/15px）：只等比缩放内边距，底板九宫格边角尺寸不变
    paddingScale: options?.fontScale && options.fontScale > 0 ? options.fontScale : 1,
  })
  if (!baseStyle)
    return undefined
  const style: Record<string, string> = { ...baseStyle }
  const text = style['--dm-skin-text']
  const nick = style['--dm-skin-nick']
  delete style['--dm-skin-text']
  delete style['--dm-skin-nick']
  if (text)
    style['--room-skin-text'] = text
  if (nick)
    style['--room-skin-nick'] = nick
  // 皮肤底板替代本地气泡底色/圆角/描边
  style.backgroundColor = 'transparent'
  style.boxShadow = 'none'
  style.borderRadius = '0'
  return style
}

/** 气泡内叠加的角标 / GIF 四角装饰（绝对定位，尺寸取图片原始尺寸） */
export interface RoomBubbleDecoration {
  key: string
  image: string
  style: Record<string, string>
}

const px = (value: number) => `${Math.round(value * 100) / 100}px`

// 角标/GIF 四角图片与 .9.png 一样按 3x 资源提供；浏览器按原始像素渲染会大 3 倍，
// 对齐 APK 在 xxhdpi（density=3）下 bitmap px → dp 的效果。
const DECO_IMAGE_SCALE = '0.3333'

/**
 * 构造角标 / GIF 四角装饰列表：
 * - corners：type 1 右上 / 2 左上 / 3 左下 / 4 右下；margin 为 dp（web 直接按 CSS px）；
 * - gifCorners：四角图片，边距取 [start, top, end, bottom] 或 0。
 * 装饰统一绝对定位在 .msg-bubble--skinned 内，按 1/3 缩放贴在锚点角上。
 */
export function buildRoomBubbleDecorations(
  skin: PocketRoomBubbleSkin | null | undefined,
  side: RoomBubbleSkinSide,
): RoomBubbleDecoration[] {
  const part = getRoomBubbleSide(skin, side)
  if (!part)
    return []
  const scale = part.scale > 0 ? part.scale : 3
  const out: RoomBubbleDecoration[] = []
  for (const corner of part.corners ?? []) {
    let origin: string
    const style: Record<string, string> = {}
    switch (corner.type) {
      case 1:
        style.top = px(corner.marginTop)
        style.right = px(corner.marginEnd)
        origin = 'right top'
        break
      case 2:
        style.top = px(corner.marginTop)
        style.left = px(corner.marginStart)
        origin = 'left top'
        break
      case 3:
        style.bottom = px(corner.marginBottom)
        style.left = px(corner.marginStart)
        origin = 'left bottom'
        break
      case 4:
        style.bottom = px(corner.marginBottom)
        style.right = px(corner.marginEnd)
        origin = 'right bottom'
        break
      default:
        continue
    }
    if (corner.width > 0 && corner.height > 0) {
      style.width = px(corner.width)
      style.height = px(corner.height)
    }
    else {
      style.transform = `scale(${DECO_IMAGE_SCALE})`
      style.transformOrigin = origin
    }
    out.push({ key: `corner-${corner.type}-${out.length}`, image: corner.image, style })
  }
  const gifPositions: Array<[keyof NonNullable<PocketRoomBubbleSide['gifCorners']>, 'left' | 'right', 'top' | 'bottom']> = [
    ['topLeft', 'left', 'top'],
    ['topRight', 'right', 'top'],
    ['bottomLeft', 'left', 'bottom'],
    ['bottomRight', 'right', 'bottom'],
  ]
  for (const [key, horizontal, vertical] of gifPositions) {
    const image = part.gifCorners?.[key]
    if (!image)
      continue
    const margins = part.gifMargins?.[key] ?? [0, 0, 0, 0]
    const style: Record<string, string> = {}
    style[vertical] = px(vertical === 'top' ? margins[1] : margins[3])
    style[horizontal] = px(horizontal === 'left' ? margins[0] : margins[2])
    const gifW = margins.length >= 6 ? (margins[4] ?? 0) : 0
    const gifH = margins.length >= 6 ? (margins[5] ?? 0) : 0
    if (gifW > 0 && gifH > 0) {
      style.width = px(gifW / scale)
      style.height = px(gifH / scale)
    }
    else {
      style.transform = `scale(${DECO_IMAGE_SCALE})`
      style.transformOrigin = `${horizontal} ${vertical}`
    }
    out.push({ key: `gif-${key}`, image, style })
  }
  return out
}
