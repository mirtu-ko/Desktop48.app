import type { GiftPendingReview, LiveGiftOrder, RoomGiftOrder } from '../src/common/live-gift'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_ROOM_GIFT_QUANTITY, ROOM_GIFT_QUANTITIES } from '../src/common/live-gift'
import {
  LIVE_GIFT_LIST_URL,
  LIVE_GIFT_SEND_URL,
  ROOM_INFO_URL,
  TOKEN_CHECK_URL,
  USER_MONEY_URL,
} from '../src/common/pocket-api-urls'
import {
  clearLiveGiftReview,
  getLiveGiftReview,
  getRoomGiftQuantities,
  getRoomGifts,
  sendLiveGift,
  sendRoomGift,
} from '../src/main/pocket48/pocket-live-gift'

const core = vi.hoisted(() => ({
  getToken: vi.fn(() => 'token'),
  getAuthState: () => ({ loggedIn: true, userId: '77', savedAt: 1 }),
  postPocket: vi.fn(),
  isEnvelopeOk: (r: { status: number, success?: boolean }) => r.status === 200 && r.success !== false,
  throwAuthExpired: () => { throw new Error('登录已过期') },
  onSessionReset: vi.fn(),
  TOKEN_INVALID_STATUSES: new Set([401003]),
  reviews: new Map<string, GiftPendingReview>(),
  failBegin: false,
  failClear: false,
}))
vi.mock('../src/main/pocket48/pocket-auth-core', () => core)
vi.mock('../src/main/pocket48/live-gift-review-store', () => ({
  liveGiftReviews: () => ({
    read: (owner: string) => core.reviews.get(owner),
    begin: (owner: string, pending: GiftPendingReview) => {
      if (core.failBegin)
        throw new Error('无法保存待核对记录')
      core.reviews.set(owner, pending)
    },
    clear: (owner: string) => {
      if (core.failClear)
        throw new Error('无法删除待核对记录')
      core.reviews.delete(owner)
    },
  }),
}))

const CHANNEL_ID = '555'
const OWNER_ID = '42'
const paidGift = { giftId: 9, giftName: '蛋糕', money: '10', picPath: '/cake.png' }
const pocketGift = { giftId: 21, giftName: '库存花', money: '0', isPocketGift: 1, giftTotal: 3, picPath: '/flower.png' }
const order: RoomGiftOrder = {
  channelId: CHANNEL_ID,
  account: 'true|77|1',
  memberId: OWNER_ID,
  giftId: '9',
  name: '蛋糕',
  price: 10,
  pocket: false,
  quantity: 1,
}
const liveOrder: LiveGiftOrder = {
  liveId: '100',
  account: order.account,
  memberId: OWNER_ID,
  giftId: '9',
  name: '蛋糕',
  price: 10,
  pocket: false,
  quantity: 1,
}
const payments = () => core.postPocket.mock.calls.filter(([url]) => url === LIVE_GIFT_SEND_URL)
const listCalls = () => core.postPocket.mock.calls.filter(([url]) => url === LIVE_GIFT_LIST_URL)
const contextCalls = () => core.postPocket.mock.calls.filter(([url]) => url === ROOM_INFO_URL)
// 发送成功后的短时防重按 Date.now 计；每个用例推进时钟，避免上一个用例的 recent 命中本用例。
let now = 1_700_000_000_000
vi.spyOn(Date, 'now').mockImplementation(() => now)
function roomInfo(patch: { channelInfo?: Record<string, unknown>, userFunction?: Record<string, unknown> } = {}) {
  return {
    channelInfo: { channelId: 555, serverId: 900, ownerId: 42, ownerName: '星河', hasMsgBoard: 1, ...patch.channelInfo },
    userFunction: { sendGift: true, ...patch.userFunction },
  }
}
const responses: Record<string, unknown> = {}

beforeEach(() => {
  core.getToken.mockReturnValue('token')
  core.reviews.clear()
  core.failBegin = false
  core.failClear = false
  Object.assign(responses, {
    [ROOM_INFO_URL]: roomInfo(),
    [TOKEN_CHECK_URL]: { userInfo: { userId: '77', vip: 0, card: 0, verification: true } },
    [USER_MONEY_URL]: { moneyTotal: '500' },
    [LIVE_GIFT_LIST_URL]: [
      { typeName: '人气', giftList: [paidGift, paidGift, { ...paidGift, giftId: 10, adaptUser: 1 }, pocketGift] },
      { typeId: 888, giftList: [{ ...paidGift, giftId: 14 }] },
    ],
    [LIVE_GIFT_SEND_URL]: { giftNum: 1 },
  })
  core.postPocket.mockReset().mockImplementation(async (url: string) => {
    const content = responses[url]
    if (url === LIVE_GIFT_SEND_URL)
      responses[USER_MONEY_URL] = { moneyPay: 0, moneyFree: 0 }
    if (content instanceof Error)
      throw content
    return { status: 200, content }
  })
})
afterEach(() => {
  now += 10_000
})

