import { beforeEach, describe, expect, it, vi } from 'vitest'
import { clearSpeakCache, fanpaiPermission, getFanpaiCosts, getSpeakPermission, minCostFor, speakPermission, submitFanpaiQuestion } from '../src/main/pocket48/pocket-fanpai-api'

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
const PROFILE_URL = 'https://pocketapi.48.cn/user/api/v1/user/info/reload'

const priceRow = {
  answerType: 1,
  baseCost: 10,
  normalCost: 10,
  privateCost: 50,
  anonymityCost: 99,
  status: 1,
}

/** 按 URL 路由的 postPocket 桩：价格表 / 钱包 / 发言闸门 / 提问各回各的 */
function routePost(handlers: {
  costs?: (body: Record<string, unknown>) => unknown
  money?: () => unknown
  speak?: () => unknown
  question?: (body: Record<string, unknown>) => unknown
}) {
  core.postPocket.mockImplementation(async (url: string, body: Record<string, unknown>) => {
    if (url === COST_URL)
      return handlers.costs?.(body) ?? { status: 200, success: true, content: { customs: [priceRow] } }
    if (url === MONEY_URL)
      return handlers.money?.() ?? { status: 200, success: true, content: { moneyTotal: 1000 } }
    // 默认闸门放行：commentStatus 99 = 正常可发言
    if (url === PROFILE_URL)
      return handlers.speak?.() ?? { status: 200, success: true, content: { userInfo: { commentStatus: 99, verification: true } } }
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
  // 发言闸门按 token 缓存 30 秒，跨用例必须清掉，否则上一个用例的结论会漏过来
  clearSpeakCache()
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

  it('缺少总额时用付费和免费鸡腿估算余额，保留翻牌的部分字段兼容', async () => {
    routePost({ money: () => ({ status: 200, content: { moneyPay: '4', moneyFree: '5' } }) })
    await expect(submitFanpaiQuestion({ ...base, cost: 10 })).rejects.toThrow('鸡腿不足')
    routePost({ money: () => ({ status: 200, content: { moneyPay: '10' } }) })
    await expect(submitFanpaiQuestion({ ...base, content: '只有付费余额', cost: 10 })).resolves.toMatchObject({ cost: 10 })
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

describe('speakPermission 分派表', () => {
  it('99 = 正常可发言', () => {
    expect(speakPermission(99, false)).toMatchObject({ allowed: true, reason: '', commentStatus: 99 })
  })

  it('44 未实名 → 实名提示', () => {
    const result = speakPermission(44, false)
    expect(result.allowed).toBe(false)
    expect(result.reason).toBe('realname')
    expect(result.message).toContain('实名认证')
  })

  it('44 已实名 → 禁言提示（verification 只用来分叉文案）', () => {
    const result = speakPermission(44, true)
    expect(result.allowed).toBe(false)
    expect(result.reason).toBe('muted')
    expect(result.message).toContain('禁言')
  })

  it('1 → 实名提示；0 → 先绑手机再实名', () => {
    expect(speakPermission(1, false)).toMatchObject({ allowed: false, reason: 'realname' })
    expect(speakPermission(0, false)).toMatchObject({ allowed: false, reason: 'profile' })
  })

  it('拿不到 commentStatus 时放行，交给服务端兜底', () => {
    expect(speakPermission(undefined, false)).toMatchObject({ allowed: true, reason: 'unknown', commentStatus: -1 })
  })

  it('-1 等未知状态同样放行（Android 侧是静默拒绝 + 刷新资料）', () => {
    expect(speakPermission(-1, false)).toMatchObject({ allowed: true, reason: 'unknown' })
    expect(speakPermission(7, false)).toMatchObject({ allowed: true })
  })
})

describe('fanpaiPermission（入口实名 + 提交风控）', () => {
  it('未实名即使 commentStatus 99 也拦：翻牌入口的路由拦截器只看 verification', () => {
    const result = fanpaiPermission(99, false)
    expect(result.allowed).toBe(false)
    expect(result.reason).toBe('realname')
    expect(result.message).toContain('该功能仅对实名用户开放')
  })

  it('已实名再按 commentStatus 分派', () => {
    expect(fanpaiPermission(99, true)).toMatchObject({ allowed: true, commentStatus: 99 })
    expect(fanpaiPermission(44, true)).toMatchObject({ allowed: false, reason: 'muted' })
  })

  it('拿不到资料时按未实名拦（宁可提示去实名，也不放进去被服务端拒）', () => {
    expect(fanpaiPermission(undefined, false)).toMatchObject({ allowed: false, reason: 'realname', commentStatus: -1 })
  })
})

describe('getSpeakPermission', () => {
  it('读 user/info/reload 的 commentStatus，并按 token 缓存', async () => {
    routePost({ speak: () => ({ status: 200, success: true, content: { userInfo: { commentStatus: 44, verification: false } } }) })
    await expect(getSpeakPermission()).resolves.toMatchObject({ allowed: false, reason: 'realname', commentStatus: 44 })
    await expect(getSpeakPermission()).resolves.toMatchObject({ allowed: false, reason: 'realname' })
    expect(callUrls().filter(url => url === PROFILE_URL)).toHaveLength(1)
    expect(core.postPocket).toHaveBeenCalledWith(PROFILE_URL, { from: 'appstart' }, 'test-session')
  })

  it('fresh=true 绕过缓存重新拉一次', async () => {
    let status = 44
    routePost({ speak: () => ({ status: 200, success: true, content: { userInfo: { commentStatus: status, verification: true } } }) })
    await expect(getSpeakPermission()).resolves.toMatchObject({ allowed: false, reason: 'muted' })
    status = 99
    await expect(getSpeakPermission({ fresh: true })).resolves.toMatchObject({ allowed: true })
    expect(callUrls().filter(url => url === PROFILE_URL)).toHaveLength(2)
  })

  it('兼容 content.user 字段与字符串型 commentStatus', async () => {
    routePost({ speak: () => ({ status: 200, success: true, content: { user: { commentStatus: '44', verification: 1 } } }) })
    await expect(getSpeakPermission()).resolves.toMatchObject({ allowed: false, reason: 'muted', commentStatus: 44 })
  })
})

describe('submitFanpaiQuestion 发言闸门', () => {
  const base = { memberId: '123', content: '实名了吗', answerType: 1, type: 1, cost: 10 }

  it('未实名时拒绝提交，且文案指回 App', async () => {
    routePost({ speak: () => ({ status: 200, success: true, content: { userInfo: { commentStatus: 44, verification: false } } }) })
    await expect(submitFanpaiQuestion(base)).rejects.toThrow('该功能仅对实名用户开放')
    expect(callUrls()).not.toContain(QUESTION_URL)
  })

  it('已实名的禁言账号给出禁言文案', async () => {
    routePost({ speak: () => ({ status: 200, success: true, content: { userInfo: { commentStatus: 44, verification: true } } }) })
    await expect(submitFanpaiQuestion(base)).rejects.toThrow('您已被禁言')
  })

  it('闸门拦截不占用防重窗口：连点两次都报实名，而不是「请勿重复提交」', async () => {
    routePost({ speak: () => ({ status: 200, success: true, content: { userInfo: { commentStatus: 1, verification: false } } }) })
    await expect(submitFanpaiQuestion(base)).rejects.toThrow('实名认证')
    await expect(submitFanpaiQuestion(base)).rejects.toThrow('实名认证')
  })

  it('commentStatus 99 时正常提交', async () => {
    routePost({})
    await expect(submitFanpaiQuestion(base)).resolves.toEqual({ totalMoney: 900, cost: 10 })
  })

  it('余额 / 闸门请求期间切换账号后不再用旧 token 提交提问', async () => {
    let currentToken = 'test-session'
    core.getToken.mockImplementation(() => currentToken)
    routePost({
      money: () => {
        currentToken = 'new-session'
        return { status: 200, success: true, content: { moneyTotal: 1000 } }
      },
    })
    await expect(submitFanpaiQuestion(base)).rejects.toThrow('登录状态已变更，请重试')
    expect(callUrls()).not.toContain(QUESTION_URL)
  })

  it('资料接口抖动（5xx / 网络异常）时降级放行且不缓存，token 失效仍上抛', async () => {
    routePost({ speak: () => ({ status: 500, success: false, message: 'boom' }) })
    await expect(submitFanpaiQuestion({ ...base, content: '接口抖动放行' })).resolves.toEqual({ totalMoney: 900, cost: 10 })

    // 失败未进缓存，恢复后立刻能拿到真实闸门状态
    routePost({ speak: () => ({ status: 200, success: true, content: { userInfo: { commentStatus: 44, verification: false } } }) })
    await expect(getSpeakPermission()).resolves.toMatchObject({ allowed: false, reason: 'realname' })

    clearSpeakCache()
    routePost({ speak: () => ({ status: 401003, success: false }) })
    await expect(getSpeakPermission()).rejects.toThrow('登录已过期')
  })
})
