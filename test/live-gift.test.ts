import type { LiveGiftOrder } from '../src/common/live-gift'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  LIVE_GIFT_LIST_URL,
  LIVE_GIFT_QUANTITY_URL,
  LIVE_GIFT_SEND_URL,
  LIVE_GIFT_STATE_URL,
  LIVE_ONE_URL,
  TOKEN_CHECK_URL,
  USER_MONEY_URL,
} from '../src/common/pocket-api-urls'
import { getLiveGiftQuantities, getLiveGifts, sendLiveGift } from '../src/main/pocket48/pocket-live-gift'

const core = vi.hoisted(() => ({
  getToken: vi.fn(() => 'token'),
  getAuthState: vi.fn(() => ({ loggedIn: true, userId: '77', savedAt: 1 })),
  postPocket: vi.fn(),
  isEnvelopeOk: (r: { status: number, success?: boolean }) => r.status === 200 && r.success !== false,
  throwAuthExpired: () => { throw new Error('登录已过期') },
  TOKEN_INVALID_STATUSES: new Set([401003]),
}))
vi.mock('../src/main/pocket48/pocket-auth-core', () => core)

const memberId = '1234567890123456789'
const gift = { giftId: 9, giftName: '蛋糕', money: '10', picPath: '/cake.png' }
const order: LiveGiftOrder = {
  liveId: '101',
  account: 'true|77|1',
  memberId,
  giftId: '9',
  name: '蛋糕',
  price: 10,
  quantity: 5,
  pocket: false,
}
const payments = () => core.postPocket.mock.calls.filter(([url]) => url === LIVE_GIFT_SEND_URL)
const responses: Record<string, unknown> = {}

