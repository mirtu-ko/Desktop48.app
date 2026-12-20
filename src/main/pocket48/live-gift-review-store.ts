/**
 * 直播 / 房间送礼共用的持久化待核对记录：userData/pocket48-live-gift-reviews/<账号>.json。
 *
 * 请求发出前同步落盘，结果不明时保留，明确失败或确认成功后才删除。不缓存内存状态：
 * 磁盘始终是真相，应用重启/崩溃后下一次读取即可恢复账号级锁定。
 * 直播记录沿用 version 1 + liveId 的历史格式；房间记录写 version 2 + kind/roomId，旧版本记录仍可读。
 */
import type { GiftPendingReview, LiveGiftPendingReview, RoomGiftPendingReview } from '@common/live-gift'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { warn } from '../logger'
import { SafeJSONFileSync } from '../safe-json-file-sync'

type StoredGiftReview
  = | { version: 1, pending: LiveGiftPendingReview }
    | { version: 2, pending: RoomGiftPendingReview }

const REVIEW_DIR = 'pocket48-live-gift-reviews'

function validBasePending(value: unknown): value is Omit<LiveGiftPendingReview, 'liveId'> {
  if (!value || typeof value !== 'object')
    return false
  const pending = value as Partial<LiveGiftPendingReview & RoomGiftPendingReview>
  return typeof pending.id === 'string' && pending.id.length > 0
    && typeof pending.createdAt === 'number' && Number.isFinite(pending.createdAt) && pending.createdAt >= 0
    && typeof pending.memberName === 'string'
    && typeof pending.giftName === 'string'
    && typeof pending.quantity === 'number' && Number.isSafeInteger(pending.quantity) && pending.quantity > 0
    && typeof pending.pocket === 'boolean'
}

function validLivePending(value: unknown): value is LiveGiftPendingReview {
  return validBasePending(value) && typeof (value as Partial<LiveGiftPendingReview>).liveId === 'string'
    && (value as LiveGiftPendingReview).liveId.length > 0
}

function validRoomPending(value: unknown): value is RoomGiftPendingReview {
  const pending = value as Partial<RoomGiftPendingReview> | null
  return validBasePending(value) && pending?.kind === 'room'
    && typeof pending.roomId === 'string' && pending.roomId.length > 0
}

function isRoomPending(pending: GiftPendingReview): pending is RoomGiftPendingReview {
  return 'kind' in pending && pending.kind === 'room'
}

export class LiveGiftReviewStore {
  private readonly dir: string

  constructor(dir: string) {
    this.dir = dir
  }

  private storage(owner: string): SafeJSONFileSync<StoredGiftReview> {
    return new SafeJSONFileSync<StoredGiftReview>(join(this.dir, `${owner.replace(/[^\w-]/g, '_')}.json`))
  }

  /** 读取该账号尚未解除的待核对赠送；文件不存在或内容无效时返回 undefined */
  public read(owner: string): GiftPendingReview | undefined {
    const stored = this.storage(owner).read()
    if (!stored)
      return undefined
    if (stored.version === 1 && validLivePending(stored.pending))
      return stored.pending
    if (stored.version === 2 && validRoomPending(stored.pending))
      return stored.pending
    // 不把损坏记录当作“没有待核对项”放行：抛错让发送 fail-closed，由用户检查文件后处理。
    throw new Error('送礼待核对记录异常，请先检查口袋48 App 的送礼记录和余额')
  }

  /** 请求前落盘；写盘失败会抛出，调用方必须取消发送 */
  public begin(owner: string, pending: GiftPendingReview): void {
    mkdirSync(this.dir, { recursive: true })
    if (isRoomPending(pending))
      this.storage(owner).write({ version: 2, pending })
    else
      this.storage(owner).write({ version: 1, pending })
  }

  /** 明确成功/失败或用户核对后解除；删除失败会抛出，保留锁定 */
  public clear(owner: string): void {
    this.storage(owner).remove()
  }
}

let defaultStore: LiveGiftReviewStore | null = null

/** 惰性取 app.getPath：单测在无 Electron ready 的环境下可注入自己的 LiveGiftReviewStore */
export function liveGiftReviews(): LiveGiftReviewStore {
  if (!defaultStore) {
    try {
      defaultStore = new LiveGiftReviewStore(join(app.getPath('userData'), REVIEW_DIR))
    }
    catch (error) {
      warn('[live-gift-review] 无法定位用户数据目录:', error)
      throw error
    }
  }
  return defaultStore
}
