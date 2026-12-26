/**
 * 开发模式：口袋聊天室抓包与推送模拟的 IPC 通道（设置 → 开发分组使用）。
 *
 * 真实聊天室会话建在独立播放窗的 WebContents 下，由主进程 `pocket-danmaku.ts` 统一在册；
 * 设置页在主窗口（独立渲染上下文，本地 entries 为空），故会话枚举与报文注入必须走这里。
 * 抓包状态、落盘、模拟报文校验全部留在 dev 模块，生产构建不注册任何通道。
 */
import type { PocketChatroomDevSession, PocketDanmakuCaptureDevState, PocketDanmakuDevInjectResult } from '@common/pocket-danmaku-dev'
import type { PocketRawChatMessage } from '@preload/ipc-contract'
import type { PocketDanmakuTraceEvent } from '../pocket48/pocket-danmaku'
import { appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ipcMain } from 'electron'
import { isDev } from '../electron-platform'
import { debug } from '../logger'
import {
  enqueuePocketDanmakuRawMessage,
  getPocketDanmakuSessionSummaries,
  setPocketDanmakuTraceObserver,
} from '../pocket48/pocket-danmaku'

export const DEV_POCKET_DANMAKU_SESSIONS_CHANNEL = 'dev:pocket-danmaku:sessions'
export const DEV_POCKET_DANMAKU_INJECT_CHANNEL = 'dev:pocket-danmaku:inject'
export const DEV_POCKET_DANMAKU_CAPTURE_CHANNEL = 'dev:pocket-danmaku:capture'
export const DEV_POCKET_DANMAKU_CAPTURE_SET_CHANNEL = 'dev:pocket-danmaku:capture-set'

/** 原始报文抓包：默认跟随 POCKET_DANMAKU_CAPTURE=1，运行中可由设置页「开发」分组切换 */
let pocketCaptureEnabled = process.env.POCKET_DANMAKU_CAPTURE === '1'
const POCKET_CAPTURE_FILE = join(tmpdir(), 'desktop48-pocket-raw.ndjson')
const POCKET_WATCH_TYPES = new Set(['BARRAGE_MEMBER', 'BARRAGE_SUPERMAN', 'BARRAGE_PAY', 'BARRAGE_STARTWO'])
let pocketCaptureAnnounced = false

/** 重点关注的协议分支：一旦出现就立刻在终端提示，便于回头查对应样本 */
function describeWatchedPocketMessage(message: PocketRawChatMessage): string {
  if (message.msgType === 10)
    return 'tip(10)'
  if (message.msgType !== 0 && message.msgType !== 100)
    return `msgType=${message.msgType}`
  if (typeof message.custom !== 'string' || !message.custom.trim())
    return ''
  try {
    const extension = JSON.parse(message.custom) as { messageType?: unknown, user?: { roleId?: unknown } }
    const messageType = typeof extension.messageType === 'string' ? extension.messageType.toUpperCase() : ''
    if (POCKET_WATCH_TYPES.has(messageType))
      return messageType
    const rawRoleId = extension.user?.roleId
    if (rawRoleId !== undefined && rawRoleId !== null && rawRoleId !== '' && Number(rawRoleId) !== 1)
      return `${messageType || '?'} roleId=${String(rawRoleId)}`
    return ''
  }
  catch {
    return ''
  }
}

/**
 * 抓包落在 13/7 收包轨迹上（属性解析与 uuid 去重之前），解析失败与重复帧也能留证；
 * 原文同时保留 bodyText（可直接 grep 扩展字段）与 bodyBase64（可离线逐字节还原）。
 * 抓包落盘失败不能影响弹幕链路；原始报文含昵称/头像/用户 ID，定位完及时清理。
 */
