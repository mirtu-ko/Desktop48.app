import type { PocketRoomQChatMessage } from '@preload/ipc-contract'
import type { PocketRoomMessage } from './pocket-room-api'
import type { watchRoomChannel } from './pocket-room-qchat'
import { toMessageId } from '@common/pocket-ids'
import { isRoomAccessDeniedError } from '@common/pocket-room-access'
import { parseJson } from '@common/pocket-room-text'
import { debug } from '../logger'

// 单连接 100 个频道，前台进房、切房和临时房间预留 5 个。
const BACKGROUND_LIMIT = 95
const DENIED_RETRY_MS = 5 * 60_000
const UNREAD_TYPES = new Set([
  'TEXT',
  'IMAGE',
  'EXPRESSIMAGE',
  'AUDIO',
  'VIDEO',
  'REPLY',
  'REPLY_TEXT',
  'TEXT_REPLY',
  'GIFTREPLY',
  'AUDIO_REPLY',
  'AUDIO_GIFT_REPLY',
  'FANPAI',
  'FLIPCARD',
  'FLIPCARD_AUDIO',
  'FLIPCARD_VIDEO',
  'SHARE_WEB',
  'VOTE',
  'POST_INFO',
  'SHARE_LIVE',
  'SHARE_PLAYBACK',
  'PLAYBACK_SHARE',
  'OPEN_LIVE',
])

export interface AlertTarget {
  kind: 'room' | 'small'
  userId: number
  serverId: string
  channelId: string
  visitor: boolean
}

interface Entry {
  target: AlertTarget
  since: number
  online: boolean
  interrupted: boolean
  seen: Set<string>
  denied: boolean
  failures: number
  retryAt: number
  release?: () => void
}

export interface AlertPorts {
  watch: typeof watchRoomChannel
  catchUp?: (target: AlertTarget, reason: 'queue' | 'reconnect' | 'permission') => void
  allowed: (target: AlertTarget) => boolean
  preview: (target: AlertTarget, message: PocketRoomMessage) => void
}

function record(raw: unknown): Record<string, unknown> {
  return parseJson(raw) ?? {}
}

function fromPush(raw: PocketRoomQChatMessage): PocketRoomMessage {
  const user = record(record(raw.ext).user)
  const media: Record<number, string> = { 0: 'TEXT', 1: 'IMAGE', 2: 'AUDIO', 3: 'VIDEO' }
  return {
    msgType: raw.type === 100 ? String(record(raw.attachment).messageType ?? '') : media[raw.type] ?? '',
    bodys: raw.type === 0 ? raw.body : raw.attachment,
    extInfo: raw.ext,
    msgTime: raw.time < 1e12 ? raw.time * 1000 : raw.time,
    userId: String(user.userId ?? user.id ?? raw.fromAccount),
    msgIdClient: raw.msgIdClient,
    msgIdServer: raw.msgIdServer,
  }
}

function remember(seen: Set<string>, keys: string[]): boolean {
  const duplicate = keys.some(key => seen.has(key))
  for (const key of keys)
    seen.add(key)
  while (seen.size > 512)
    seen.delete(seen.values().next().value!)
  return !duplicate
}

function targetKey(target: AlertTarget): string {
  return `${target.userId}:${target.kind}`
}

/** 按关注订阅频道，预览和未读共享去重后的房主消息。 */
export class RoomAlerts {
  private entries = new Map<string, Entry>()
  private byChannel = new Map<string, Entry>()
  // 门禁待复核等临时移除不能清掉本账号已收到的订阅拒绝。
  private paused = new Map<string, { visitor: boolean, failures: number, retryAt: number }>()
  private timer?: ReturnType<typeof setTimeout>
  private subscribing?: Entry
  private nextStart = 0

  constructor(private ports: AlertPorts) {}

  sync(targets: AlertTarget[]): void {
    const desired = new Map(targets.map(t => [targetKey(t), t]))
    const since = Date.now()
    for (const [id, entry] of this.entries) {
      const target = desired.get(id)
      if (target && entry.target.channelId === target.channelId && entry.target.serverId === target.serverId) {
        if (entry.denied && target.visitor !== entry.target.visitor)
          entry.retryAt = 0
        entry.target = target
        continue
      }
      this.entries.delete(id)
      this.byChannel.delete(entry.target.channelId)
      if (entry.denied)
        this.pause(entry)
      entry.release?.()
    }
    for (const [id, target] of desired) {
      if (this.entries.has(id))
        continue
      const key = `${target.serverId}:${target.channelId}`
      const paused = this.paused.get(key)
      this.paused.delete(key)
      const entry: Entry = {
        target,
        since,
        online: false,
        interrupted: false,
        seen: new Set(),
        denied: !!paused,
        failures: paused?.failures ?? 0,
        retryAt: paused?.visitor === target.visitor ? paused.retryAt : 0,
      }
      this.entries.set(id, entry)
      this.byChannel.set(target.channelId, entry)
    }
    this.schedule()
  }

  isRealtime(channelId: string): boolean {
    const entry = this.byChannel.get(channelId)
    return !!entry?.release && entry.online
  }

  reset(): void {
    this.sync([])
    this.subscribing = undefined
    this.nextStart = 0
    this.paused.clear()
  }

  private pause(entry: Entry): void {
    const { serverId, channelId, visitor } = entry.target
    this.paused.set(`${serverId}:${channelId}`, { visitor, failures: entry.failures, retryAt: entry.retryAt })
  }

  private allowed(entry: Entry): boolean {
    return this.entries.get(targetKey(entry.target)) === entry && this.ports.allowed(entry.target)
  }

