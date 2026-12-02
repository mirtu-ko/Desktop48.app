import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getFanpaiCosts, minCostFor, submitFanpaiQuestion } from '../src/main/pocket48/pocket-fanpai-api'

const core = vi.hoisted(() => ({
  getToken: vi.fn(),
  postPocket: vi.fn(),
  isEnvelopeOk: (result: { status?: number, success?: boolean }) => result.status === 200 && result.success !== false,
  throwAuthExpired: vi.fn(() => {
    throw new Error('登录已过期')
  }),
  TOKEN_INVALID_STATUSES: new Set([401003]),
}))

vi.mock('../src/main/pocket48/pocket-auth-core', () => core)

const COST_URL = 'https://pocketapi.48.cn/idolanswer/api/idolanswer/v2/custom/index'
const QUESTION_URL = 'https://pocketapi.48.cn/idolanswer/api/idolanswer/v1/user/question'
const MONEY_URL = 'https://pocketapi.48.cn/user/api/v1/user/money'

const priceRow = {
  answerType: 1,
  baseCost: 10,
  normalCost: 10,
  privateCost: 50,
  anonymityCost: 99,
  status: 1,
}

/** 按 URL 路由的 postPocket 桩：价格表 / 钱包 / 提问各回各的 */
function routePost(handlers: {
  costs?: (body: Record<string, unknown>) => unknown
  money?: () => unknown
  question?: (body: Record<string, unknown>) => unknown
}) {
  core.postPocket.mockImplementation(async (url: string, body: Record<string, unknown>) => {
    if (url === COST_URL)
      return handlers.costs?.(body) ?? { status: 200, success: true, content: { customs: [priceRow] } }
    if (url === MONEY_URL)
      return handlers.money?.() ?? { status: 200, success: true, content: { moneyTotal: 1000 } }
    if (url === QUESTION_URL)
      return handlers.question?.(body) ?? { status: 200, success: true, content: { totalMoney: 900 } }
    throw new Error(`未预期的请求：${url}`)
  })
}

function callUrls() {
  return core.postPocket.mock.calls.map(call => call[0] as string)
}

beforeEach(() => {
  vi.clearAllMocks()
  core.getToken.mockReturnValue('test-session')
})

describe('getFanpaiCosts', () => {
  it('解析 customs 并按 answerType 过滤非法档位', async () => {
    routePost({
      costs: () => ({
        status: 200,
        success: true,
        content: {
          customs: [
            priceRow,
            { answerType: 2, normalCost: '20', privateCost: 60, anonymityCost: 120 },
            { answerType: 9, normalCost: 1 },
          ],
        },
      }),
    })
    const costs = await getFanpaiCosts('123')
    expect(costs).toHaveLength(2)
    expect(costs[1]).toEqual({ answerType: 2, baseCost: 0, normalCost: 20, privateCost: 60, anonymityCost: 120, status: 0 })
    expect(core.postPocket).toHaveBeenCalledWith(COST_URL, { memberId: 123 }, 'test-session')
  })

  it('兼容 content.list 字段名', async () => {
    routePost({ costs: () => ({ status: 200, success: true, content: { list: [priceRow] } }) })
    await expect(getFanpaiCosts('123')).resolves.toHaveLength(1)
  })

  it('未登录直接抛错，不打接口', async () => {
    core.getToken.mockReturnValue('')
    await expect(getFanpaiCosts('123')).rejects.toThrow('请先登录口袋48账号')
    expect(core.postPocket).not.toHaveBeenCalled()
  })
})

describe('minCostFor', () => {
  it('公开 / 私密 / 匿名各取各的字段', () => {
    expect(minCostFor(priceRow, 1)).toBe(10)
    expect(minCostFor(priceRow, 2)).toBe(50)
    expect(minCostFor(priceRow, 3)).toBe(99)
  })
})

describe('submitFanpaiQuestion 校验顺序', () => {
  const base = { memberId: '123', content: '你好', answerType: 1, type: 1, cost: 10 }

  it('空内容', async () => {
    await expect(submitFanpaiQuestion({ ...base, content: '   ' })).rejects.toThrow('内容不能为空')
  })

  it('超过 200 字', async () => {
    await expect(submitFanpaiQuestion({ ...base, content: '字'.repeat(201) })).rejects.toThrow('不能超过200字')
  })

  it('鸡腿为 0', async () => {
    await expect(submitFanpaiQuestion({ ...base, cost: 0 })).rejects.toThrow('请输入鸡腿')
  })

  it('该回答形式未开放', async () => {
    routePost({ costs: () => ({ status: 200, success: true, content: { customs: [{ ...priceRow, answerType: 2 }] } }) })
    await expect(submitFanpaiQuestion({ ...base, answerType: 1 })).rejects.toThrow('该成员暂不支持这种回答形式')
  })

  it('低于当前公开范围的最低价（私密档）', async () => {
    routePost({})
    await expect(submitFanpaiQuestion({ ...base, type: 2, cost: 49 })).rejects.toThrow('低于设定鸡腿数（最低 50）')
  })

  it('余额不足', async () => {
    routePost({ money: () => ({ status: 200, success: true, content: { moneyTotal: 5 } }) })
    await expect(submitFanpaiQuestion({ ...base, cost: 10 })).rejects.toThrow('鸡腿不足请充值')
  })

  it('钱包接口失败时跳过余额校验，不挡提问', async () => {
    routePost({ money: () => ({ status: 500, success: false, message: 'boom' }) })
    await expect(submitFanpaiQuestion({ ...base, content: '钱包挂了也要能提问' })).resolves.toEqual({ totalMoney: 900, cost: 10 })
  })

  it('同成员同内容短时重复提交被拦截，切换账号后不受影响', async () => {
    routePost({})
    await submitFanpaiQuestion({ ...base, content: '重复内容' })
    await expect(submitFanpaiQuestion({ ...base, content: '重复内容' })).rejects.toThrow('请勿重复提交')
    core.getToken.mockReturnValue('other-session')
    await expect(submitFanpaiQuestion({ ...base, content: '重复内容' })).resolves.toEqual({ totalMoney: 900, cost: 10 })
  })

  it('成功时按 Android 字段名提交，并回传 totalMoney', async () => {
    routePost({})
    const result = await submitFanpaiQuestion({ ...base, content: '今天的排练顺利吗' })
    expect(result).toEqual({ totalMoney: 900, cost: 10 })
    expect(core.postPocket).toHaveBeenCalledWith(
      QUESTION_URL,
      { type: 1, answerType: 1, content: '今天的排练顺利吗', cost: 10, memberId: 123 },
      'test-session',
    )
  })

  it('服务端失败时透出 message，且不锁防重窗口可立即重试', async () => {
    let attempt = 0
    routePost({
      question: () => {
        attempt += 1
        return attempt === 1
          ? { status: 200, success: false, message: '鸡腿不足' }
          : { status: 200, success: true, content: { totalMoney: 890 } }
      },
    })
    await expect(submitFanpaiQuestion({ ...base, content: '服务端拒绝后重试' })).rejects.toThrow('鸡腿不足')
    await expect(submitFanpaiQuestion({ ...base, content: '服务端拒绝后重试' })).resolves.toEqual({ totalMoney: 890, cost: 10 })
  })

  it('传入价格表时不再重复拉取', async () => {
    routePost({})
    await submitFanpaiQuestion({ ...base, content: '带价格表' }, [priceRow])
    expect(callUrls()).not.toContain(COST_URL)
  })
})
