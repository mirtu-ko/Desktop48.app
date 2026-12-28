/**
 * libpag Web SDK 懒加载与 PAG 动画加载（全屏礼物特效）。
 *
 * 打包后的渲染页是 file:// 本地页面，fetch 本地 wasm 会被拦；wasm 由构建期虚拟模块
 * `virtual:libpag-wasm`（electron.vite.config.ts 的 libpagWasmPlugin 把 node_modules/libpag/lib/libpag.wasm
 * 转成 base64）提供，这里解码后作为 `wasmBinary` 传给 PAGInit——libpag 运行时实测读 Module.wasmBinary。
 * `'libpag'` 与虚拟模块都用动态 import，独立 chunk，只在首个全屏礼物特效到来时才加载。
 */
import type { types } from 'libpag'

export type PagModule = types.PAG
export type PagViewInstance = InstanceType<types.PAG['PAGView']>

let pagInitPromise: Promise<PagModule> | null = null

function decodeBase64(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++)
    bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** 懒加载 libpag Web SDK（单例；失败后重置，允许下次重试） */
export function ensurePagModule(): Promise<PagModule> {
  if (!pagInitPromise) {
    pagInitPromise = (async () => {
      const [sdk, wasmModule] = await Promise.all([
        import('libpag'),
        import('virtual:libpag-wasm'),
      ])
      const wasmBinary = decodeBase64(wasmModule.default)
      // libpag 的 ModuleOption 类型只声明了 locateFile；Emscripten 运行时另有 wasmBinary（见文件头说明）
      const options = { wasmBinary }
      return await sdk.PAGInit(options as unknown as Parameters<typeof sdk.PAGInit>[0])
    })().catch((error) => {
      pagInitPromise = null
      throw error
    })
  }
  return pagInitPromise
}

export interface PagViewHandle {
  view: PagViewInstance
  /** 素材原始时长（毫秒；无法读取时为 0） */
  durationMs: number
  /** 释放 PAGView 与其绑定的 PAGFile（幂等，防止 WASM 堆泄漏） */
  destroy: () => void
}

/**
 * 用 .pag 二进制创建绑定到 canvas 的 PAGView。
 * PAGView 初始化时按 canvas 的「计算样式尺寸 × devicePixelRatio」重建画布（useScale 默认 true），
 * 所以 init 前先把 canvas 等比适配到父容器（`.gift-effect`）再交给 PAGView——既保证 DPR 清晰度，
 * 也避免外部 CSS 再截断尺寸造成画面变形。素材坏/初始化失败返回 null。
 */
export async function createPagView(pagBytes: Uint8Array, canvas: HTMLCanvasElement): Promise<PagViewHandle | null> {
  if (!pagBytes.byteLength)
    return null
  const pag = await ensurePagModule()
  // PAGFile.load 需要 ArrayBuffer：显式拷贝成独立 Uint8Array（不经 Buffer.slice 视图，避免缓冲池错位）
  const buffer = new Uint8Array(pagBytes).buffer
  const file = await pag.PAGFile.load(buffer)
  let view: PagViewInstance | undefined
  try {
    fitCanvasToContainer(canvas, file.width(), file.height())
    view = await pag.PAGView.init(file, canvas)
  }
  catch (error) {
    try {
      file.destroy()
    }
    catch {}
    throw error
  }
  if (!view) {
    try {
      file.destroy()
    }
    catch {}
    return null
  }
  const rawDurationUs = typeof file.duration === 'function' ? file.duration() : 0
  const durationMs = Number.isFinite(rawDurationUs) && rawDurationUs > 0 ? Math.round(rawDurationUs / 1000) : 0
  let destroyed = false
  return {
    view,
    durationMs,
    destroy: () => {
      if (destroyed)
        return
      destroyed = true
      try {
        view.destroy()
      }
      finally {
        try {
          file.destroy()
        }
        catch {}
      }
    },
  }
}

/** 在父容器内等比适配画布 CSS 尺寸（父容器无布局尺寸时退回素材原始尺寸） */
function fitCanvasToContainer(canvas: HTMLCanvasElement, width: number, height: number): void {
  const container = canvas.parentElement
  const boxWidth = container?.clientWidth ?? 0
  const boxHeight = container?.clientHeight ?? 0
  let cssWidth = width
  let cssHeight = height
  if (boxWidth > 0 && boxHeight > 0 && width > 0 && height > 0) {
    const scale = Math.min(boxWidth / width, boxHeight / height)
    cssWidth = Math.max(1, Math.floor(width * scale))
    cssHeight = Math.max(1, Math.floor(height * scale))
  }
  canvas.style.width = `${cssWidth}px`
  canvas.style.height = `${cssHeight}px`
}