function capturePocketMessageTrace({ chatroomId, liveId, trace }: PocketDanmakuTraceEvent): void {
  if (!pocketCaptureEnabled)
    return
  if (!pocketCaptureAnnounced) {
    pocketCaptureAnnounced = true
    debug(`[pocket-danmaku] 原始报文抓包已开启: ${POCKET_CAPTURE_FILE}`)
  }
  if (trace.status === 'decode-error') {
    debug(`[pocket-danmaku] 抓到无法解析的 13/7 帧: chatroom=${chatroomId} serial=${trace.serial} body=${trace.body.length}B error=${trace.error}`)
  }
  else if (trace.message) {
    const watched = describeWatchedPocketMessage(trace.message)
    if (watched)
      debug(`[pocket-danmaku] 抓到特殊报文 ${watched}: chatroom=${chatroomId} uuid=${trace.message.uuid || '∅'} status=${trace.status}`)
    if (trace.status === 'duplicate')
      debug(`[pocket-danmaku] 抓到重复 uuid 报文: chatroom=${chatroomId} uuid=${trace.message.uuid}`)
  }
  try {
    appendFileSync(POCKET_CAPTURE_FILE, `${JSON.stringify({
      at: Date.now(),
      chatroomId,
      liveId,
      status: trace.status,
      error: trace.error,
      frame: {
        serviceId: trace.serviceId,
        commandId: trace.commandId,
        serial: trace.serial,
        resultCode: trace.resultCode,
        bodyLen: trace.body.length,
        bodyText: trace.body.toString('utf8'),
        bodyBase64: trace.body.toString('base64'),
      },
      message: trace.message,
    })}\n`)
  }
  catch (err) {
    debug('[pocket-danmaku] 原始报文落盘失败:', err)
  }
}

/** 开发调试：读取聊天报文抓包状态；生产构建不注册该 IPC */
export function getPocketDanmakuCaptureDevState(): PocketDanmakuCaptureDevState {
  return { enabled: pocketCaptureEnabled, file: POCKET_CAPTURE_FILE }
}

/** 开发调试：运行时开关聊天报文抓包（可关掉 POCKET_DANMAKU_CAPTURE=1 开启的默认状态） */
export function setPocketDanmakuCaptureEnabled(enabled: boolean): PocketDanmakuCaptureDevState {
  if (pocketCaptureEnabled !== enabled) {
    pocketCaptureEnabled = enabled
    // 主动切换时已打印提示，避免首条报文再重复一次
    pocketCaptureAnnounced = enabled
    debug(enabled
      ? `[pocket-danmaku] 原始报文抓包已开启: ${POCKET_CAPTURE_FILE}`
      : '[pocket-danmaku] 原始报文抓包已关闭')
  }
  return getPocketDanmakuCaptureDevState()
}

/**
 * 开发调试：当前在册聊天室会话快照（供设置 → 开发「模拟口袋聊天室推送」使用）。
 * 会话表归主进程持有，设置页经 dev-only IPC 调用这里，才能看到独立播放窗里的会话。
 */
export function listPocketDanmakuDevSessions(): PocketChatroomDevSession[] {
  return getPocketDanmakuSessionSummaries()
}

/**
 * 开发调试：向指定（缺省首个在册）聊天室注入伪造原始报文。
 * 只入该会话的待发队列，由 150 ms 攒批链路推给订阅窗口（与真实推送同一归一 + fan-out），
 * 不向服务端发送。
 */
export function injectPocketDanmakuRawForDev(raw: unknown, chatroomId?: string): PocketDanmakuDevInjectResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return { ok: false, message: '报文必须是 JSON 对象' }
  const requested = typeof chatroomId === 'string' ? chatroomId.trim() : ''
  const result = enqueuePocketDanmakuRawMessage(raw as PocketRawChatMessage, requested)
  if (!result) {
    return {
      ok: false,
      message: requested
        ? `聊天室 ${requested} 不在册，或已失效`
        : '当前没有在册的口袋聊天室会话，请先进入带口袋互动消息的直播间',
    }
  }
  debug(`[pocket-danmaku] 开发注入：${result.chatroomId}`)
  return { ok: true, message: `已注入到聊天室 ${result.chatroomId}` }
}

export function registerDevPocketDanmakuIPC(): void {
  if (!isDev)
    return
  setPocketDanmakuTraceObserver(capturePocketMessageTrace)
  ipcMain.handle(DEV_POCKET_DANMAKU_SESSIONS_CHANNEL, () => listPocketDanmakuDevSessions())
  ipcMain.handle(DEV_POCKET_DANMAKU_INJECT_CHANNEL, (_event, raw: unknown, chatroomId?: string) =>
    injectPocketDanmakuRawForDev(raw, chatroomId))
  ipcMain.handle(DEV_POCKET_DANMAKU_CAPTURE_CHANNEL, () => getPocketDanmakuCaptureDevState())
  ipcMain.handle(DEV_POCKET_DANMAKU_CAPTURE_SET_CHANNEL, (_event, enabled: unknown) =>
    setPocketDanmakuCaptureEnabled(enabled === true))
}
