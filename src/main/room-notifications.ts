import type { PocketLiveAlert } from '@preload/ipc-contract'
import type { App, Notification, NotificationConstructorOptions } from 'electron'
import type { AlertTarget, AlertType } from './pocket48/room-alerts'

// Windows 横幅超时后仍能从通知中心点击，系统清空历史时却不一定再次通知应用。
const MAX_HISTORY = 128
// 同房间短时间连发时保持卡片原地更新，但 5s 内静音避免连续响铃。
const SOUND_COOLDOWN_MS = 5_000
// macOS 同 id 原地替换会累积原生与 JS 实例；达到上限时换新 id 轮转并回收旧批次，延续计数。
const MAX_MERGED_TOASTS = 64

export type NotificationTarget
  = | { type: 'main' }
    | { type: 'room', userId: number, smallChannelId?: string }
    | { type: 'live', live: PocketLiveAlert }

type Notice = { channelId: string, title: string } & (
  | { type: 'room', account: string, userId: number, kind: AlertTarget['kind'], body: string, msgTime: number, increment?: number, test?: boolean }
  | { type: 'live', live: PocketLiveAlert }
  | { type: 'test', body: string }
)

interface ActiveNotice {
  toast: Notification
  /**
   * 同一轮原地替换且未走协议唤起时保留所有同 id 实例引用：
   * macOS 的 NotificationPresenterMac 按 id 查找并派发事件时可能命中较早的未关闭实例，
   * 若丢弃旧引用会被 GC 置空原生 delegate 导致 click 彻底丢失；保留并共享同轮事件即可稳定跳转。
   */
  toasts: Notification[]
  channelId: string
  type: Notice['type']
  count: number
  msgTime: number
  lastSoundAt: number
  group?: string
}

// 链接只带定位参数。频道和场次 ID 可能超过安全整数范围，始终用字符串。
function targetPath(notice: Notice): string {
  if (notice.type === 'test')
    return 'main'
  if (notice.type === 'room')
    return `room/${notice.userId}${notice.kind === 'small' ? `/${notice.channelId}` : ''}`
  const { userId, liveId, startTime, liveType } = notice.live
  return `live/${userId}/${liveId}/${startTime}/${liveType}`
}

function parseTarget(path: string): NotificationTarget | undefined {
  if (path === 'main')
    return { type: 'main' }
  const room = /^room\/([1-9]\d{0,15})(?:\/([1-9]\d{0,23}))?$/.exec(path)
  if (room && Number.isSafeInteger(Number(room[1])))
    return { type: 'room', userId: Number(room[1]), smallChannelId: room[2] }
  const live = /^live\/([1-9]\d{0,15})\/([1-9]\d{0,23})\/([1-9]\d{0,12})\/([12])$/.exec(path)
  if (live && Number.isSafeInteger(Number(live[1])))
    return { type: 'live', live: { userId: Number(live[1]), liveId: live[2], startTime: Number(live[3]), liveType: Number(live[4]) } }
  return undefined
}

export function registerNotificationProtocol(app: App) {
  const scheme = app.isPackaged ? 'desktop48-alert' : 'desktop48-alert-dev'
  // 开发版只启动 electron.exe 会打开 Electron 欢迎页，必须传入项目绝对路径。
  const args = app.isPackaged ? [] : [app.getAppPath()]
  return app.isDefaultProtocolClient(scheme, process.execPath, args)
    || app.setAsDefaultProtocolClient(scheme, process.execPath, args)
    ? scheme
    : undefined
}

