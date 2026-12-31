/**
 * 聊天气泡皮肤 → 气泡样式（纯函数，node 环境可单测）。
 *
 * 皮肤由主进程 `pocketBubbleSkin` 解出（见 main/pocket48/pocket-bubble-skin.ts）：
 * `image` 是底板图 data URL，`insets` 是九宫格内容区（UIEdgeInsets：top/left/bottom/right，CSS px），
 * `scale` 是图片倍率（@2x/@3x）。渲染用 CSS border-image 做九宫格：切片按图片像素（insets×scale），
 * border-image-width 与内容 padding 按 CSS px（insets）；装饰边角（云朵/月亮）拉伸时保持原样。
 * 没有 insets 的皮肤退化为整图拉伸（background-size: 100% 100%）。
 */
import type { PocketBubbleSkin } from '@preload/ipc-contract'
import { normalizeDanmakuColor } from '@renderer/utils/danmaku-decorations'
import { sourceUrl } from '@renderer/utils/tools'

/**
 * 皮肤 URL 归一：直接复用 sourceUrl（相对路径挂 source.48.cn、完整 URL 原样、收拢 host 后重复斜杠）。
 */
export function resolveBubbleSkinUrl(raw: string): string {
  return sourceUrl(raw)
}

export interface DanmakuBubbleSkinStyleOptions {
  /** 整体缩放 CSS border-image-width 与内边距（缺省 1），切片像素不变 */
  insetScale?: number
  /** 水平内边距相对缩放后 insets 的额外收敛倍率（缺省 1），只收左右留白、不压扁边角图案 */
  horizontalPaddingScale?: number
  /** 水平内边距下限（CSS px；缺省 0） */
  minHorizontalPadding?: number
  /** 垂直内边距下限（CSS px；缺省 0） */
  minVerticalPadding?: number
  /** 仅缩放内容内边距（含上下限），不影响九宫格边角尺寸（缺省 1） */
  paddingScale?: number
}

/**
 * 皮肤 → 气泡容器内联样式；返回 undefined 表示该皮肤不可用（继续用默认玻璃气泡）。
 * 文字色经 CSS 变量 `--dm-skin-text` / `--dm-skin-nick` 交给气泡内正文与作者名消费。
 *
 * 当皮肤携带独立 `slice`（如 Android `.9.png` 的 npTc 拉伸区间或 iOS 中心点切片）时：
 * - `border-image-slice` 直接用物理像素 `slice`，`border-image-width` 严格按 `(slice / scale) × insetScale`
 *   等比换算，确保四角装饰图案（圆角/姜饼屋/雪人等）始终保持 1:1 原比例不畸变；
 * - `padding` 独立消费 `insets`，让文字贴合气泡内容区而不被宽边角装饰挤占。
 */