  private canNotify(entry: Entry): boolean {
    return !entry.denied && this.allowed(entry)
  }

  private schedule(): void {
    clearTimeout(this.timer)
    if (this.subscribing)
      return
    let earliest = Infinity
    let occupied = 0
    for (const entry of this.entries.values()) {
      if (entry.release)
        occupied++
      else
        earliest = Math.min(earliest, entry.retryAt)
    }
    if (occupied < BACKGROUND_LIMIT && Number.isFinite(earliest))
      this.timer = setTimeout(() => void this.subscribe(), Math.max(0, Math.max(earliest, this.nextStart) - Date.now()))
  }

  private backoff(entry: Entry, denied: boolean): void {
    // 明确拒绝后，超时等临时错误也不能恢复投递。复核仍走原订阅队列。
    if (denied && !entry.denied) {
      entry.denied = true
      entry.failures = 0
    }
    const base = entry.denied ? DENIED_RETRY_MS : 5000
    const max = entry.denied ? 30 * 60_000 : 300_000
    const wait = Math.min(max, base * 2 ** Math.min(6, entry.failures++) + Math.random() * 3000)
    entry.retryAt = Date.now() + wait
  }

  private async subscribe(): Promise<void> {
    const entry = [...this.entries.values()].find(e => !e.release && e.retryAt <= Date.now())
    if (!entry)
      return this.schedule()
    const { serverId, channelId, visitor } = entry.target
    let active = true
    // 关注身份决定订阅的首选路径。保留已有订阅，在途请求则必须仍匹配当前身份。
    const wanted = () => active && (!!entry.release || entry.target.visitor === visitor) && this.allowed(entry)
    this.subscribing = entry
    this.nextStart = Date.now() + 500
    try {
      if (!wanted()) {
        this.backoff(entry, true)
        return
      }
      const release = await this.ports.watch(serverId, channelId, visitor, {
        wanted,
        accepts: (message) => {
          const msg = fromPush(message)
          return msg.userId === String(entry.target.userId)
        },
        connectionChanged: (online) => {
          if (!active || !entry.release || !wanted())
            return
          entry.online = online
          if (online && entry.interrupted)
            this.ports.catchUp?.(entry.target, 'reconnect')
          entry.interrupted = !online
        },
        syncNeeded: () => {
          if (entry.release && wanted())
            this.ports.catchUp?.(entry.target, 'permission')
        },
        receive: (message) => {
          if (active && entry.release)
            this.accept(entry, fromPush(message), true)
        },
        lost: (denied) => {
          if (!active)
            return
          active = false
          entry.release = undefined
          entry.online = false
          entry.interrupted = true
          if (denied)
            this.backoff(entry, true)
          else
            entry.retryAt = Date.now() + 1000
          this.schedule()
        },
      })
      if (!wanted()) {
        release()
        if (active && entry.target.visitor === visitor)
          this.backoff(entry, true)
        return
      }
      if (entry.denied) {
        // 从权限恢复起只接收新事件，不补发被拒期间的消息。
        const since = Date.now()
        entry.since = since
        entry.denied = false
      }
      entry.release = release
      entry.online = true
      if (entry.interrupted || entry.failures)
        this.ports.catchUp?.(entry.target, 'reconnect')
      else
        this.ports.catchUp?.(entry.target, 'queue')
      entry.interrupted = false
      debug('[room-alerts] 已订阅', channelId)
      entry.failures = 0
    }
    catch (error) {
      // 建连前获取云信地址也可能返回 HTTP 403，不能把连接故障当成频道权限拒绝。
      const message = error instanceof Error ? error.message : String(error)
      const denied = isRoomAccessDeniedError(error) || (error as { code?: number } | null)?.code === 403
        || message === '403' || /订阅.*\b403\b|禁止访问/.test(message)
      if (this.subscribing !== entry)
        return
      // 请求途中可能关掉再开启。迟到的拒绝仍属于当前账号的同一频道。
      const current = this.entries.get(targetKey(entry.target))
      const retry = denied && current?.target.serverId === serverId && current.target.channelId === channelId ? current : entry
      this.backoff(retry, denied)
      if (retry.target.visitor !== visitor)
        retry.retryAt = 0
      if (denied && retry !== current)
        this.pause(retry)
      debug('[room-alerts] 频道订阅暂不可用', channelId, String(error))
    }
    finally {
      if (!entry.release)
        active = false
      if (this.subscribing === entry) {
        this.subscribing = undefined
        this.schedule()
      }
    }
  }

  /** 只消费既有的未读探测页，不读取历史翻页或已读对齐请求。 */
  reconcile(channelId: string, messages: PocketRoomMessage[]): void {
    const entry = this.byChannel.get(channelId)
    if (entry && this.canNotify(entry)) {
      // homeowner 最新在前，补漏按发言顺序去重。
      for (let i = messages.length - 1; i >= 0; i--)
        this.accept(entry, messages[i], false)
    }
  }

  private accept(entry: Entry, msg: PocketRoomMessage, realtime: boolean): void {
    const { target, seen } = entry
    if (!Number.isFinite(msg.msgTime) || msg.msgTime < entry.since || msg.msgTime > Date.now() + 10_000)
      return
    const type = (msg.msgType || String(record(msg.bodys).messageType ?? '')).toUpperCase()
    if (String(target.userId) !== msg.userId || !UNREAD_TYPES.has(type) || !this.canNotify(entry))
      return
    const keys = [toMessageId(msg.msgIdServer), toMessageId(msg.msgIdClient)].filter(Boolean)
    if (!keys.length || !remember(seen, keys))
      return
    if (realtime)
      this.ports.preview(target, msg)
  }
}
