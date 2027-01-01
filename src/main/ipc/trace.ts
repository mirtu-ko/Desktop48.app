import type { IpcInvokeArgs, IpcInvokeChannel, IpcInvokeReturn } from '@preload/ipc-contract'
/**
 * IPC invoke 通道的 verbose 追踪包装器：verbose 下记录通道名、参数摘要、耗时与成功/失败，
 * 让「渲染层调了 API，主进程发生了什么」在终端 / DevTools 里可直接观察，无需打断点。
 * 生产环境（verbose 关闭）直接透传 ipcMain.handle，零额外开销。
 * 仅覆盖 invoke（请求-响应）通道；send/once 类单向通知由各业务模块自行记日志。
 */
import type { IpcMainInvokeEvent } from 'electron'
import { ipcMain } from 'electron'
import { debug, isVerboseEnabled } from '../logger'

type InvokeHandler<Channel extends IpcInvokeChannel> = (
  event: IpcMainInvokeEvent,
  ...args: IpcInvokeArgs<Channel>
) => IpcInvokeReturn<Channel> | Promise<IpcInvokeReturn<Channel>>

const MAX_ARG_PREVIEW = 300

/** 凭据类通道：参数含密码 / 验证码 / token / Cookie，verbose 下也不得写入日志 */
const SENSITIVE_IPC_CHANNELS = new Set<IpcInvokeChannel>([
  'saveBilibiliCookie',
  'pocketSendSms',
  'pocketLoginByCode',
  'pocketLoginByPassword',
  'pocketLoginBySigua',
  'pocketLoginByToken',
  'pocketCheckRoomAnswer',
  'pocketSendRoomMessage',
])

/** 参数摘要：截断长字符串与大对象，避免 verbose 日志被 payload 淹没 */
function summarizeArgs(args: unknown[]): string {
  if (args.length === 0)
    return ''
  return args
    .map((a) => {
      if (typeof a === 'string')
        return a.length > MAX_ARG_PREVIEW ? `"${a.slice(0, MAX_ARG_PREVIEW)}…"` : JSON.stringify(a)
      if (a === undefined || a === null || typeof a === 'number' || typeof a === 'boolean')
        return String(a)
      try {
        const json = JSON.stringify(a)
        return json && json.length > MAX_ARG_PREVIEW ? `${json.slice(0, MAX_ARG_PREVIEW)}…` : json
      }
      catch {
        return Object.prototype.toString.call(a)
      }
    })
    .join(', ')
}

/** 暴露给测试：敏感通道一律脱敏，其余通道保留参数摘要 */
export function formatTracedArgs(channel: IpcInvokeChannel, args: unknown[]): string {
  return SENSITIVE_IPC_CHANNELS.has(channel) ? '[已脱敏]' : summarizeArgs(args)
}

export function handleTraced<Channel extends IpcInvokeChannel>(channel: Channel, handler: InvokeHandler<Channel>): void {
  if (!isVerboseEnabled()) {
    ipcMain.handle(channel, handler)
    return
  }

  ipcMain.handle(channel, async (event, ...args) => {
    const startedAt = performance.now()
    // Cookie / 登录凭据等敏感参数不写日志（verbose 下也不允许）
    debug(`[ipc] → ${channel}(${formatTracedArgs(channel, args)})`)
    try {
      const result = await handler(event, ...args)
      debug(`[ipc] ← ${channel} ${(performance.now() - startedAt).toFixed(1)}ms`)
      return result
    }
    catch (err) {
      debug(`[ipc] ✕ ${channel} ${(performance.now() - startedAt).toFixed(1)}ms:`, err)
      throw err
    }
  })
}