beforeEach(() => {
  core.getAuthState.mockReturnValue({ loggedIn: true, userId: '77', savedAt: 1 })
  core.getToken.mockReturnValue('token')
  Object.assign(responses, {
    [LIVE_ONE_URL]: { user: { userId: memberId, userName: '星月' }, crm: 'channel', roomId: 123 },
    [TOKEN_CHECK_URL]: { userInfo: { userId: '77', userRole: 1, verification: true } },
    [USER_MONEY_URL]: { moneyTotal: '50' },
    [LIVE_GIFT_LIST_URL]: [{ typeName: '人气', giftList: [gift] }],
    [LIVE_GIFT_STATE_URL]: { receiveGiftStatus: 1 },
    [LIVE_GIFT_QUANTITY_URL]: { quantitySelectList: [{ quantity: '5' }, { quantity: 5 }, { quantity: 1000 }] },
    [LIVE_GIFT_SEND_URL]: { giftNum: 5 },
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

describe('直播礼物', () => {
  it('只展示普通礼物和有库存的背包，保留权限提示，路由不传给渲染层', async () => {
    responses[LIVE_GIFT_LIST_URL] = [
      { typeName: '人气', giftList: [
        gift,
        gift,
        { ...gift, giftId: 10, adaptUser: 1 },
        { ...gift, giftId: 11, hasSkill: 1 },
        { ...gift, giftId: 12, additionalData: 1 },
        { ...gift, giftId: 13, isPocketGift: 1, giftTotal: 0 },
        { ...gift, isPocketGift: 1, giftTotal: 3 },
      ] },
      { typeId: 888, giftList: [{ ...gift, giftId: 14 }] },
    ]
    const data = await getLiveGifts(order.liveId)
    expect(data).not.toHaveProperty('crm')
    expect(data.gifts).toHaveLength(3)
    expect(data.gifts[1].restriction).toBe('VIP 专享')
    expect(data.gifts[2]).toMatchObject({ category: '背包', price: 0, stock: 3 })
    expect(core.postPocket).toHaveBeenCalledWith(LIVE_GIFT_STATE_URL, { moduleType: 5, starIds: memberId, msgType: 1 }, 'token', undefined, expect.any(Function))
    expect(await getLiveGiftQuantities('9')).toEqual({ choices: [5], custom: false })
  })

  it.each([false, 0, '0'])('未实名（%s）可浏览，发言正常也不能送付费或背包礼物', async (verification) => {
    responses[TOKEN_CHECK_URL] = { userInfo: { userId: 77, verification, commentStatus: 99 } }
    responses[LIVE_GIFT_LIST_URL] = [{ giftList: [gift, { ...gift, isPocketGift: 1, giftTotal: 5 }] }]
    const catalog = await getLiveGifts(order.liveId)
    expect(catalog.gifts).toHaveLength(2)
    expect(catalog.verificationIssue).toContain('实名认证')
    await expect(sendLiveGift(order)).rejects.toThrow('实名认证')
    await expect(sendLiveGift({ ...order, pocket: true, price: 0 })).rejects.toThrow('实名认证')
    expect(payments()).toHaveLength(0)
  })

  it('确认前复查实名，缺少状态时不误报未实名，恢复后可重新赠送', async () => {
    expect((await getLiveGifts(order.liveId)).verificationIssue).toBe('')
    responses[TOKEN_CHECK_URL] = { userInfo: { userId: 77, commentStatus: 99 } }
    await expect(sendLiveGift(order)).rejects.toThrow('无法确认实名状态')
    responses[TOKEN_CHECK_URL] = { userId: 77, verification: false }
    await expect(sendLiveGift(order)).rejects.toThrow('实名认证')
    expect(payments()).toHaveLength(0)
    responses[TOKEN_CHECK_URL] = { user: { userId: '77', verification: '1', commentStatus: 44 } }
    responses[USER_MONEY_URL] = { moneyPay: '45', moneyFree: 5 }
    await expect(sendLiveGift(order)).resolves.toMatchObject({ status: 'sent' })
    expect(payments()).toHaveLength(1)
  })

  it('多个播放窗同时确认只发送一次，成功后可以立即再送', async () => {
    const first = sendLiveGift(order)
    await expect(sendLiveGift(order)).rejects.toThrow('重复')
    await expect(first).resolves.toMatchObject({ status: 'sent', balance: 0 })
    expect(payments()).toEqual([[LIVE_GIFT_SEND_URL, {
      acceptUserId: memberId,
      businessId: order.liveId,
      businessCode: 0,
      giftId: '9',
      giftNum: 5,
      isPocketGift: 0,
      crm: 'channel',
    }, 'token', undefined, expect.any(Function)]])
    responses[USER_MONEY_URL] = { moneyTotal: 50 }
    await expect(sendLiveGift(order)).resolves.toMatchObject({ status: 'sent' })
    expect(payments()).toHaveLength(2)
  })

  it('无 crm 时使用聊天室，背包库存不足不会改用余额', async () => {
    responses[LIVE_ONE_URL] = { user: { userId: memberId, userName: '星月' }, chatroomId: '321', liveType: 5 }
    responses[LIVE_GIFT_LIST_URL] = [{ giftList: [{ ...gift, isPocketGift: 1, giftTotal: 3 }] }]
    responses[LIVE_GIFT_QUANTITY_URL] = { isCustomQuantity: 1 }
    const pocket = { ...order, pocket: true, price: 0 }
    await expect(sendLiveGift(pocket)).rejects.toThrow('库存不足')
    expect(payments()).toHaveLength(0)
    await sendLiveGift({ ...pocket, quantity: 3 })
    expect(payments()[0][1]).toMatchObject({ sendToRoomId: '321', businessCode: 7, isPocketGift: 1, giftNum: 3 })
    expect(payments()[0][1]).not.toHaveProperty('crm')
  })

  it.each([
    [TOKEN_CHECK_URL, { userInfo: { userId: '88' } }, '账号'],
    [TOKEN_CHECK_URL, { userInfo: { verification: true } }, '账号'],
    [USER_MONEY_URL, { moneyTotal: 49 }, '鸡腿不足'],
    [USER_MONEY_URL, { moneyTotal: '49.999999999999999' }, '余额'],
    [USER_MONEY_URL, { moneyPay: '49.99', moneyFree: '0.009999999999999' }, '余额'],
    [USER_MONEY_URL, {}, '余额'],
    [USER_MONEY_URL, { moneyPay: 80 }, '余额'],
    [USER_MONEY_URL, { moneyTotal: 0, moneyPay: 80, moneyFree: 0 }, '鸡腿不足'],
    [USER_MONEY_URL, new Error('查询失败'), '查询失败'],
    [LIVE_GIFT_STATE_URL, { receiveGiftStatus: 0, receiveGiftTips: '暂停收礼' }, '暂停收礼'],
    [LIVE_GIFT_STATE_URL, { receiveGiftStatus: [1] }, '暂不能收礼'],
    [LIVE_ONE_URL, { review: true }, '直播已结束'],
    [LIVE_GIFT_LIST_URL, [{ giftList: [{ ...gift, money: 11 }] }], '已变化'],
    [LIVE_GIFT_LIST_URL, [{ giftList: [{ ...gift, adaptUser: 2 }] }], '卡用户'],
    [LIVE_GIFT_QUANTITY_URL, { quantitySelectList: [{ quantity: 1 }] }, '可赠送'],
  ] as const)('复核失败不发送 %s %j', async (url, content, message) => {
    responses[url] = content
    await expect(sendLiveGift(order)).rejects.toThrow(message)
    expect(payments()).toHaveLength(0)
  })

  it('校验账号、主播与数量', async () => {
    await expect(sendLiveGift({ ...order, account: 'other' })).rejects.toThrow('账号')
    await expect(sendLiveGift({ ...order, memberId: '78' })).rejects.toThrow('成员')
    for (const quantity of [0, 1.1, 1000, Number.NaN])
      await expect(sendLiveGift({ ...order, quantity })).rejects.toThrow('整数')
    const pending = sendLiveGift(order)
    core.getToken.mockReturnValue('other')
    await expect(pending).rejects.toThrow('登录状态')
    expect(payments()).toHaveLength(0)
  })

  it.each([
    new Error('超时'),
    {},
    { giftNum: 1 },
    { money: 0 },
    { giftNum: 5, giftId: 10 },
    { giftNum: 5, acceptUserId: '22' },
    { giftNum: 5, businessId: '999' },
    { giftNum: 5, isPocketGift: 1 },
    { giftNum: 5, money: -1 },
  ])('回执不明时即使余额减少也不推断成功，不自动重送 %j', async (receipt) => {
    responses[LIVE_GIFT_SEND_URL] = receipt
    await expect(sendLiveGift(order)).resolves.toEqual({ status: 'uncertain', balance: 0 })
    expect(payments()).toHaveLength(1)
  })

  it.each([
    { status: '408', success: false },
    { status: 200, success: 'false', content: { giftNum: 5 } },
    { status: 400, success: false, content: { giftNum: 5 } },
  ])('异常响应只刷新余额，保持结果未知 %j', async (envelope) => {
    const original = core.postPocket.getMockImplementation()!
    core.postPocket.mockImplementation((url: string) => url === LIVE_GIFT_SEND_URL ? Promise.resolve(envelope) : original(url))
    await expect(sendLiveGift(order)).resolves.toEqual({ status: 'uncertain', balance: 50 })
    expect(core.postPocket.mock.calls.filter(([url]) => url === USER_MONEY_URL)).toHaveLength(2)
    expect(payments()).toHaveLength(1)
  })

  it('数字金额在解析阶段防止向上舍入，异常钱包状态禁止发送', async () => {
    const original = core.postPocket.getMockImplementation()!
    let raw = '{"status":200,"content":{"moneyTotal":49.999999999999999}}'
    core.postPocket.mockImplementation(async (url: string, _body, _token, _options, reviver) =>
      url === USER_MONEY_URL ? JSON.parse(raw, reviver) : original(url))
    await expect(sendLiveGift(order)).rejects.toThrow('余额')
    raw = '{"status":200,"success":"false","content":{"moneyTotal":51}}'
    await expect(sendLiveGift(order)).rejects.toThrow('余额')
    expect(payments()).toHaveLength(0)
  })

  it.each([null, {}, { quantitySelectList: 'broken' }, { quantitySelectList: [] }, { isCustomQuantity: [1] }])('数量规则不可用时不默认送 1 个 %j', async (content) => {
    responses[LIVE_GIFT_QUANTITY_URL] = content
    await expect(getLiveGiftQuantities('9')).rejects.toThrow('数量')
    await expect(sendLiveGift({ ...order, quantity: 1 })).rejects.toThrow('数量')
    expect(payments()).toHaveLength(0)
  })

  it('小数余额可正常浏览，不能向上取整放行', async () => {
    responses[USER_MONEY_URL] = { moneyPay: 12.5, moneyFree: 3, moneyTotal: 15.5 }
    expect((await getLiveGifts(order.liveId)).balance).toBe(15.5)
    responses[USER_MONEY_URL] = { moneyPay: '46.99', moneyFree: '3' }
    await expect(sendLiveGift(order)).rejects.toThrow('鸡腿不足')
    responses[USER_MONEY_URL] = { moneyTotal: -1, moneyPay: 50, moneyFree: 50 }
    await expect(sendLiveGift(order)).rejects.toThrow('余额')
    expect(payments()).toHaveLength(0)
  })

  it('超时后允许用户立即重新确认同一笔，不自动重送', async () => {
    responses[LIVE_GIFT_SEND_URL] = new Error('超时')
    await expect(sendLiveGift(order)).resolves.toEqual({ status: 'uncertain', balance: 0 })
    expect(payments()).toHaveLength(1)
    responses[USER_MONEY_URL] = { moneyTotal: 50 }
    responses[LIVE_GIFT_SEND_URL] = { giftNum: 5 }
    await expect(sendLiveGift(order)).resolves.toEqual({ status: 'sent', balance: 0 })
    expect(payments()).toHaveLength(2)
  })

  it('同一付款人重新登录不能并发提交，请求结束后不再限制，也不读取旧账号余额', async () => {
    const original = core.postPocket.getMockImplementation()!
    let release!: () => void
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    let started!: () => void
    const posted = new Promise<void>((resolve) => {
      started = resolve
    })
    core.postPocket.mockImplementation(async (url: string) => {
      if (url !== LIVE_GIFT_SEND_URL)
        return original(url)
      started()
      await wait
      throw new Error('超时')
    })
    const first = sendLiveGift(order)
    await posted
    core.getToken.mockReturnValue('new')
    core.getAuthState.mockReturnValue({ loggedIn: true, userId: '77', savedAt: 2 })
    const retry = { ...order, account: 'true|77|2' }
    await expect(sendLiveGift(retry)).rejects.toThrow('重复')
    release()
    await expect(first).resolves.toEqual({ status: 'uncertain', balance: undefined })
    expect(core.postPocket.mock.calls.filter(([url]) => url === USER_MONEY_URL)).toHaveLength(1)
    expect(payments()).toHaveLength(1)
    core.postPocket.mockImplementation(original)
    await expect(sendLiveGift(retry)).resolves.toMatchObject({ status: 'sent' })
    expect(payments()).toHaveLength(2)
  })

  it.each([
    [{ giftNum: 5 }, 'sent'],
    [new Error('超时'), 'uncertain'],
  ])('刷新余额失败时仍按送礼回执显示结果 %j', async (receipt, status) => {
    responses[LIVE_GIFT_SEND_URL] = receipt
    const original = core.postPocket.getMockImplementation()!
    core.postPocket.mockImplementation(async (url: string) => {
      if (url === USER_MONEY_URL && payments().length)
        throw new Error('网络异常')
      return original(url)
    })
    await expect(sendLiveGift(order)).resolves.toEqual({ status, balance: undefined })
    expect(payments()).toHaveLength(1)
  })

  it('明确拒绝时直接显示失败原因，不自动重试', async () => {
    const original = core.postPocket.getMockImplementation()!
    core.postPocket.mockImplementation(async (url: string) => url === LIVE_GIFT_SEND_URL
      ? { status: 403, success: false, message: '当前不可赠送' }
      : original(url))
    await expect(sendLiveGift(order)).rejects.toThrow('当前不可赠送')
    expect(payments()).toHaveLength(1)
  })
})
