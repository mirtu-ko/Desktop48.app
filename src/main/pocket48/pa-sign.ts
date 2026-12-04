/**
 * pocket48 请求签名（pa 头）动态生成。
 *
 * pa 是官方 App 的设备签名字段，格式为「当前毫秒时间戳 + 签名 + 版本号」。加载
 * resources/pocket48/2.wasm 现算现用；加载/生成失败时退回静态 pa，只影响签名新鲜度，不阻塞请求。
 *
 * wasm 抽自 Android APK，故请求头平台统一为 Android（见 client-profile.ts）。
 */
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { app } from 'electron'
import { debug, log } from '../logger'

interface PaWasmModule {
  default: (buffer: Buffer) => Promise<void>
  __x6c2adf8__: () => string
}

let wasm: PaWasmModule | null = null
let initPromise: Promise<void> | null = null

/** 惰性加载 wasm（进程内一次）；失败只记日志，调用方走静态 pa */
export function ensurePaWasm(): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      try {
        // resources/ 随 asarUnpack 分发；require 走 electron 的 asar 重定向，
        // dev 与打包后都按 app 根路径可达
        const dir = path.join(app.getAppPath(), 'resources', 'pocket48')
        // wasm-bindgen 胶水是 CommonJS，必须 .cjs——"type": "module" 下
        // .js 会按 ESM 解析报 `module is not defined`（踩过）
        const wasmInit = createRequire(import.meta.url)(path.join(dir, 'rust-wasm.cjs')) as PaWasmModule
        await wasmInit.default(fs.readFileSync(path.join(dir, '2.wasm')))
        wasm = wasmInit
        debug('[pa-sign] wasm 加载成功，pa 动态生成已启用')
      }
      catch (error) {
        log('[pa-sign] wasm 加载失败，pa 退回静态签名（仅签名新鲜度不同，实测回包档位不受影响）', error)
      }
    })()
  }
  return initPromise
}

/**
 * 规范化 pa 格式：口袋48 真机 APK 的 pa 为 Base64(timestamp,uuid,md5,version)（4 段逗号分隔）；
 * `2.wasm` 输出的原始字符串缺少逗号分隔符，此处按定长段位补齐逗号。
 */
export function normalizePa(raw: string): string {
  try {
    const decoded = Buffer.from(raw, 'base64').toString('utf8')
    if (decoded.includes(','))
      return raw
    const match = /^(\d{13})([0-9a-f]{32})([0-9a-f]{32})(\d+)$/i.exec(decoded)
    if (!match)
      return raw
    return Buffer.from(`${match[1]},${match[2]},${match[3]},${match[4]}`, 'utf8').toString('base64')
  }
  catch {
    return raw
  }
}

/** 生成当前请求的 pa（内嵌当下时间戳）；wasm 不可用时退回 fallback */
export function currentPa(fallback: string): string {
  if (!wasm)
    return fallback
  try {
    return normalizePa(wasm.__x6c2adf8__())
  }
  catch (error) {
    log('[pa-sign] pa 生成失败，本次退回静态签名', error)
    return fallback
  }
}
