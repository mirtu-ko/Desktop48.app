import type { PocketLiveAlert, PocketRoomAlerts, PocketRoomQChatMessage } from '@preload/ipc-contract'
import type { PocketRoomMessage } from './pocket-room-api'
import type { watchRoomChannel } from './pocket-room-qchat'
import { toMessageId } from '@common/pocket-ids'
import { isRoomAccessDeniedError } from '@common/pocket-room-access'
import { messageText, parseJson } from '@common/pocket-room-text'
import { debug } from '../logger'
import { countRoomEvent } from './room-stats'

// 单连接 100 个频道，前台进房、切房和临时房间预留 5 个。
const BACKGROUND_LIMIT = 95
const FRESH_MS = 120_000
const DENIED_RETRY_MS = 5 * 60_000
const ALERT_TYPES = ['room', 'live'] as const
export type AlertType = typeof ALERT_TYPES[number]
const SPEECH = new Set([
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
])
// 房主发的分享、投票和动态也要更新未读与预览，桌面发言提醒仍只认 SPEECH。
const UNREAD_TYPES = new Set([
  ...SPEECH,
  'SHARE_WEB',
  'VOTE',
  'POST_INFO',
  'SHARE_LIVE',
  'SHARE_PLAYBACK',
  'PLAYBACK_SHARE',
  'OPEN_LIVE',
])

export interface AlertTarget extends Pick<PocketRoomAlerts, AlertType> {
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
  room: { since: number }
  live: { since: number }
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
  hint: (userId: number, liveId: string) => void
  prepare: (target: AlertTarget) => boolean | Promise<boolean>
  show: (target: AlertTarget, content: string | PocketLiveAlert, msgTime?: number, count?: number) => void
  clear: (target: AlertTarget, type?: AlertType) => void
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

function isPriority(target: AlertTarget): boolean {
  return target.room || target.live
}

export function liveAlertTitle(name: string, title?: string): string {
  const text = title?.trim()
  return text ? `${name}开播了：${text}` : `${name}开播了`
}

/** 关注决定订阅。预览和未读先消费去重后的消息，通知开关只控制最后的投递。 */
export class RoomAlerts {
  private entries = new Map<string, Entry>()
  private byChannel = new Map<string, Entry>()
  // 门禁待复核等临时移除不能清掉本账号已收到的订阅拒绝。
  private paused = new Map<string, { visitor: boolean, failures: number, retryAt: number }>()
  private timer?: ReturnType<typeof setTimeout>
  private subscribing?: Entry
  private nextStart = 0
  private liveIds = new Set<string>()

  constructor(private ports: AlertPorts, private mainWindowFocused: () => boolean) {}