export function buildDanmakuBubbleSkinStyle(
  skin: PocketBubbleSkin | undefined | null,
  options?: DanmakuBubbleSkinStyleOptions,
): Record<string, string> | undefined {
  if (!skin?.image || skin.isDefault)
    return undefined
  const base: Record<string, string> = {
    '--dm-skin-text': normalizeDanmakuColor(skin.textColor, '#ffffff'),
    '--dm-skin-nick': normalizeDanmakuColor(skin.nickColor, '#ffffff'),
  }
  const insets = skin.insets
  const explicitSlice = skin.slice
  const hasExplicitSlice = !!explicitSlice
    && (explicitSlice.top + explicitSlice.right + explicitSlice.bottom + explicitSlice.left) > 0
  const hasInsets = !!insets && (insets.top + insets.left + insets.bottom + insets.right) > 0
  if (!hasExplicitSlice && !hasInsets) {
    return {
      ...base,
      backgroundImage: `url("${skin.image}")`,
      backgroundSize: '100% 100%',
      backgroundRepeat: 'no-repeat',
      backgroundColor: 'transparent',
      boxShadow: 'none',
      borderRadius: '0',
    }
  }
  const scale = skin.scale > 0 ? skin.scale : 1
  const insetScale = options?.insetScale && options.insetScale > 0 ? options.insetScale : 1
  const horizontalPaddingScale = options?.horizontalPaddingScale && options.horizontalPaddingScale > 0
    ? options.horizontalPaddingScale
    : 1
  const minHorizontalPadding = options?.minHorizontalPadding && options.minHorizontalPadding > 0
    ? options.minHorizontalPadding
    : 0
  const minVerticalPadding = options?.minVerticalPadding && options.minVerticalPadding > 0
    ? options.minVerticalPadding
    : 0
  const paddingScale = options?.paddingScale && options.paddingScale > 0
    ? options.paddingScale
    : 1

  let sliceTop: number
  let sliceRight: number
  let sliceBottom: number
  let sliceLeft: number
  let borderTopCss: number
  let borderRightCss: number
  let borderBottomCss: number
  let borderLeftCss: number
  let padTopCss = insets?.top ?? 0
  let padRightCss = insets?.right ?? 0
  let padBottomCss = insets?.bottom ?? 0
  let padLeftCss = insets?.left ?? 0

  if (hasExplicitSlice && explicitSlice) {
    sliceTop = Math.max(0, Math.round(explicitSlice.top))
    sliceRight = Math.max(0, Math.round(explicitSlice.right))
    sliceBottom = Math.max(0, Math.round(explicitSlice.bottom))
    sliceLeft = Math.max(0, Math.round(explicitSlice.left))
    borderTopCss = sliceTop / scale
    borderRightCss = sliceRight / scale
    borderBottomCss = sliceBottom / scale
    borderLeftCss = sliceLeft / scale
  }
  else {
    sliceTop = Math.round(padTopCss * scale)
    sliceRight = Math.round(padRightCss * scale)
    sliceBottom = Math.round(padBottomCss * scale)
    sliceLeft = Math.round(padLeftCss * scale)
    borderTopCss = padTopCss
    borderRightCss = padRightCss
    borderBottomCss = padBottomCss
    borderLeftCss = padLeftCss
  }

  // CSS border-image-slice 若上下（或左右）切片之和 >= 图片对应边长，中心 fill 区会塌陷为 0 导致中间掏空；
  // 已知图片像素尺寸时按比例收敛该轴切片与逻辑边宽，保证中心区至少留 2px 可拉伸填充。
  if (skin.imageSize && skin.imageSize.width > 2 && skin.imageSize.height > 2) {
    const maxV = skin.imageSize.height - 2
    const sumV = sliceTop + sliceBottom
    if (sumV > maxV) {
      const ratio = maxV / sumV
      sliceTop = Math.floor(sliceTop * ratio)
      sliceBottom = Math.floor(sliceBottom * ratio)
      borderTopCss *= ratio
      borderBottomCss *= ratio
      if (!hasExplicitSlice) {
        padTopCss *= ratio
        padBottomCss *= ratio
      }
    }
    const maxH = skin.imageSize.width - 2
    const sumH = sliceLeft + sliceRight
    if (sumH > maxH) {
      const ratio = maxH / sumH
      sliceLeft = Math.floor(sliceLeft * ratio)
      sliceRight = Math.floor(sliceRight * ratio)
      borderLeftCss *= ratio
      borderRightCss *= ratio
      if (!hasExplicitSlice) {
        padLeftCss *= ratio
        padRightCss *= ratio
      }
    }
  }

  const formatPx = (value: number) => `${Math.round(value * 10) / 10}px`
  const edgeVal = (value: number) => value * insetScale
  const padXVal = (value: number) => {
    const basePad = edgeVal(value) * paddingScale
    if (horizontalPaddingScale === 1 && minHorizontalPadding === 0)
      return basePad
    const scaled = basePad * horizontalPaddingScale
    const minPad = minHorizontalPadding * paddingScale
    if (hasExplicitSlice)
      return Math.max(scaled, minPad)
    return Math.min(basePad, Math.max(scaled, minPad))
  }
  const padYVal = (value: number) => Math.max(edgeVal(value) * paddingScale, minVerticalPadding * paddingScale)

  const borderWidth = `${formatPx(edgeVal(borderTopCss))} ${formatPx(edgeVal(borderRightCss))} ${formatPx(edgeVal(borderBottomCss))} ${formatPx(edgeVal(borderLeftCss))}`
  const padding = `${formatPx(padYVal(padTopCss))} ${formatPx(padXVal(padRightCss))} ${formatPx(padYVal(padBottomCss))} ${formatPx(padXVal(padLeftCss))}`
  return {
    ...base,
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderWidth: '0px',
    borderImageSource: `url("${skin.image}")`,
    borderImageSlice: `${sliceTop} ${sliceRight} ${sliceBottom} ${sliceLeft} fill`,
    borderImageWidth: borderWidth,
    borderImageRepeat: 'stretch',
    // 内容区内缩到九宫格内容区，与 border-image-width 边角宽度分离
    padding,
  }
}
