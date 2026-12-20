import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CONSUMPTION_CONFIG_URL, CONSUMPTION_TODAY_URL } from '../src/common/pocket-api-urls'
import {
  consumeDayKey,
  getGiftConsumeReminder,
  GIFT_CONSUME_REMINDER,
  rememberGiftConsumeReminder,
} from '../src/main/pocket48/pocket-gift-consume'

const core = vi.hoisted(() => ({
  getToken: vi.fn(() => 'token'),
  getAuthState: () => ({ loggedIn: true, userId: '77', savedAt: 1 }),
  postPocket: vi.fn(),
  isEnvelopeOk: (r: { status: number, success?: boolean }) => r.status === 200 && r.success !== false,
  throwAuthExpired: () => { throw new Error('登录已过期') },
  TOKEN_INVALID_STATUSES: new Set([401003]),
  suppressed: new Map<string, string>(),
  failSuppress: false,
}))
vi.mock('../src/main/pocket48/pocket-auth-core', () => core)
vi.mock('../src/main/pocket48/gift-consume-store', () => ({
  giftConsumeStore: () => ({
    isSuppressedToday: (owner: string, date: string) => core.suppressed.get(owner) === date,
    suppressToday: (owner: string, date: string) => {
      if (core.failSuppress)
        throw new Error('磁盘只读')
      core.suppressed.set(owner, date)
    },
  }),
}))

const ACCOUNT = 'true|77|1'
const configCalls = () => core.postPocket.mock.calls.filter(([url]) => url === CONSUMPTION_CONFIG_URL)
const todayCalls = () => core.postPocket.mock.calls.filter(([url]) => url === CONSUMPTION_TODAY_URL)
const enabledConfig = { consumptionGlobalEnabled: true, scenesConfig: { sendGift: true } }
const responses: Record<string, unknown> = {}

// 免提醒按本地自然日失效：每个用例推进 10 秒避免串日期，跨天用例额外 +1 天。
let now = new Date(2026, 11, 20, 12, 0, 0).getTime()
vi.spyOn(Date, 'now').mockImplementation(() => now)

beforeEach(() => {
  core.getToken.mockReturnValue('token')
  core.suppressed.clear()
  core.failSuppress = false
  Object.assign(responses, {
    [CONSUMPTION_CONFIG_URL]: enabledConfig,
    [CONSUMPTION_TODAY_URL]: { todayRemainder: 100 },
  })
  core.postPocket.mockReset().mockImplementation(async (url: string) => {
    const content = responses[url]
    if (content instanceof Error)
      throw content
    return { status: 200, content }
  })
})
afterEach(() => {
  now += 10_000
})