  sync(targets: AlertTarget[]): void {
    // 超出容量的频道也保留去重与通知状态，通过 HTTP 补漏。开启提醒的频道优先占名额，满额时可替换未开启提醒的频道。
    const desired = new Map(targets.map(t => [targetKey(t), t]))
    const since = Date.now()
    for (const [id, entry] of this.entries) {
      const target = desired.get(id)
      if (target && entry.target.channelId === target.channelId && entry.target.serverId === target.serverId) {
        for (const type of ALERT_TYPES) {
          if (target[type] === entry.target[type])
            continue
          // 用对象区分同一毫秒内的关停再开启，异步准备只对本次开启有效。
          entry[type] = { since }
          if (!target[type])
            this.ports.clear(entry.target, type)
        }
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
      this.ports.clear(entry.target)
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
        room: { since },
        live: { since },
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

  onlineCount(): number {
    let count = 0
    for (const entry of this.entries.values()) {
      if (entry.release && entry.online)
        count++
    }
    return count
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
    this.liveIds.clear()
  }

  /** 标为已读同时结束这轮房间提醒。正在补房名或复核门禁的旧消息也不能重新弹出。 */
  markRead(userId?: number, kind: AlertTarget['kind'] = 'room'): void {
    const since = Date.now()
    for (const entry of this.entries.values()) {
      const { target } = entry
      if (userId !== undefined && (userId !== target.userId || kind !== target.kind))
        continue
      entry.room = { since }
      if (target.room)
        this.ports.clear(target, 'room')
    }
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
    let earliestAny = Infinity
    let earliestPriority = Infinity
    let occupied = 0
    let hasEvictable = false
    for (const entry of this.entries.values()) {
      if (entry.release) {
        occupied++
        if (!isPriority(entry.target))
          hasEvictable = true
      }
      else {
        earliestAny = Math.min(earliestAny, entry.retryAt)
        if (isPriority(entry.target))
          earliestPriority = Math.min(earliestPriority, entry.retryAt)
      }
    }
    const earliest = occupied < BACKGROUND_LIMIT ? earliestAny : hasEvictable ? earliestPriority : Infinity
    if (Number.isFinite(earliest))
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
    const now = Date.now()
    const values = [...this.entries.values()]
    const occupied = values.filter(e => e.release).length
    const entry = values.find(e => !e.release && e.retryAt <= now && isPriority(e.target))
      ?? (occupied < BACKGROUND_LIMIT ? values.find(e => !e.release && e.retryAt <= now) : undefined)
    if (!entry)
      return this.schedule()
    if (occupied >= BACKGROUND_LIMIT && !values.some(e => e.release && !isPriority(e.target)))
      return this.schedule()
    const { serverId, channelId, visitor } = entry.target
    let active = true
    // 关注身份决定订阅的首选路径。保留已有订阅，在途请求则必须仍匹配当前身份。
    const wanted = () => active && (!!entry.release || entry.target.visitor === visitor) && this.allowed(entry)
    this.subscribing = entry
    this.nextStart = Date.now() + 500
    const releaseVictim = (victim: Entry): void => {
      const stop = victim.release
      victim.release = undefined
      victim.online = false
      victim.interrupted = false
      stop?.()
    }
    const restorePreempted = (victim: Entry | undefined): void => {
      if (victim && this.entries.get(targetKey(victim.target)) === victim && !victim.release) {
        victim.interrupted = true
        victim.retryAt = 0
      }
    }
    const findVictim = (): Entry | undefined => {
      const current = [...this.entries.values()]
      for (let i = current.length - 1; i >= 0; i--) {
        if (current[i] !== entry && current[i].release && !isPriority(current[i].target))
          return current[i]
      }
      return undefined
    }
    try {
      if (!wanted()) {
        this.backoff(entry, true)
        return
      }
      const interest = {
        wanted,
        accepts: (message: PocketRoomQChatMessage) => {
          const msg = fromPush(message)
          return msg.userId === String(entry.target.userId) || /^LIVE_?PUSH$/i.test(msg.msgType)
        },
        connectionChanged: (online: boolean) => {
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
        receive: (message: PocketRoomQChatMessage) => {
          if (active && entry.release)
            this.accept(entry, fromPush(message), true)
        },
        lost: (denied?: boolean) => {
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
      }
      let preempted: Entry | undefined
      let release: () => void
      try {
        release = await this.ports.watch(serverId, channelId, visitor, interest)
      }
      catch (error) {
        // 前台已占满预留的 5 个槽位导致单连接总数达 100 时，先腾出末尾非优先后台频道再重试一次。
        const limitHit = error instanceof Error && error.message.includes('云信频道订阅数已达上限')
        if (!limitHit || !wanted())
          throw error
        const victim = findVictim()
        if (!victim)
          throw error
        releaseVictim(victim)
        preempted = victim
        try {
          release = await this.ports.watch(serverId, channelId, visitor, interest)
        }
        catch (retryError) {
          restorePreempted(victim)
          throw retryError
        }
      }
      if (!wanted()) {
        release()
        restorePreempted(preempted)
        if (active && entry.target.visitor === visitor)
          this.backoff(entry, true)
        return
      }
      // 先订阅成功再释放末尾非优先频道；若刚才因 100 上限已预先腾出槽位且未超额，不再多踢一个。
      const current = [...this.entries.values()]
      if (current.filter(e => e.release).length >= BACKGROUND_LIMIT) {
        const victim = findVictim()
        if (!victim) {
          release()
          return
        }
        releaseVictim(victim)
      }
      if (entry.denied) {
        // 从权限恢复起只接收新事件，不补发被拒期间的消息或仍在准备中的旧通知。
        const since = Date.now()
        entry.since = since
        entry.room = { since }
        entry.live = { since }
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
    if (!entry || !this.canNotify(entry))
      return
    const { room } = entry
    let batch: { text: string, msgTime: number, count: number } | undefined
    // homeowner 最新在前，按发言顺序逐条去重，同一轮补漏合并为一次通知更新避免连弹轰炸。
    for (let i = messages.length - 1; i >= 0; i--) {
      const speech = this.accept(entry, messages[i], false)
      if (!speech)
        continue
      if (!batch) {
        batch = { text: speech.text, msgTime: speech.msgTime, count: 1 }
      }
      else {
        batch.count++
        if (speech.msgTime >= batch.msgTime) {
          batch.text = speech.text
          batch.msgTime = speech.msgTime
        }
      }
    }
    if (batch)
      this.deliver(entry, room, batch.text, batch.msgTime, batch.count)
  }

  private accept(entry: Entry, msg: PocketRoomMessage, realtime: boolean): { text: string, msgTime: number } | undefined {
    const { target, room, seen } = entry
    if (!Number.isFinite(msg.msgTime) || msg.msgTime < entry.since || msg.msgTime > Date.now() + 10_000)
      return
    const recent = Date.now() - msg.msgTime <= FRESH_MS
    const type = (msg.msgType || String(record(msg.bodys).messageType ?? '')).toUpperCase()
    if (type === 'LIVEPUSH' || type === 'LIVE_PUSH') {
      if (!recent || target.kind !== 'room' || !target.live || msg.msgTime < entry.live.since || !this.canNotify(entry))
        return
      const body = record(msg.bodys)
      const info = record(body.livePushInfo ?? body)
      const id = info.liveId ?? info.liveID ?? info.liveid ?? info.live_id
      if (typeof id === 'number' && !Number.isSafeInteger(id))
        return
      const liveId = String(id ?? '')
      if (!/^\d{1,24}$/.test(liveId) || liveId === '0' || info.type === 'playback'
        || [info, body].some(v => [v.isPlayback, v.isReview, v.review, v.record].some(flag => Number(flag) > 0 || flag === 'true'))) {
        return
      }
      if (!this.liveIds.has(liveId) && remember(seen, [`live:${liveId}`]))
        this.ports.hint(target.userId, liveId)
      return
    }
    if (String(target.userId) !== msg.userId || !UNREAD_TYPES.has(type) || !this.canNotify(entry))
      return
    const keys = [toMessageId(msg.msgIdServer), toMessageId(msg.msgIdClient)].filter(Boolean)
    if (!keys.length || !remember(seen, keys))
      return
    if (realtime) {
      countRoomEvent('ownerPreviews')
      this.ports.preview(target, msg)
    }
    // 前台仍更新预览并去重，切到后台不补弹。后台每条发言立即更新对应房间的通知。
    if (!target.room || !SPEECH.has(type) || !recent || msg.msgTime < room.since)
      return
    if (this.mainWindowFocused()) {
      debug('[room-alerts] 主窗口前台，发言静默', target.channelId, type, msg.msgTime)
      return
    }
    debug('[room-alerts] 收到房主发言', target.channelId, type, msg.msgTime, realtime ? 'QChat' : 'HTTP')
    const body = parseJson(msg.bodys)
    const displayType = type === 'REPLY_TEXT' || type === 'TEXT_REPLY' ? 'REPLY' : type
    const text = messageText(displayType, { bodys: msg.bodys }, body).trim()
    if (!text)
      return
    if (!realtime)
      return { text, msgTime: msg.msgTime }
    this.deliver(entry, room, text, msg.msgTime, 1)
    return undefined
  }

  private deliver(entry: Entry, room: Entry['room'], text: string, msgTime: number, count: number): void {
    const { target } = entry
    const emit = (targetToShow: AlertTarget) => {
      if (count > 1)
        this.ports.show(targetToShow, text, msgTime, count)
      else
        this.ports.show(targetToShow, text, msgTime)
    }
    // 已有房名的大房间同步投递。补名或复核小房间门禁期间，切号、取消或回到前台都不补发。
    const ready = this.ports.prepare(target)
    if (typeof ready === 'boolean') {
      if (ready)
        emit(target)
      return
    }
    void ready.then((allowed) => {
      if (allowed && entry.room === room && entry.target.room && this.canNotify(entry) && !this.mainWindowFocused() && Date.now() - msgTime <= FRESH_MS)
        emit(entry.target)
    }).catch(error => debug('[room-alerts] 提醒准备失败', target.channelId, String(error)))
  }

  /** 已确认在播的场次来自共享列表。老场次、重复卡片与换号前的回包均不补发。 */
  confirm(live: PocketLiveAlert): void {
    const entry = this.entries.get(`${live.userId}:room`)
    if (!entry || !entry.target.live || !this.canNotify(entry) || !/^[1-9]\d{0,23}$/.test(live.liveId)
      || !Number.isFinite(live.startTime) || live.startTime < entry.live.since
      || live.startTime < Date.now() - FRESH_MS || live.startTime > Date.now() + 10_000) {
      return
    }
    if (remember(this.liveIds, [live.liveId]))
      this.ports.show(entry.target, live)
  }
}
