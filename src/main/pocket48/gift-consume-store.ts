/**
 * 送礼「理性消费提醒」的账号级每日免提醒记录：userData/pocket48-gift-consume/<账号>.json。
 *
 * 对齐口袋48 App：只有当天在提醒弹窗里勾选「今日不再提醒」并确认赠送才记录；
 * 跨天自动失效，文件损坏/读取失败按未记录处理（重新提醒，不阻断送礼）。
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { warn } from '../logger'
import { SafeJSONFileSync } from '../safe-json-file-sync'

interface StoredGiftConsume {
  date: string
  consumeChecked: boolean
}

const CONSUME_DIR = 'pocket48-gift-consume'

export class GiftConsumeStore {
  constructor(private readonly dir: string) {}

  private storage(owner: string): SafeJSONFileSync<StoredGiftConsume> {
    return new SafeJSONFileSync<StoredGiftConsume>(join(this.dir, `${owner.replace(/[^\w-]/g, '_')}.json`))
  }

  /** 只有当天明确勾选过「今日不再提醒」才算免提醒 */
  public isSuppressedToday(owner: string, date: string): boolean {
    try {
      const stored = this.storage(owner).read()
      return !!stored && typeof stored === 'object'
        && stored.date === date && stored.consumeChecked === true
    }
    catch (error) {
      warn('[gift-consume] 读取每日免提醒状态失败，按未设置处理:', error)
      return false
    }
  }

  public suppressToday(owner: string, date: string): void {
    mkdirSync(this.dir, { recursive: true })
    this.storage(owner).write({ date, consumeChecked: true })
  }
}

let defaultStore: GiftConsumeStore | null = null

/** 惰性取 app.getPath：单测在无 Electron ready 的环境下可 mock 本模块 */
export function giftConsumeStore(): GiftConsumeStore {
  if (!defaultStore) {
    try {
      defaultStore = new GiftConsumeStore(join(app.getPath('userData'), CONSUME_DIR))
    }
    catch (error) {
      warn('[gift-consume] 无法定位用户数据目录:', error)
      throw error
    }
  }
  return defaultStore
}