describe('送礼理性消费提醒', () => {
  it('总开关与送礼场景开启、今日仍有余量时直接放行', async () => {
    const reminder = await getGiftConsumeReminder(ACCOUNT)
    expect(reminder).toBeNull()
    expect(configCalls()).toHaveLength(1)
    expect(todayCalls()).toHaveLength(1)
    expect(configCalls()[0]!.slice(1)).toEqual([{}, 'token'])
    expect(todayCalls()[0]!.slice(1)).toEqual([{}, 'token'])
  })

  it('今日余量不大于 0 时返回 APK 同款提醒文案', async () => {
    responses[CONSUMPTION_TODAY_URL] = { todayRemainder: 0 }
    await expect(getGiftConsumeReminder(ACCOUNT)).resolves.toBe(GIFT_CONSUME_REMINDER)
    expect(GIFT_CONSUME_REMINDER).toBe('理性消费助手提醒：今日鸡腿消耗已达阈值')

    responses[CONSUMPTION_TODAY_URL] = { todayRemainder: -5 }
    await expect(getGiftConsumeReminder(ACCOUNT)).resolves.toBe(GIFT_CONSUME_REMINDER)

    responses[CONSUMPTION_TODAY_URL] = { todayRemainder: '0' }
    await expect(getGiftConsumeReminder(ACCOUNT)).resolves.toBe(GIFT_CONSUME_REMINDER)
  })

  it('今日接口返回对象但缺少 todayRemainder 时按 0 触发提醒（对齐 APK 默认值）', async () => {
    responses[CONSUMPTION_TODAY_URL] = {}
    await expect(getGiftConsumeReminder(ACCOUNT)).resolves.toBe(GIFT_CONSUME_REMINDER)
  })

  it('消费总开关关闭或送礼场景关闭时不提醒，也不请求今日额度', async () => {
    responses[CONSUMPTION_CONFIG_URL] = { consumptionGlobalEnabled: false, scenesConfig: { sendGift: true } }
    await expect(getGiftConsumeReminder(ACCOUNT)).resolves.toBeNull()
    expect(todayCalls()).toHaveLength(0)

    core.postPocket.mockClear()
    responses[CONSUMPTION_CONFIG_URL] = { consumptionGlobalEnabled: true, scenesConfig: { sendGift: false } }
    await expect(getGiftConsumeReminder(ACCOUNT)).resolves.toBeNull()
    expect(todayCalls()).toHaveLength(0)

    core.postPocket.mockClear()
    responses[CONSUMPTION_CONFIG_URL] = { consumptionGlobalEnabled: true }
    await expect(getGiftConsumeReminder(ACCOUNT)).resolves.toBeNull()
    expect(todayCalls()).toHaveLength(0)
  })

  it('配置请求失败时沿用 APK 默认值（开启）继续检查今日额度', async () => {
    responses[CONSUMPTION_CONFIG_URL] = new Error('请求超时')
    responses[CONSUMPTION_TODAY_URL] = { todayRemainder: 0 }
    await expect(getGiftConsumeReminder(ACCOUNT)).resolves.toBe(GIFT_CONSUME_REMINDER)
    expect(todayCalls()).toHaveLength(1)

    core.postPocket.mockClear()
    responses[CONSUMPTION_CONFIG_URL] = new Error('请求超时')
    responses[CONSUMPTION_TODAY_URL] = { todayRemainder: 1 }
    await expect(getGiftConsumeReminder(ACCOUNT)).resolves.toBeNull()
  })

  it('配置业务失败或内容异常时按默认开启兜底', async () => {
    core.postPocket.mockImplementation(async (url: string) => {
      if (url === CONSUMPTION_CONFIG_URL)
        return { status: 500, success: false, message: '配置服务异常', content: null }
      return { status: 200, content: { todayRemainder: 0 } }
    })
    await expect(getGiftConsumeReminder(ACCOUNT)).resolves.toBe(GIFT_CONSUME_REMINDER)
  })

  it('今日额度请求失败时放行，不因辅助接口故障阻断送礼', async () => {
    responses[CONSUMPTION_TODAY_URL] = new Error('请求超时')
    await expect(getGiftConsumeReminder(ACCOUNT)).resolves.toBeNull()

    core.postPocket.mockReset().mockImplementation(async (url: string) => {
      if (url === CONSUMPTION_CONFIG_URL)
        return { status: 200, content: enabledConfig }
      return { status: 500, success: false, message: '服务异常', content: null }
    })
    await expect(getGiftConsumeReminder(ACCOUNT)).resolves.toBeNull()
  })

  it('当天已勾选「今日不再提醒」时不再请求今日额度；跨天后重新提醒', async () => {
    responses[CONSUMPTION_TODAY_URL] = { todayRemainder: 0 }
    await expect(getGiftConsumeReminder(ACCOUNT)).resolves.toBe(GIFT_CONSUME_REMINDER)
    rememberGiftConsumeReminder(ACCOUNT)
    expect(core.suppressed.get('77')).toBe(consumeDayKey())

    core.postPocket.mockClear()
    await expect(getGiftConsumeReminder(ACCOUNT)).resolves.toBeNull()
    expect(configCalls()).toHaveLength(1)
    expect(todayCalls()).toHaveLength(0)

    // 跨到次日：旧日期不再命中，需要重新提醒。
    core.postPocket.mockClear()
    now += 24 * 60 * 60 * 1000
    await expect(getGiftConsumeReminder(ACCOUNT)).resolves.toBe(GIFT_CONSUME_REMINDER)
    expect(todayCalls()).toHaveLength(1)
  })

  it('保存今日免提醒失败不阻断赠送', () => {
    core.failSuppress = true
    expect(() => rememberGiftConsumeReminder(ACCOUNT)).not.toThrow()
    expect(core.suppressed.has('77')).toBe(false)
  })

  it('登录态失效或请求期间切换账号时抛错，不静默放行', async () => {
    core.postPocket.mockImplementationOnce(async () => {
      core.getToken.mockReturnValue('token-2')
      return { status: 200, content: enabledConfig }
    })
    await expect(getGiftConsumeReminder(ACCOUNT)).rejects.toThrow('登录状态已变化，请重试')
    core.getToken.mockReturnValue('token')

    core.postPocket.mockResolvedValueOnce({ status: 401003, success: false, message: 'token失效', content: null })
    await expect(getGiftConsumeReminder(ACCOUNT)).rejects.toThrow('登录已过期')
  })

  it('账号不匹配时拒绝检查与记录', async () => {
    await expect(getGiftConsumeReminder('true|88|1')).rejects.toThrow('账号已变化，请重新打开礼物面板')
    expect(() => rememberGiftConsumeReminder('true|88|1')).toThrow('账号已变化，请重新打开礼物面板')
    expect(core.postPocket).not.toHaveBeenCalled()
  })
})
