/**
 * 口袋48 请求签名（`pa` 头）生成。
 *
 * 算法与官方 7.1.44 APK 一致（KTokenHeaderInterceptor）：
 *
 *   ts   = 当前毫秒时间戳
 *   uuid = UUID v4，去掉连字符后的 32 位 hex
 *   md5  = MD5(ts + uuid + postKey)
 *   raw  = `${ts},${uuid},${md5},${version}`
 *   pa   = Base64(raw)
 *
 * `postKey` / `version` 由服务端 `klbrsk` 响应头下发（`key|version`）；尚未拿到时用
 * 2021 年快照兜底（见 PA_SNAPSHOT_*）。签名每次请求现算，时间戳不缓存。
 */
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'

/** 兜底密钥：2021 年静态 pa 样本的 postKey；`klbrsk` 未下发时与 `PA_SNAPSHOT_VERSION` 配对 */
export const PA_SNAPSHOT_POST_KEY = 'ejrw9u345h32u@#&%^#G'

/** 快照对应的版本号 */
export const PA_SNAPSHOT_VERSION = '2021060901'

/** 按给定素材生成一个 `pa`（导出仅为单测可注入固定时间与 UUID） */
export function signPa(ts: number, uuid: string, postKey: string, version: string): string {
  const digest = createHash('md5').update(`${ts}${uuid}${postKey}`, 'utf8').digest('hex')
  return Buffer.from(`${ts},${uuid},${digest},${version}`, 'utf8').toString('base64')
}

/** 生成当前请求的 `pa`：时间戳与 UUID 都取当下值 */
export function currentPa(postKey = PA_SNAPSHOT_POST_KEY, version = PA_SNAPSHOT_VERSION): string {
  return signPa(Date.now(), randomUUID().replace(/-/g, ''), postKey, version)
}

/** 解析 `klbrsk` 响应头：`<postKey>|<version>`（多余段取最后两段，与 APK 一致） */
export function parsePostKeyHeader(raw: string | undefined): { postKey: string, version: string } | null {
  if (!raw)
    return null
  const parts = raw.split('|')
  if (parts.length < 2)
    return null
  const version = parts[parts.length - 1]?.trim()
  const postKey = parts[parts.length - 2]?.trim()
  if (!postKey || !version)
    return null
  return { postKey, version }
}