function xmlText(text: string) {
  return text.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

export class RoomNotifications {
  private active = new Map<string, ActiveNotice>()
  private history = new Set<string>()
  private handled = new Map<string, 'focus' | 'done'>()
  private lastSent = 0

  constructor(
    private create: (options: NotificationConstructorOptions) => Notification,
    private open: (target: NotificationTarget) => void,
    private scheme?: string,
    private closeReplaced = process.platform === 'linux',
  ) {}

  handleLaunch(argv: string[]): boolean {
    const prefix = `${this.scheme}://open/`
    const url = this.scheme && argv.find(arg => arg.startsWith(prefix))
    if (!url)
      return false
    this.openLink(url.slice(prefix.length))
    return true
  }

  private openLink(link: string, native = false) {
    const target = parseTarget(link.replace(/\?t=\d+$/, ''))
    const handled = this.handled.get(link)
    if (!target || handled === 'done')
      return
    this.forget(link)
    // Windows 可能先发原生 click，通知中心收起后的协议唤起只需补聚焦。
    this.markHandled(link, native && target.type !== 'live' ? 'focus' : 'done')
    this.open(handled === 'focus' ? { type: 'main' } : target)
  }

  private markHandled(link: string, action: 'focus' | 'done' = 'done') {
    if (!this.scheme)
      return
    this.handled.set(link, action)
    if (this.handled.size > MAX_HISTORY) {
      const oldest = this.handled.keys().next().value
      if (oldest)
        this.handled.delete(oldest)
    }
  }

  private forget(link: string) {
    this.active.delete(link)
    this.history.delete(link)
  }

  private get keepReplaced(): boolean {
    return !this.scheme && !this.closeReplaced
  }

  private closeToasts(toasts: Notification[], exclude?: Notification) {
    for (const item of toasts) {
      if (item !== exclude)
        item.close()
    }
  }

  private dismiss(link: string) {
    const notice = this.active.get(link)
    this.forget(link)
    this.markHandled(link)
    if (notice)
      this.closeToasts(notice.toasts)
  }

  clear(channelId: string, type?: AlertType) {
    for (const [link, info] of this.active) {
      if (info.channelId === channelId && (!type || type === info.type))
        this.dismiss(link)
    }
  }

  show(notice: Notice) {
    const { channelId, type } = notice
    const group = type === 'room'
      ? JSON.stringify([notice.account, notice.userId, notice.kind, channelId, !!notice.test])
      : undefined
    const match = group ? this.active.entries().find(([, item]) => item.group === group) : undefined
    const [currentLink, previous] = match ?? []
    // 同一轮合并沿用链接。发送时间只区分同一目标的多次提醒，不参与定位。
    const now = Date.now()
    this.lastSent = Math.max(this.lastSent + 1, now)
    const link = currentLink ?? `${targetPath(notice)}?t=${this.lastSent}`
    const increment = type === 'room' ? Math.max(1, notice.increment ?? 1) : 1
    const count = (previous?.count ?? 0) + increment
    const msgTime = type === 'room' ? notice.msgTime : 0
    const silent = type === 'room' && !!previous && now - previous.lastSoundAt < SOUND_COOLDOWN_MS
    const lastSoundAt = silent ? previous.lastSoundAt : now
    // 补漏和异步门禁复核可能晚于新消息完成。旧消息计入条数，但不覆盖最新正文。
    const body = previous && previous.msgTime > msgTime ? previous.toast.body : type === 'live' ? undefined : notice.body
    const title = count > 1 ? `${notice.title}（${count}）` : notice.title
    // Windows 和 macOS 复用系统标识原地替换；仅 Linux 缺少 id 替换能力才先关掉旧通知。
    // macOS 长轮次达到上限时换新 id 并关闭旧批次，避免同 id 实例无限累积。
    const rotate = this.keepReplaced && !!previous && previous.toasts.length >= MAX_MERGED_TOASTS
    const toast = this.create({ id: rotate ? undefined : previous?.toast.id, title, body, ...(silent ? { silent: true } : {}) })
    if (this.scheme) {
      const text = body ? `<text>${xmlText(body)}</text>` : ''
      const audio = silent ? '<audio silent="true"/>' : ''
      toast.toastXml = `<toast activationType="protocol" launch="${this.scheme}://open/${xmlText(link)}"><visual><binding template="ToastGeneric"><text>${xmlText(title)}</text>${text}</binding></visual>${audio}</toast>`
    }
    // close 可能同步触发。先换成新通知，旧事件就不会影响新一轮。
    const toasts = this.keepReplaced && previous && !rotate ? [...previous.toasts, toast] : [toast]
    this.history.delete(link)
    this.active.set(link, { toast, toasts, group, channelId, type, count, msgTime: Math.max(previous?.msgTime ?? 0, msgTime), lastSoundAt })
    if (rotate)
      this.closeToasts(previous.toasts)
    else if (this.closeReplaced)
      previous?.toast.close()
    const activeNotice = () => {
      const info = this.active.get(link)
      return info?.toasts.includes(toast) ? info : undefined
    }
    const current = () => this.active.get(link)?.toast === toast
    toast.once('click', () => {
      const info = activeNotice()
      if (!info)
        return
      this.openLink(link, true)
      this.closeToasts(info.toasts, toast)
    })
    toast.on('close', (event) => {
      const info = activeNotice()
      if (!info)
        return
      const reason = event?.reason
      if (info.toast !== toast) {
        // 无协议回退下，系统顶替旧通知会发 applicationHidden / timedOut；只摘除旧实例，不终止本轮。
        if (reason === 'applicationHidden' || reason === 'timedOut') {
          info.toasts = info.toasts.filter(item => item !== toast)
          return
        }
        // 防御性清理：旧同 id 实例若收到非 applicationHidden / timedOut 的 close（如外部调用 close() 或其他平台），同步终止本轮并清理其余实例。
        this.forget(link)
        this.closeToasts(info.toasts, toast)
        return
      }
      if (reason !== 'timedOut') {
        this.forget(link)
        this.closeToasts(info.toasts, toast)
        return
      }
      this.history.add(link)
      if (this.history.size > MAX_HISTORY) {
        const oldest = this.history.values().next().value
        if (oldest)
          this.dismiss(oldest)
      }
    })
    toast.once('failed', () => {
      if (current()) {
        const info = this.active.get(link)
        this.forget(link)
        if (info)
          this.closeToasts(info.toasts, toast)
      }
    })
    toast.show()
  }
}