describe('房间礼物', () => {
  it('目录只按 businessCode=5 与房主 memberId 拉取，每次现读 room/info 且不回传路由', async () => {
    const data = await getRoomGifts(CHANNEL_ID)
    expect(data).toMatchObject({
      account: order.account,
      channelId: CHANNEL_ID,
      memberId: OWNER_ID,
      memberName: '星河',
      verificationIssue: '',
    })
    expect(data).not.toHaveProperty('serverId')
    expect(data).not.toHaveProperty('ownerId')
    expect(data.gifts.map(g => [g.id, g.category, g.price, g.stock, g.restriction])).toEqual([
      ['9', '人气', 10, 0, undefined],
      ['10', '人气', 10, 0, 'VIP 专享'],
      ['21', '背包', 0, 3, undefined],
    ])
    expect(core.postPocket).toHaveBeenCalledWith(ROOM_INFO_URL, { channelId: CHANNEL_ID }, 'token', undefined, expect.any(Function))
    expect(core.postPocket).toHaveBeenCalledWith(LIVE_GIFT_LIST_URL, { businessCode: 5, memberId: OWNER_ID }, 'token', undefined, expect.any(Function))
    const listBody = listCalls()[0][1] as Record<string, unknown>
    expect(listBody).not.toHaveProperty('businessId')
    expect(contextCalls()).toHaveLength(1)
    await getRoomGifts(CHANNEL_ID)
    expect(contextCalls()).toHaveLength(2)
    expect(getRoomGiftQuantities('9')).toEqual({ choices: [...ROOM_GIFT_QUANTITIES], custom: true })
    expect(() => getRoomGiftQuantities('bad')).toThrow('礼物 ID 无效')
  })

  it.each([
    ['缺少 sendGift', { userFunction: { sendGift: undefined } }, '暂时不能'],
    ['sendGift=false', { userFunction: { sendGift: false } }, '暂时不能'],
    ['sendGift 非布尔 true', { userFunction: { sendGift: 'true' } }, '暂时不能'],
    ['房间已关闭', { channelInfo: { hasMsgBoard: 0 } }, '房间已关闭'],
    ['channels 回显不一致', { channelInfo: { channelId: 556 } }, '房间已变化'],
    ['缺少房主', { channelInfo: { ownerId: 0 } }, '无法确认房主'],
    ['serverId 非法', { channelInfo: { serverId: 'abc' } }, '无法确认房主'],
  ] as const)('%s：目录与直接发送都拒绝，不写待核对也不扣费', async (_name, patch, message) => {
    responses[ROOM_INFO_URL] = roomInfo(patch as Parameters<typeof roomInfo>[0])
    await expect(getRoomGifts(CHANNEL_ID)).rejects.toThrow(message)
    await expect(sendRoomGift(order)).rejects.toThrow(message)
    expect(payments()).toHaveLength(0)
    expect(core.reviews.size).toBe(0)
    expect(listCalls()).toHaveLength(0)
  })

  it('未实名或实名状态缺失仍可浏览目录，但付费与背包礼物发送前都拒绝', async () => {
    responses[TOKEN_CHECK_URL] = { userInfo: { userId: '77', verification: false } }
    await expect(getRoomGifts(CHANNEL_ID)).resolves.toMatchObject({ gifts: expect.any(Array) })
    await expect(sendRoomGift(order)).rejects.toThrow('实名认证')
    await expect(sendRoomGift({ ...order, giftId: '21', name: '库存花', price: 0, pocket: true })).rejects.toThrow('实名认证')
    expect(payments()).toHaveLength(0)
    responses[TOKEN_CHECK_URL] = { userInfo: { userId: '77' } }
    await expect(sendRoomGift(order)).rejects.toThrow('无法确认实名状态')
    expect(payments()).toHaveLength(0)
    expect(core.reviews.size).toBe(0)
  })

  it('付费礼物按 APK GiftSendBean 全字段发送，业务码固定 5 且收礼人是房主', async () => {
    await expect(sendRoomGift(order)).resolves.toEqual({ status: 'sent', balance: 0 })
    expect(payments()).toEqual([[LIVE_GIFT_SEND_URL, {
      acceptUserId: OWNER_ID,
      businessCode: 5,
      businessId: 900,
      giftId: '9',
      giftNum: 1,
      crm: '',
      isPocketGift: 0,
      isScore: 0,
      sendToRoomId: 555,
      tpNum: '0',
    }, 'token', undefined, expect.any(Function)]])
    const body = payments()[0][1] as Record<string, unknown>
    for (const field of ['businessId', 'isPocketGift', 'isScore', 'sendToRoomId'])
      expect(typeof body[field], field).toBe('number')
    expect(typeof body.acceptUserId).toBe('string')
    expect(typeof body.giftId).toBe('string')
    expect(core.reviews.size).toBe(0)
  })

  it('18 位雪花礼物 ID 原样按字符串提交，不会因 number 精度丢失被判无效', async () => {
    const giftId = '266587487300567040'
    responses[LIVE_GIFT_LIST_URL] = [{ typeName: '热门', giftList: [{ ...paidGift, giftId }] }]
    await expect(sendRoomGift({ ...order, giftId })).resolves.toMatchObject({ status: 'sent' })
    expect(payments()).toHaveLength(1)
    expect(payments()[0][1]).toMatchObject({ giftId })
    expect((payments()[0][1] as Record<string, unknown>).giftId).toBe(giftId)
  })

  it('房间回执已知字段与订单不符时保持待核对，不误报成功', async () => {
    responses[LIVE_GIFT_SEND_URL] = {
      giftNum: 1,
      giftId: '9',
      acceptUserId: OWNER_ID,
      businessId: '901',
      businessCode: 5,
      isPocketGift: 0,
    }
    const result = await sendRoomGift(order)
    expect(result).toMatchObject({
      status: 'uncertain',
      pendingReview: { kind: 'room', roomId: CHANNEL_ID, quantity: 1 },
    })
    expect(core.reviews.get('77')).toEqual(result.status === 'uncertain' ? result.pendingReview : undefined)
    await expect(sendRoomGift(order)).rejects.toThrow('待确认')
    expect(payments()).toHaveLength(1)
  })

  it('背包礼物不依赖钱包，库存足够时发送 1 且不发付费余额预检', async () => {
    // 目录加载不等钱包；若误走付费分支会直接因该错误被拒。
    responses[USER_MONEY_URL] = new Error('钱包维护中')
    responses[LIVE_GIFT_SEND_URL] = { giftNum: 2 }
    await expect(sendRoomGift({ ...order, giftId: '21', name: '库存花', price: 0, pocket: true, quantity: 2 })).resolves.toEqual({ status: 'sent', balance: 0 })
    expect(payments()).toEqual([[LIVE_GIFT_SEND_URL, expect.objectContaining({
      giftId: '21',
      giftNum: 2,
      isPocketGift: 1,
      sendToRoomId: 555,
    }), 'token', undefined, expect.any(Function)]])
  })

  it.each([
    ['钱包查询失败', new Error('钱包维护中'), '钱包维护中'],
    ['余额结构不可确认', {}, '暂时无法确认鸡腿余额'],
    ['余额不足', { moneyTotal: '9' }, '鸡腿不足'],
  ] as const)('付费礼物严格余额预检：%s', async (_name, wallet, message) => {
    responses[USER_MONEY_URL] = wallet
    await expect(sendRoomGift(order)).rejects.toThrow(message)
    expect(payments()).toHaveLength(0)
    expect(core.reviews.size).toBe(0)
  })

  it('数量为固定档位 + 自定义，自定义上限 100；库存不足不会改用余额', async () => {
    responses[USER_MONEY_URL] = { moneyTotal: '100000' }
    for (const quantity of [0, 1.5, 101, MAX_ROOM_GIFT_QUANTITY + 1, Number.NaN])
      await expect(sendRoomGift({ ...order, quantity })).rejects.toThrow('1–100')
    responses[LIVE_GIFT_SEND_URL] = { giftNum: 21 }
    await expect(sendRoomGift({ ...order, quantity: 21 })).resolves.toMatchObject({ status: 'sent' })
    responses[LIVE_GIFT_SEND_URL] = { giftNum: 4 }
    await expect(sendRoomGift({ ...order, giftId: '21', name: '库存花', price: 0, pocket: true, quantity: 4 })).rejects.toThrow('库存不足')
    expect(payments()).toHaveLength(1)
  })

  it('房主、礼物价格、账号或登录态在发送前变化时不扣费', async () => {
    await expect(sendRoomGift({ ...order, memberId: '43' })).rejects.toThrow('成员或礼物信息已变化')
    responses[LIVE_GIFT_LIST_URL] = [{ typeName: '人气', giftList: [{ ...paidGift, money: '11' }] }]
    await expect(sendRoomGift(order)).rejects.toThrow('成员或礼物信息已变化')
    responses[LIVE_GIFT_LIST_URL] = [{ typeName: '人气', giftList: [paidGift] }]
    await expect(sendRoomGift({ ...order, account: 'other' })).rejects.toThrow('账号已切换')
    const failing = sendRoomGift(order)
    core.getToken.mockReturnValue('other-token')
    await expect(failing).rejects.toThrow('登录状态')
    expect(payments()).toHaveLength(0)
  })

  it('权限在打开面板后被收回时，发送前重新读 room/info 拒绝', async () => {
    await getRoomGifts(CHANNEL_ID)
    expect(contextCalls()).toHaveLength(1)
    responses[ROOM_INFO_URL] = roomInfo({ userFunction: { sendGift: false } })
    await expect(sendRoomGift(order)).rejects.toThrow('暂时不能')
    expect(contextCalls()).toHaveLength(2)
    expect(payments()).toHaveLength(0)
  })

  it('并发确认只发一笔；结果不明落盘后直播与房间都被同一把待核对锁拦住', async () => {
    const first = sendRoomGift(order)
    await expect(sendRoomGift(order)).rejects.toThrow('重复')
    await expect(first).resolves.toMatchObject({ status: 'sent' })
    // 上一笔成功后的余额复查返回 0；本用例继续测下一笔时恢复钱包余额。
    responses[USER_MONEY_URL] = { moneyTotal: '500' }
    responses[LIVE_GIFT_SEND_URL] = new Error('超时')
    const pending = await sendRoomGift({ ...order, quantity: 2 })
    expect(pending).toMatchObject({
      status: 'uncertain',
      pendingReview: { kind: 'room', roomId: CHANNEL_ID, memberName: '星河', giftName: '蛋糕', quantity: 2, pocket: false },
    })
    const review = pending.status === 'uncertain' ? pending.pendingReview : undefined
    expect(review).toBeDefined()
    expect(review).not.toHaveProperty('liveId')
    expect(core.reviews.get('77')).toEqual(review)
    expect(getLiveGiftReview(order.account)).toEqual(review)
    // 换数量、换礼物或改用直播下单，都必须先解除同账号的待核对记录。
    await expect(sendRoomGift({ ...order, quantity: 1 })).rejects.toThrow('待确认')
    await expect(sendLiveGift(liveOrder)).rejects.toThrow('待确认')
    expect(payments()).toHaveLength(2)
    expect(() => clearLiveGiftReview(order.account, 'wrong-id')).toThrow('待核对记录已变化')
    expect(() => getLiveGiftReview('other-account')).toThrow('账号已变化')
    expect(core.reviews.has('77')).toBe(true)
    clearLiveGiftReview(order.account, review!.id)
    expect(core.reviews.size).toBe(0)
    responses[LIVE_GIFT_SEND_URL] = { giftNum: 3 }
    responses[USER_MONEY_URL] = { moneyTotal: '500' }
    await expect(sendRoomGift({ ...order, quantity: 3 })).resolves.toEqual({ status: 'sent', balance: 0 })
    expect(payments()).toHaveLength(3)
  })

  it('明确的业务失败撤销待核对记录，落盘失败则发请求前取消', async () => {
    core.postPocket.mockImplementation(async (url: string) => {
      if (url === LIVE_GIFT_SEND_URL)
        return { status: 400, success: false, message: '礼物已下架' }
      const content = responses[url]
      if (content instanceof Error)
        throw content
      return { status: 200, content }
    })
    await expect(sendRoomGift(order)).rejects.toThrow('礼物已下架')
    expect(core.reviews.size).toBe(0)
    core.postPocket.mockImplementation(async (url: string) => {
      const content = responses[url]
      if (content instanceof Error)
        throw content
      return { status: 200, content }
    })
    core.failBegin = true
    await expect(sendRoomGift(order)).rejects.toThrow('无法保存待核对记录')
    // 业务失败的那一笔是明确拒绝、未扣费；落盘失败时不能再新增发送请求。
    expect(payments()).toHaveLength(1)
    expect(core.reviews.size).toBe(0)
  })
})
