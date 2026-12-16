/**
 * B 站直播登录 Cookie 存储：优先用 Electron safeStorage 加密，失败时明文降级并明确标记。
 * 只在本进程使用，渲染层仅能读取脱敏状态（是否已配置 / 是否加密 / 更新时间），不回传 Cookie 内容。
 */
import { Buffer } from 'node:buffer'
import path from 'node:path'
import { app, safeStorage } from 'electron'
import { debug, error, log } from '../logger'
import { SafeJSONFileSync } from '../safe-json-file-sync'

export interface BilibiliCookieStatus {
  configured: boolean
  encrypted: boolean
  updatedAt: number | null
}

interface StoredCookie {
  version: 1
  /** encrypted=true 时为 safeStorage 密文的 base64；否则为归一化后的明文 Cookie */
  cookie: string
  encrypted: boolean
  updatedAt: number
}

const COOKIE_FILE_NAME = 'bilibili-cookie.json'
const MAX_COOKIE_LENGTH = 16_384

let store: SafeJSONFileSync<StoredCookie> | null = null
let cached: StoredCookie | null | undefined
let loaded = false

/** 控制字符（含 CR/LF）：Cookie 会拼进 HTTP 头，绝不能带换行等控制字符 */
function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7F)
      return true
  }
  return false
}

function getStore(): SafeJSONFileSync<StoredCookie> {
  if (!store)
    store = new SafeJSONFileSync<StoredCookie>(path.join(app.getPath('userData'), COOKIE_FILE_NAME))
  return store
}

function readStored(): StoredCookie | null {
  if (loaded)
    return cached ?? null
  loaded = true
  try {
    const data = getStore().read()
    if (data && typeof data.cookie === 'string' && data.cookie.trim())
      cached = data
    else
      cached = null
  }
  catch (err) {
    error('[bilibili-cookie] 读取 Cookie 文件失败:', err)
    cached = null
  }
  return cached ?? null
}

/**
 * 归一化用户粘贴的 Cookie：去掉 "Cookie:" 前缀、折叠换行、校验键值对并去重（后者覆盖前者）。
 * 必须含非空 SESSDATA；错误信息不回显 Cookie 内容，避免再次泄漏到日志或界面。
 */
export function normalizeBilibiliCookie(raw: string): string {
  if (typeof raw !== 'string')
    throw new TypeError('Cookie 格式不正确')
  const stripped = raw.trim().replace(/^cookie\s*:\s*/i, '').replace(/[\r\n]+/g, '; ')
  if (!stripped)
    throw new Error('请粘贴 B 站 Cookie')
  if (hasControlChar(stripped))
    throw new Error('Cookie 含有非法控制字符')
  if (stripped.length > MAX_COOKIE_LENGTH)
    throw new Error('Cookie 长度超出限制')

  const pairs = new Map<string, string>()
  for (const part of stripped.split(';')) {
    const piece = part.trim()
    if (!piece)
      continue
    const index = piece.indexOf('=')
    if (index <= 0)
      throw new Error('Cookie 格式不正确，请粘贴完整的 B 站 Cookie')
    const name = piece.slice(0, index).trim()
    const value = piece.slice(index + 1).trim()
    if (!/^[\w#$%+.^|~-]+$/.test(name))
      throw new Error('Cookie 名称格式不正确')
    if (hasControlChar(value))
      throw new Error('Cookie 含有非法控制字符')
    pairs.set(name, value)
  }

  if (!pairs.get('SESSDATA'))
    throw new Error('Cookie 缺少 SESSDATA，请保存完整的 B 站登录 Cookie')
  return [...pairs].map(([name, value]) => `${name}=${value}`).join('; ')
}

async function canEncrypt(): Promise<boolean> {
  try {
    return await safeStorage.isAsyncEncryptionAvailable()
  }
  catch (err) {
    debug('[bilibili-cookie] 系统安全存储不可用，将降级为明文保存:', err)
    return false
  }
}

async function decryptStored(record: StoredCookie): Promise<string> {
  if (!record.encrypted)
    return record.cookie
  try {
    const { result } = await safeStorage.decryptStringAsync(Buffer.from(record.cookie, 'base64'))
    return result
  }
  catch (err) {
    error('[bilibili-cookie] 解密 Cookie 失败（系统密钥环变更或文件被移动）：', err)
    return ''
  }
}

/** 读取生效 Cookie；未配置或解密失败返回空串。调用方不得记录返回值。 */
export async function getBilibiliCookie(): Promise<string> {
  const record = readStored()
  if (!record)
    return ''
  return await decryptStored(record)
}

export function getBilibiliCookieStatus(): BilibiliCookieStatus {
  const record = readStored()
  if (!record)
    return { configured: false, encrypted: false, updatedAt: null }
  return { configured: true, encrypted: record.encrypted, updatedAt: record.updatedAt }
}

export async function saveBilibiliCookie(raw: string): Promise<BilibiliCookieStatus> {
  const normalized = normalizeBilibiliCookie(raw)
  const encryptAvailable = await canEncrypt()
  let storedValue = normalized
  let encrypted = false
  if (encryptAvailable) {
    try {
      storedValue = (await safeStorage.encryptStringAsync(normalized)).toString('base64')
      encrypted = true
    }
    catch (err) {
      error('[bilibili-cookie] 加密保存失败，降级为明文保存:', err)
      storedValue = normalized
    }
  }
  const record: StoredCookie = {
    version: 1,
    cookie: storedValue,
    encrypted,
    updatedAt: Date.now(),
  }
  getStore().write(record)
  cached = record
  loaded = true
  log(`[bilibili-cookie] 已保存 B 站 Cookie（${record.encrypted ? 'safeStorage 加密' : '明文降级'}）`)
  return getBilibiliCookieStatus()
}

export async function clearBilibiliCookie(): Promise<BilibiliCookieStatus> {
  try {
    getStore().remove()
  }
  catch (err) {
    error('[bilibili-cookie] 清除 Cookie 文件失败:', err)
  }
  cached = null
  loaded = true
  log('[bilibili-cookie] 已清除 B 站 Cookie')
  return getBilibiliCookieStatus()
}
