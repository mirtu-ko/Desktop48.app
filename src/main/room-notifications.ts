import type { PocketLiveAlert } from '@preload/ipc-contract'
import type { App, Notification, NotificationConstructorOptions } from 'electron'
import type { AlertTarget, AlertType } from './pocket48/room-alerts'

// Windows 横幅超时后仍能从通知中心点击，系统清空历史时却不一定再次通知应用。
const MAX_HISTORY = 128
// 同房间短时间连发时保持卡片原地更新，但 5s 内静音避免连续响铃。
const SOUND_COOLDOWN_MS = 5_000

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

  private dismiss(link: string) {
    const notice = this.active.get(link)
    this.forget(link)
    this.markHandled(link)
    notice?.toast.close()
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
    const toast = this.create({ id: previous?.toast.id, title, body, ...(silent ? { silent: true } : {}) })
    if (this.scheme) {
      const text = body ? `<text>${xmlText(body)}</text>` : ''
      const audio = silent ? '<audio silent="true"/>' : ''
      toast.toastXml = `<toast activationType="protocol" launch="${this.scheme}://open/${xmlText(link)}"><visual><binding template="ToastGeneric"><text>${xmlText(title)}</text>${text}</binding></visual>${audio}</toast>`
    }
    // close 可能同步触发。先换成新通知，旧事件就不会影响新一轮。
    this.history.delete(link)
    this.active.set(link, { toast, group, channelId, type, count, msgTime: Math.max(previous?.msgTime ?? 0, msgTime), lastSoundAt })
    if (this.closeReplaced)
      previous?.toast.close()
    const current = () => this.active.get(link)?.toast === toast
    toast.once('click', () => {
      if (current())
        this.openLink(link, true)
    })
    toast.on('close', (event) => {
      if (!current())
        return
      if (event.reason !== 'timedOut')
        return this.forget(link)
      this.history.add(link)
      if (this.history.size > MAX_HISTORY) {
        const oldest = this.history.values().next().value
        if (oldest)
          this.dismiss(oldest)
      }
    })
    toast.once('failed', () => {
      if (current())
        this.forget(link)
    })
    toast.show()
  }
}
