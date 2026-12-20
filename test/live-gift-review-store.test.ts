import type { LiveGiftPendingReview, RoomGiftPendingReview } from '../src/common/live-gift'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LiveGiftReviewStore } from '../src/main/pocket48/live-gift-review-store'
import { createTempDir } from './helpers/temp-dir'

function pending(overrides: Partial<LiveGiftPendingReview> = {}): LiveGiftPendingReview {
  return {
    id: 'review-1',
    createdAt: 1700000000000,
    liveId: '1320895340900847616',
    memberName: '星月',
    giftName: '蛋糕',
    quantity: 5,
    pocket: false,
    ...overrides,
  }
}

describe('liveGiftReviewStore', () => {
  it('发送前同步落盘，重建 store 后仍能恢复同一账号的待核对记录', () => {
    const dir = join(createTempDir('desktop48-gift-review-'), 'pending')
    const review = pending()
    new LiveGiftReviewStore(dir).begin('77', review)

    const file = join(dir, '77.json')
    expect(existsSync(file)).toBe(true)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, pending: review })
    // 新实例不共享任何内存状态，只靠读盘恢复；模拟应用重启。
    expect(new LiveGiftReviewStore(dir).read('77')).toEqual(review)
    expect(new LiveGiftReviewStore(dir).read('88')).toBeUndefined()
  })

  it('不同账号隔离，删除只解除目标账号且会同时清掉主文件和备份', () => {
    const dir = join(createTempDir('desktop48-gift-review-'), 'pending')
    const store = new LiveGiftReviewStore(dir)
    store.begin('77', pending())
    store.begin('88', pending({ id: 'review-2', giftName: '鲜花', pocket: true, quantity: 1 }))
    // 覆盖写会生成 .bak；解除时两份都不能残留，否则下次读取可能从备份恢复旧锁。
    store.begin('77', pending({ id: 'review-3' }))
    expect(existsSync(join(dir, '77.json.bak'))).toBe(true)

    store.clear('77')
    expect(store.read('77')).toBeUndefined()
    expect(existsSync(join(dir, '77.json'))).toBe(false)
    expect(existsSync(join(dir, '77.json.bak'))).toBe(false)
    expect(new LiveGiftReviewStore(dir).read('88')).toMatchObject({ id: 'review-2', giftName: '鲜花', pocket: true })
  })

  it('解除不存在的记录是幂等的', () => {
    const dir = join(createTempDir('desktop48-gift-review-'), 'pending')
    const store = new LiveGiftReviewStore(dir)
    expect(() => store.clear('77')).not.toThrow()
    expect(store.read('77')).toBeUndefined()
  })

  it('记录损坏时抛出错误而不是当作没有锁放行', () => {
    const dir = createTempDir('desktop48-gift-review-')
    writeFileSync(join(dir, '77.json'), JSON.stringify({ version: 99, pending: {} }))
    const store = new LiveGiftReviewStore(dir)
    expect(() => store.read('77')).toThrow('待核对记录异常')
  })

  it('房间待核对记录写 version 2，旧 version 1 直播记录仍按原格式读取', () => {
    const dir = createTempDir('desktop48-gift-review-')
    const store = new LiveGiftReviewStore(dir)
    const room: RoomGiftPendingReview = {
      id: 'room-review-1',
      createdAt: 1700000000000,
      kind: 'room',
      roomId: '1311973',
      memberName: '星河',
      giftName: '蛋糕',
      quantity: 20,
      pocket: false,
    }
    store.begin('77', room)
    expect(JSON.parse(readFileSync(join(dir, '77.json'), 'utf8'))).toEqual({ version: 2, pending: room })
    // 重启后仅凭磁盘恢复，仍能识别为房间待核对记录。
    expect(new LiveGiftReviewStore(dir).read('77')).toEqual(room)
    expect(store.read('88')).toBeUndefined()

    // 旧版直播记录（version 1 + liveId）升级后照常读取，不能被迁移逻辑误判为损坏而永久锁号。
    const legacy = pending()
    writeFileSync(join(dir, '88.json'), JSON.stringify({ version: 1, pending: legacy }))
    expect(new LiveGiftReviewStore(dir).read('88')).toEqual(legacy)
    // 房间记录缺少 roomId / kind 错误都 fail-closed。
    writeFileSync(join(dir, '99.json'), JSON.stringify({ version: 2, pending: { ...room, roomId: '' } }))
    expect(() => store.read('99')).toThrow('待核对记录异常')
  })
})
