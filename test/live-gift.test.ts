import type { LiveGiftOrder, LiveGiftPendingReview } from '../src/common/live-gift'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { giftOrderIssue } from '../src/common/live-gift'
import {
  LIVE_GIFT_LIST_URL,
  LIVE_GIFT_QUANTITY_URL,
  LIVE_GIFT_SEND_URL,
  LIVE_GIFT_STATE_URL,
  LIVE_ONE_URL,
  TOKEN_CHECK_URL,
  USER_MONEY_URL,
} from '../src/common/pocket-api-urls'
import { clearLiveGiftReview, getLiveGiftBalance, getLiveGiftQuantities, getLiveGiftReview, getLiveGifts, sendLiveGift } from '../src/main/pocket48/pocket-live-gift'

const core = vi.hoisted(() => ({
  getToken: vi.fn(() => 'token'),
  getAuthState: vi.fn(() => ({ loggedIn: true, userId: '77', savedAt: 1 })),
  postPocket: vi.fn(),
  isEnvelopeOk: (r: { status: number, success?: boolean }) => r.status === 200 && r.success !== false,
  throwAuthExpired: () => { throw new Error('登录已过期') },
  onSessionReset: vi.fn(),
  TOKEN_INVALID_STATUSES: new Set([401003]),
  reviews: new Map<string, LiveGiftPendingReview>(),
  failBegin: false,
  failClear: false,
}))
vi.mock('../src/main/pocket48/pocket-auth-core', () => core)
vi.mock('../src/main/pocket48/live-gift-review-store', () => ({
  liveGiftReviews: () => ({
    read: (owner: string) => core.reviews.get(owner),
    begin: (owner: string, pending: LiveGiftPendingReview) => {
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

const memberId = '1234567890123456789'
const gift = { giftId: 9, giftName: '蛋糕', money: '10', picPath: '/cake.png' }
const order: LiveGiftOrder = {
  liveId: '',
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
let nextLiveId = 100
beforeEach(() => {
  order.liveId = String(++nextLiveId)
  core.getToken.mockReturnValue('token')
  core.getAuthState.mockReturnValue({ loggedIn: true, userId: '77', savedAt: 1 })
  core.reviews.clear()
  core.failBegin = false
  core.failClear = false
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
    expect(await getLiveGiftBalance(order.account)).toBe(50)
    await expect(getLiveGiftBalance('other-account')).rejects.toThrow('账号已变化')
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
    responses[TOKEN_CHECK_URL] = { userInfo: { userId: '77', commentStatus: 99 } }
    await expect(sendLiveGift(order)).rejects.toThrow('无法确认实名状态')
    responses[TOKEN_CHECK_URL] = { userId: '77', verification: false }
    await expect(sendLiveGift(order)).rejects.toThrow('实名认证')
    expect(payments()).toHaveLength(0)
    responses[TOKEN_CHECK_URL] = { user: { userId: '77', verification: '1', commentStatus: 44 } }
    responses[USER_MONEY_URL] = { moneyPay: '45', moneyFree: 5 }
    await expect(sendLiveGift(order)).resolves.toMatchObject({ status: 'sent' })
    expect(payments()).toHaveLength(1)
  })

  it('同时打开的播放窗和短时间重复确认只扣一次，余额以复查为准', async () => {
    const first = sendLiveGift(order)
    await expect(sendLiveGift(order)).rejects.toThrow('重复')
    await expect(first).resolves.toEqual({ status: 'sent', balance: 0 })
    await expect(sendLiveGift(order)).rejects.toThrow('重复')
    expect(payments()).toEqual([[LIVE_GIFT_SEND_URL, {
      acceptUserId: memberId,
      businessId: order.liveId,
      businessCode: 0,
      giftId: '9',
      giftNum: 5,
      isPocketGift: 0,
      crm: 'channel',
    }, 'token', undefined, expect.any(Function)]])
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
    [TOKEN_CHECK_URL, { userInfo: { verification: true } }, '付款账号'],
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
    { giftNum: 5, businessCode: 5 },
    { giftNum: 5, isPocketGift: 1 },
    { giftNum: 5, money: -1 },
    { giftNum: 5, liveId: '999' },
  ])('无法确认回执时保留待核对锁并禁止重复提交 %j', async (receipt) => {
    responses[LIVE_GIFT_SEND_URL] = receipt
    const result = await sendLiveGift(order)
    expect(result).toMatchObject({ status: 'uncertain', pendingReview: { giftName: '蛋糕', quantity: 5, pocket: false } })
    expect(core.reviews.get('77')).toEqual(result.status === 'uncertain' ? result.pendingReview : undefined)
    await expect(sendLiveGift(order)).rejects.toThrow('重复')
    expect(payments()).toHaveLength(1)
  })

  it('完整一致的回执才确认成功，已知字段不符仍保持待核对', async () => {
    responses[LIVE_GIFT_SEND_URL] = {
      giftNum: 5,
      giftId: '9',
      acceptUserId: memberId,
      businessId: order.liveId,
      liveId: order.liveId,
      businessCode: 0,
      isPocketGift: 0,
      money: '0',
    }
    await expect(sendLiveGift(order)).resolves.toEqual({ status: 'sent', balance: 0 })
    expect(core.reviews.size).toBe(0)
    expect(payments()).toHaveLength(1)
  })

  it.each([
    { status: '408', success: false },
    { status: 200, success: 'false', content: { giftNum: 5 } },
    { status: 400, success: false, content: { giftNum: 5 } },
    { status: 422, success: false, content: { giftNum: 5 } },
  ] as const)('异常或非明确拒绝信封不误判成功或失败 %j', async (envelope) => {
    const original = core.postPocket.getMockImplementation()!
    core.postPocket.mockImplementation((url: string) => url === LIVE_GIFT_SEND_URL ? Promise.resolve(envelope) : original(url))
    const result = await sendLiveGift(order)
    expect(result).toMatchObject({ status: 'uncertain', pendingReview: { giftName: '蛋糕', quantity: 5 } })
    expect(core.reviews.get('77')).toEqual(result.status === 'uncertain' ? result.pendingReview : undefined)
    expect(payments()).toHaveLength(1)
  })

  it.each([400, 403, 404, 422])('明确的送礼拒绝（%s）撤销待核对记录并显示原因', async (status) => {
    const original = core.postPocket.getMockImplementation()!
    core.postPocket.mockImplementation((url: string) => url === LIVE_GIFT_SEND_URL
      ? Promise.resolve({ status, success: false, message: '当前不可赠送' })
      : original(url))
    await expect(sendLiveGift(order)).rejects.toThrow('当前不可赠送')
    expect(core.reviews.size).toBe(0)
    expect(payments()).toHaveLength(1)
  })

  it('送礼响应登录失效时即使带 content 也清待核对记录并触发重新登录', async () => {
    const original = core.postPocket.getMockImplementation()!
    core.postPocket.mockImplementation((url: string) => url === LIVE_GIFT_SEND_URL
      ? Promise.resolve({ status: 401003, success: false, content: { giftNum: 5 } })
      : original(url))
    await expect(sendLiveGift(order)).rejects.toThrow('登录已过期')
    expect(core.reviews.size).toBe(0)
    expect(payments()).toHaveLength(1)
  })

  it.each([null, {}, { quantitySelectList: 'broken' }, { quantitySelectList: [] }, { isCustomQuantity: [1] }])('数量规则不可用时不默认送 1 个 %j', async (content) => {
    responses[LIVE_GIFT_QUANTITY_URL] = content
    await expect(getLiveGiftQuantities('9')).rejects.toThrow('数量')
    await expect(sendLiveGift({ ...order, quantity: 1 })).rejects.toThrow('数量')
    expect(payments()).toHaveLength(0)
  })

  it('数字金额在解析阶段防止向上舍入，异常钱包信封禁止发送', async () => {
    const original = core.postPocket.getMockImplementation()!
    let raw = '{"status":200,"content":{"moneyTotal":49.999999999999999}}'
    core.postPocket.mockImplementation(async (url: string, _body, _token, _options, reviver) =>
      url === USER_MONEY_URL ? JSON.parse(raw, reviver) : original(url))
    await expect(sendLiveGift(order)).rejects.toThrow('余额')
    raw = '{"status":200,"success":"false","content":{"moneyTotal":51}}'
    await expect(sendLiveGift(order)).rejects.toThrow('余额')
    expect(payments()).toHaveLength(0)
  })

  it('小数余额可正常读取，不能向上取整放行', async () => {
    responses[USER_MONEY_URL] = { moneyPay: 12.5, moneyFree: 3, moneyTotal: 15.5 }
    await expect(getLiveGiftBalance(order.account)).resolves.toBe(15.5)
    responses[USER_MONEY_URL] = { moneyPay: '46.99', moneyFree: '3' }
    await expect(sendLiveGift(order)).rejects.toThrow('鸡腿不足')
    responses[USER_MONEY_URL] = { moneyTotal: -1, moneyPay: 50, moneyFree: 50 }
    await expect(sendLiveGift(order)).rejects.toThrow('余额')
    expect(payments()).toHaveLength(0)
  })

  it('已确认成功但余额刷新失败时仍显示成功并清除待核对记录', async () => {
    responses[LIVE_GIFT_SEND_URL] = { giftNum: 5 }
    const original = core.postPocket.getMockImplementation()!
    core.postPocket.mockImplementation(async (url: string) => {
      if (url === USER_MONEY_URL && payments().length)
        throw new Error('网络异常')
      return original(url)
    })
    await expect(sendLiveGift(order)).resolves.toEqual({ status: 'sent', balance: undefined })
    expect(core.reviews.size).toBe(0)
    expect(payments()).toHaveLength(1)
  })

  it('结果不明后即使另一进程/订单也应等待人工核对；显式解除后才能再次赠送', async () => {
    responses[LIVE_GIFT_SEND_URL] = new Error('超时')
    const first = await sendLiveGift(order)
    expect(first.status).toBe('uncertain')
    const pending = core.reviews.get('77')
    expect(pending).toBeDefined()
    // 换数量/换礼物也属于同账号的新扣费，不能绕过待核对锁。
    await expect(sendLiveGift({ ...order, quantity: 1 })).rejects.toThrow('待确认')
    await expect(sendLiveGift({ ...order, giftId: '10', name: '鲜花' })).rejects.toThrow('待确认')
    expect(payments()).toHaveLength(1)
    expect(await getLiveGiftReview(order.account)).toEqual(pending)
    // 错误的 reviewId 不能解除新记录；账号不符也不能读取或解除。
    expect(() => clearLiveGiftReview(order.account, 'wrong-id')).toThrow('待核对记录已变化')
    expect(() => getLiveGiftReview('other-account')).toThrow('账号已变化')
    expect(core.reviews.has('77')).toBe(true)
    clearLiveGiftReview(order.account, pending!.id)
    expect(core.reviews.has('77')).toBe(false)
    expect(await getLiveGiftReview(order.account)).toBeNull()
    responses[LIVE_GIFT_SEND_URL] = { giftNum: 5 }
    responses[USER_MONEY_URL] = { moneyTotal: '50' }
    await expect(sendLiveGift({ ...order, quantity: 5 })).resolves.toMatchObject({ status: 'sent' })
    expect(payments()).toHaveLength(2)
  })

  it('明确成功或业务拒绝会移除待核对记录；待核对记录删除失败时仍保留锁定', async () => {
    await expect(sendLiveGift(order)).resolves.toMatchObject({ status: 'sent' })
    expect(core.reviews.size).toBe(0)
    // 服务端成功但本地删除失败：返回已成功，记录仍保留，下一次提交必须被待核对锁拦住。
    core.failClear = true
    responses[USER_MONEY_URL] = { moneyTotal: '50' }
    await expect(sendLiveGift({ ...order, liveId: '101' })).resolves.toMatchObject({ status: 'sent' })
    expect(payments()).toHaveLength(2)
    expect(core.reviews.get('77')).toMatchObject({ liveId: '101', giftName: '蛋糕' })
    await expect(sendLiveGift({ ...order, liveId: '102' })).rejects.toThrow('待确认')
    expect(payments()).toHaveLength(2)
    core.failClear = false
    clearLiveGiftReview(order.account, core.reviews.get('77')!.id)
    // 非 5xx 的业务错误是明确未成功，发送前预写的记录要撤销。
    responses[USER_MONEY_URL] = { moneyTotal: '50' }
    core.postPocket.mockImplementation(async (url: string) => {
      if (url === LIVE_GIFT_SEND_URL)
        return { status: 400, success: false, message: '礼物已下架' }
      const content = responses[url]
      if (content instanceof Error)
        throw content
      return { status: 200, content }
    })
    await expect(sendLiveGift({ ...order, liveId: '103' })).rejects.toThrow('礼物已下架')
    expect(core.reviews.has('77')).toBe(false)
  })

  it('待核对凭据写盘失败时在发请求前取消，不产生扣费', async () => {
    core.failBegin = true
    await expect(sendLiveGift(order)).rejects.toThrow('无法保存待核对记录')
    expect(payments()).toHaveLength(0)
    expect(core.reviews.size).toBe(0)
  })

  it('钱包故障不挡礼物目录与背包送礼，付费礼物仍严格拒绝', async () => {
    responses[LIVE_GIFT_LIST_URL] = [
      { typeName: '人气', giftList: [gift] },
      { typeName: '背包', giftList: [{ ...gift, giftId: 21, giftName: '库存花', isPocketGift: 1, giftTotal: 2 }] },
    ]
    responses[USER_MONEY_URL] = new Error('钱包维护中')
    const catalog = await getLiveGifts(order.liveId)
    expect(catalog.gifts.map(g => [g.id, g.price, g.stock])).toEqual([['9', 10, 0], ['21', 0, 2]])
    // 目录加载完全不等钱包，连请求都不发。
    expect(core.postPocket.mock.calls.some(([url]) => url === USER_MONEY_URL)).toBe(false)
    await expect(getLiveGiftBalance(order.account)).resolves.toBeUndefined()
    const paid = order
    await expect(sendLiveGift(paid)).rejects.toThrow('钱包维护中')
    expect(payments()).toHaveLength(0)
    responses[LIVE_GIFT_QUANTITY_URL] = { quantitySelectList: [{ quantity: 1 }] }
    responses[LIVE_GIFT_SEND_URL] = { giftNum: 1 }
    const pocket = { ...order, giftId: '21', name: '库存花', pocket: true, price: 0, quantity: 1 }
    await expect(sendLiveGift(pocket)).resolves.toMatchObject({ status: 'sent' })
    expect(payments()).toHaveLength(1)
    expect(payments()[0][1]).toMatchObject({ giftId: '21', giftNum: 1, isPocketGift: 1 })
    expect(core.reviews.size).toBe(0)
  })

  it('钱包只返回部分余额字段时目录仍可使用，但付费礼物不把它当可用余额', async () => {
    responses[USER_MONEY_URL] = {}
    const catalog = await getLiveGifts(order.liveId)
    expect(catalog.gifts).toHaveLength(1)
    await expect(getLiveGiftBalance(order.account)).resolves.toBeUndefined()
    await expect(sendLiveGift(order)).rejects.toThrow('暂时无法确认鸡腿余额')
    expect(payments()).toHaveLength(0)
  })

  it('余额查询中仅抑制未知余额警告，仍校验数量和限制条件', () => {
    const paidGift = { id: '9', name: '蛋糕', image: '', category: '人气', price: 10, pocket: false, stock: 0 }
    const limits = { choices: [1, 5], custom: false }
    expect(giftOrderIssue(paidGift, 1, limits, undefined, { balancePending: true })).toBe('')
    expect(giftOrderIssue(paidGift, 2, limits, undefined, { balancePending: true })).toBe('请选择可赠送的数量')
    expect(giftOrderIssue(paidGift, 1, limits, undefined)).toContain('暂时无法确认鸡腿余额')
  })
})
