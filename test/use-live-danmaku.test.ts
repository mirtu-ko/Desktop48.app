import type { LiveDanmaku } from '../src/common/live-danmaku'
import type { PocketChatSessionOptions } from '../src/renderer/src/services/pocket-chatroom'
import type { PocketChatMessage, PocketCohostUser } from '../src/renderer/src/utils/pocket-chat-message'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import { LIVE_DANMAKU_MAX_ITEMS } from '../src/renderer/src/composables/use-danmaku-overlay'
import { useLiveDanmaku } from '../src/renderer/src/composables/use-live-danmaku'
import { pocketAuthState, refreshPocketAuthState } from '../src/renderer/src/stores/pocket-auth'

// Node 环境没有可挂载 DOM，mock 只为断言有没有提示
const { warningMock } = vi.hoisted(() => ({ warningMock: vi.fn() }))
vi.mock('element-plus', () => ({ ElMessage: { warning: warningMock } }))
vi.mock('@renderer/utils/debug', () => ({ debugLog: vi.fn(), perfLog: vi.fn() }))

/**
 * 口袋聊天室 service 打桩：真实实现要经 IPC 建 TCP 会话，用例只关心
 * 「会话回调交回消息」与「发送回执 uuid」两段契约。
 */
const { pocketStub } = vi.hoisted(() => ({
  pocketStub: {
    /** 每次建会话时的 onMessage 回调 */
    handlers: [] as Array<(message: PocketChatMessage) => void>,
    statuses: [] as Array<NonNullable<PocketChatSessionOptions['onStatus']>>,
    /** 发送回执：默认沿用同一 ID，用例可改 */
    send: vi.fn(async (): Promise<{ uuid: string, time: number }> => ({ uuid: 'sent-1', time: 0 })),
  },
}))
vi.mock('@renderer/services/pocket-chatroom', () => ({
  connectPocketChatroom: (options: PocketChatSessionOptions) => {
    pocketStub.handlers.push(options.onMessage)
    if (options.onStatus)
      pocketStub.statuses.push(options.onStatus)
  },
  disconnectPocketChatroom: () => {},
  sendPocketBarrage: pocketStub.send,
}))

/** 主进程下发的批次（与 preload 的 DanmakuBatch 同形，独立定义便于断言） */
interface Batch {
  roomId: number
  items: LiveDanmaku[]
}

type BatchHandler = (batch: Batch) => void

/** 假 mainAPI：订阅、起停与握手回包都留痕，供断言 */
function createMainApi() {
  const handlers = new Set<BatchHandler>()
  const started: number[] = []
  const stopped: number[] = []
  let resolveHandshake: (ok: boolean) => void = () => {}

  return {
    started,
    stopped,
    handlerCount: () => handlers.size,
    /** 握手结果（真实链路是三个网络请求） */
    finishHandshake: (ok: boolean) => resolveHandshake(ok),
    /** 模拟主进程推送批次 */
    emit: (batch: Batch) => {
      for (const handler of [...handlers])
        handler(batch)
    },
    mainAPI: {
      danmakuBatch(callback: BatchHandler) {
        handlers.add(callback)
        return () => handlers.delete(callback)
      },
      danmakuStart(roomId: number) {
        started.push(roomId)
        return new Promise<boolean>((resolve) => {
          resolveHandshake = resolve
        })
      },
      danmakuStop(roomId: number) {
        stopped.push(roomId)
        return Promise.resolve()
      },
    },
  }
}

function setup(options: { roomId?: number, pocketRoomId?: string, liveId?: string, enabled?: boolean } = {}) {
  const roomId = ref(options.roomId)
  const pocketRoomId = ref(options.pocketRoomId)
  const enabled = ref(options.enabled ?? true)

  const api = createMainApi()
  vi.stubGlobal('window', {
    mainAPI: {
      ...api.mainAPI,
      // 登录态 store 启动会拉快照：返回预设身份，别被覆盖成未登录
      pocketGetAuthState: async () => ({ ...pocketAuthState.value }),
    },
  })

  const onAnnouncement = vi.fn()
  const onPocketReconnected = vi.fn()
  const onCohost = vi.fn()
  const onGiftEffect = vi.fn()
  const onEntryEffect = vi.fn()
  const scope = effectScope()
  const danmaku = scope.run(() => useLiveDanmaku({
    onAnnouncement,
    onPocketReconnected,
    onCohost,
    onGiftEffect,
    onEntryEffect,
    roomId: () => roomId.value,
    pocketRoomId: () => pocketRoomId.value,
    liveId: () => options.liveId ?? '',
    enabled: () => enabled.value,
  }))!

  return {
    roomId,
    pocketRoomId,
    enabled,
    onAnnouncement,
    onPocketReconnected,
    onCohost,
    onGiftEffect,
    onEntryEffect,
    danmakuItems: danmaku.danmakuItems,
    sendBarrage: danmaku.sendBarrage,
    setTrimAllowed: danmaku.setTrimAllowed,
    api,
    stop: () => scope.stop(),
  }
}

/** 让已排队的 await 链跑完（不推进假时钟，免触发回收节拍） */
async function flushMicrotasks() {
  await Promise.resolve()
  await Promise.resolve()
}

describe('useLiveDanmaku / 订阅生命周期', () => {
  beforeEach(() => {
    // Date 与 setInterval 都要 fake：投放/回收时刻取 Date.now()，节拍走 useIntervalFn
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    warningMock.mockClear()
  })

  it('房间号有效且开启时立即订阅并起停主进程会话', () => {
    const { api } = setup({ roomId: 391199 })

    expect(api.started).toEqual([391199])
    expect(api.stopped).toEqual([])
    expect(api.handlerCount()).toBe(1)
  })

  it('没有对应房间（个人直播）时不订阅', () => {
    const { api } = setup({ roomId: undefined })

    expect(api.started).toEqual([])
    expect(api.handlerCount()).toBe(0)
  })

  it('初始就关闭时不订阅', () => {
    const { api } = setup({ roomId: 48, enabled: false })

    expect(api.started).toEqual([])
    expect(api.handlerCount()).toBe(0)
  })

  it('关闭开关：退订并通知主进程停会话', async () => {
    const { enabled, api } = setup({ roomId: 48 })

    enabled.value = false
    await nextTick()

    expect(api.stopped).toEqual([48])
    expect(api.handlerCount()).toBe(0)
  })

  it('重新打开开关：重新订阅', async () => {
    const { enabled, api } = setup({ roomId: 48, enabled: false })

    enabled.value = true
    await nextTick()

    expect(api.started).toEqual([48])
    expect(api.handlerCount()).toBe(1)
  })

  it('换房间：先停旧会话再起新会话', async () => {
    const { roomId, api } = setup({ roomId: 48 })

    roomId.value = 383045
    await nextTick()

    expect(api.stopped).toEqual([48])
    expect(api.started).toEqual([48, 383045])
  })

  it('账号指纹变化（accountId）会重建口袋聊天室订阅', async () => {
    const previousAuth = { ...pocketAuthState.value }
    const roomId = ref(48)
    const pocketRoomId = ref('room-9')
    const enabled = ref(true)
    const api = createMainApi()
    vi.stubGlobal('window', {
      mainAPI: {
        ...api.mainAPI,
        pocketGetAuthState: async () => ({ ...pocketAuthState.value }),
      },
    })
    pocketAuthState.value = {
      ...previousAuth,
      loggedIn: true,
      accountId: 'acc-a',
      userId: '711741',
      nickname: '我',
      savedAt: 1,
    }
    // 先推成已初始化，避免构造时异步快照晚到又把 accountId 翻回旧值
    await refreshPocketAuthState()
    const scope = effectScope()
    try {
      scope.run(() => useLiveDanmaku({
        roomId: () => roomId.value,
        pocketRoomId: () => pocketRoomId.value,
        liveId: () => 'live-9',
        enabled: () => enabled.value,
      }))
      const before = pocketStub.handlers.length
      expect(before).toBe(1)

      // userId / savedAt 都不变，只有 accountId 变化也必须断开旧会话并重新订阅
      pocketAuthState.value = { ...pocketAuthState.value, accountId: 'acc-b' }
      await nextTick()
      await flushMicrotasks()

      expect(pocketStub.handlers.length).toBe(before + 1)
    }
    finally {
      scope.stop()
      pocketAuthState.value = previousAuth
    }
  })

  it('房间号不变时重复触发不重连（避免无谓重连）', async () => {
    const { enabled, api } = setup({ roomId: 48 })

    enabled.value = true
    await nextTick()

    expect(api.started).toEqual([48])
    expect(api.stopped).toEqual([])
  })

  it('作用域销毁：退订并通知主进程停会话', () => {
    const { api, stop } = setup({ roomId: 48 })

    stop()

    expect(api.stopped).toEqual([48])
    expect(api.handlerCount()).toBe(0)
  })

  it('非本房间的批次被丢弃（多窗口同订阅时靠它过滤）', async () => {
    const { api, danmakuItems } = setup({ roomId: 48 })
    api.finishHandshake(true)
    await flushMicrotasks()

    api.emit({ roomId: 383045, items: [{ text: '别人的', username: 'u' }] })
    vi.advanceTimersByTime(500)

    expect(danmakuItems.value).toHaveLength(0)
  })

  it('握手失败：退订并提示一次（不影响直播播放）', async () => {
    const { api, danmakuItems } = setup({ roomId: 48 })
    api.finishHandshake(false)
    await flushMicrotasks()

    expect(api.handlerCount()).toBe(0)
    expect(api.stopped).toEqual([48])
    expect(warningMock).toHaveBeenCalledTimes(1)

    // 失败后不再产出弹幕
    api.emit({ roomId: 48, items: [{ text: 'x', username: 'u' }] })
    vi.advanceTimersByTime(1000)
    expect(danmakuItems.value).toHaveLength(0)
  })

  it('握手期间关掉开关：握手成功回包后把会话还回去，不留没人收的连接', async () => {
    const { enabled, api } = setup({ roomId: 48 })

    // 主进程还没登记会话，stop 空转
    enabled.value = false
    await nextTick()
    expect(api.stopped).toEqual([48])

    api.finishHandshake(true)
    await flushMicrotasks()

    // 会话握手成功才登记，必须再补一次 stop
    expect(api.stopped).toEqual([48, 48])
    expect(api.handlerCount()).toBe(0)
    expect(warningMock).not.toHaveBeenCalled()
  })
})

describe('useLiveDanmaku / 投放节拍与回收', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('弹幕到手即投放：不额外延后，下一个节拍就出现', async () => {
    const { api, danmakuItems } = setup({ roomId: 48 })
    api.finishHandshake(true)
    await flushMicrotasks()

    api.emit({ roomId: 48, items: [{ text: 'hi', username: 'u' }] })
    vi.advanceTimersByTime(250)

    expect(danmakuItems.value).toHaveLength(1)
    expect(danmakuItems.value[0].content).toBe('hi')
  })

  it('同一批弹幕共用同一投放时刻，批内按正序排列（最新在末尾）', async () => {
    const { api, danmakuItems } = setup({ roomId: 48 })
    api.finishHandshake(true)
    await flushMicrotasks()

    api.emit({
      roomId: 48,
      items: [
        { text: '先到', username: 'u1' },
        { text: '后到', username: 'u2' },
      ],
    })
    vi.advanceTimersByTime(250)

    expect(danmakuItems.value.map(item => item.content)).toEqual(['先到', '后到'])
  })

  it('直播弹幕默认常驻不自动消失', async () => {
    const { api, danmakuItems } = setup({ roomId: 48 })
    api.finishHandshake(true)
    await flushMicrotasks()

    api.emit({ roomId: 48, items: [{ text: 'hi', username: 'u' }] })
    vi.advanceTimersByTime(250)
    expect(danmakuItems.value).toHaveLength(1)

    vi.advanceTimersByTime(60_000)
    expect(danmakuItems.value.map(item => item.content)).toEqual(['hi'])
  })

  it('setTrimAllowed 门控暂缓头部裁剪并在恢复后立即裁回常规上限', async () => {
    const { api, danmakuItems, setTrimAllowed } = setup({ roomId: 48 })
    api.finishHandshake(true)
    await flushMicrotasks()

    setTrimAllowed(false)
    api.emit({
      roomId: 48,
      items: Array.from({ length: LIVE_DANMAKU_MAX_ITEMS + 10 }, (_, index) => ({
        text: `m${index}`,
        username: 'u',
      })),
    })
    vi.advanceTimersByTime(250)
    expect(danmakuItems.value).toHaveLength(LIVE_DANMAKU_MAX_ITEMS + 10)

    setTrimAllowed(true)
    expect(danmakuItems.value).toHaveLength(LIVE_DANMAKU_MAX_ITEMS)
    expect(danmakuItems.value[0].content).toBe('m10')
    expect(danmakuItems.value[LIVE_DANMAKU_MAX_ITEMS - 1].content).toBe(`m${LIVE_DANMAKU_MAX_ITEMS + 9}`)
  })

  it('关掉再打开会清空堆叠（时间轴原点已重置，旧时刻全是错的）', async () => {
    const { enabled, api, danmakuItems } = setup({ roomId: 48 })
    api.finishHandshake(true)
    await flushMicrotasks()

    api.emit({ roomId: 48, items: [{ text: 'hi', username: 'u' }] })
    vi.advanceTimersByTime(250)
    expect(danmakuItems.value).toHaveLength(1)

    enabled.value = false
    await nextTick()

    expect(danmakuItems.value).toHaveLength(0)
  })
})

describe('useLiveDanmaku / 表情片段', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('带表情的弹幕在主进程下发后切成文本 + 表情片段（端到端）', async () => {
    const { api, danmakuItems } = setup({ roomId: 48 })
    api.finishHandshake(true)
    await flushMicrotasks()

    api.emit({
      roomId: 48,
      items: [{
        text: 'TEAM Hii[喝彩][喝彩][喝彩]',
        username: '小思念VENUS',
        emots: { '[喝彩]': { url: 'https://i0.hdslb.com/bfs/live/x.png', width: 20, height: 20 } },
      }],
    })
    vi.advanceTimersByTime(250)

    const segments = danmakuItems.value[0].segments
    expect(segments.map(segment => segment.type)).toEqual(['text', 'emote', 'emote', 'emote'])
    expect(segments[0]).toEqual({ type: 'text', text: 'TEAM Hii' })
    expect(segments[1]).toEqual({
      type: 'emote',
      text: '[喝彩]',
      url: 'https://i0.hdslb.com/bfs/live/x.png',
      width: 20,
      height: 20,
    })
  })

  it('没带 emots 的弹幕保持纯文本片段', async () => {
    const { api, danmakuItems } = setup({ roomId: 48 })
    api.finishHandshake(true)
    await flushMicrotasks()

    api.emit({ roomId: 48, items: [{ text: 'TEAM Hii[喝彩]', username: 'u' }] })
    vi.advanceTimersByTime(250)

    expect(danmakuItems.value[0].segments).toEqual([{ type: 'text', text: 'TEAM Hii[喝彩]' }])
  })
})

describe('useLiveDanmaku / 自发弹幕回推认领', () => {
  /** 每个用例自己收摊：泄漏实例会留着 watch 与节拍，后被登录态变化唤醒 */
  const stops: Array<() => void> = []

  it('公告独立送达，不进入气泡，换房后忽略旧回调', async () => {
    const { onAnnouncement, danmakuItems, pocketRoomId } = setupPocket()
    const announcement = { text: '新公告', time: 123 }
    const message = { kind: 'system', text: '', nick: '', userId: '', announcement } as const
    pocketStub.handlers[0](message)
    expect(onAnnouncement).toHaveBeenCalledWith(announcement)
    expect(danmakuItems.value).toHaveLength(0)
    pocketRoomId.value = 'room-10'
    await nextTick()
    pocketStub.handlers[0](message)
    expect(onAnnouncement).toHaveBeenCalledTimes(1)
  })

  it('多成员连麦数据独立路由到连麦榜回调，不进气泡，换房清空', async () => {
    const { onCohost, danmakuItems, pocketRoomId } = setupPocket()
    const users: PocketCohostUser[] = [
      { userId: '149356883', userName: '康楚翊', avatar: '', score: 63547 },
      { userId: '89653513', userName: '谭思慧', avatar: '', score: 53235 },
    ]
    pocketStub.handlers[0]({ kind: 'cohost', text: '', nick: '', userId: '', cohostUsers: users })
    expect(onCohost).toHaveBeenLastCalledWith(users)
    expect(danmakuItems.value).toHaveLength(0)

    pocketRoomId.value = 'room-10'
    await nextTick()
    expect(onCohost).toHaveBeenLastCalledWith([])
  })

  it('仅聊天室重连成功触发公告补拉，初连、重复通知和旧房间回调不触发', async () => {
    const { onPocketReconnected, pocketRoomId } = setupPocket()
    const status = pocketStub.statuses[0]
    status('connecting')
    status('connected')
    expect(onPocketReconnected).not.toHaveBeenCalled()
    status('reconnecting')
    status('reconnecting')
    status('connected')
    status('connected')
    expect(onPocketReconnected).toHaveBeenCalledTimes(1)
    pocketRoomId.value = 'room-10'
    await nextTick()
    status('reconnecting')
    status('connected')
    expect(onPocketReconnected).toHaveBeenCalledTimes(1)
  })

  function setupPocket() {
    const ctx = setup({ pocketRoomId: 'room-9', liveId: 'live-9' })
    stops.push(ctx.stop)
    return ctx
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    pocketStub.handlers.length = 0
    pocketStub.statuses.length = 0
    pocketStub.send.mockClear()
    pocketStub.send.mockImplementation(async () => ({ uuid: 'sent-1', time: 0 }))
    // 发送与认领都用登录态里的口袋 userId
    pocketAuthState.value = { ...pocketAuthState.value, loggedIn: true, userId: '711741', nickname: '我' }
    // 先把登录态推到「已初始化」：否则起会话时再拉一次快照，晚到的快照翻动 loggedIn
    // 触发 stop/start，会清掉在途待认领记录与投放队列。桩要覆盖全套 danmaku API——
    // 前面用例泄漏的实例仍挂着 watch，登录态一变会唤醒并 start()，缺方法成未捕获异常
    const stubApi = createMainApi()
    vi.stubGlobal('window', {
      mainAPI: {
        ...stubApi.mainAPI,
        pocketGetAuthState: async () => ({ ...pocketAuthState.value }),
      },
    })
    await refreshPocketAuthState()
  })

  afterEach(() => {
    // 先收摊再拆 window：stop() 会走 danmakuStop / disconnect，晚一步打到空桩
    while (stops.length)
      stops.pop()!()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    pocketAuthState.value = { ...pocketAuthState.value, loggedIn: false, userId: '', nickname: '' }
  })

  it('自己发的消息立刻上屏（不等 250ms 节拍或回推）并标记 isSelf', async () => {
    const { danmakuItems, sendBarrage } = setupPocket()

    await sendBarrage('666')

    expect(danmakuItems.value.map(item => item.content)).toEqual(['666'])
    expect(danmakuItems.value[0].isSelf).toBe(true)
    expect(pocketStub.send).toHaveBeenCalledWith('room-9', 'live-9', '666')
  })

  it('切换聊天室清空保留的气泡，旧房间的发送回执不会补上屏', async () => {
    const { danmakuItems, pocketRoomId, sendBarrage } = setupPocket()
    await sendBarrage('旧消息')
    vi.advanceTimersByTime(10_000)
    expect(danmakuItems.value.map(item => item.content)).toEqual(['旧消息'])

    let finishSending!: (result: { uuid: string, time: number }) => void
    pocketStub.send.mockImplementationOnce(() => new Promise((resolve) => {
      finishSending = resolve
    }))
    const sending = sendBarrage('待回执')
    pocketRoomId.value = 'room-10'
    await nextTick()
    expect(danmakuItems.value).toHaveLength(0)

    finishSending({ uuid: 'late', time: 0 })
    await sending
    vi.advanceTimersByTime(250)
    expect(danmakuItems.value).toHaveLength(0)
  })

  it('他人发的同文消息不会被认领吞掉', async () => {
    const { danmakuItems, sendBarrage } = setupPocket()
    await sendBarrage('666')
    vi.advanceTimersByTime(250)

    pocketStub.handlers[0]({ kind: 'barrage', uuid: 'other-9', text: '666', nick: '路人', userId: '999' })
    vi.advanceTimersByTime(250)

    expect(danmakuItems.value.map(item => item.content)).toEqual(['666', '666'])
  })

  it('自己的回推按消息 ID 认领，不再重复上屏', async () => {
    const { danmakuItems, sendBarrage } = setupPocket()
    await sendBarrage('666')
    vi.advanceTimersByTime(250)

    pocketStub.handlers[0]({ kind: 'barrage', uuid: 'sent-1', text: '666', nick: '我', userId: '711741' })
    vi.advanceTimersByTime(250)

    expect(danmakuItems.value).toHaveLength(1)
  })

  it('回推 ID 被服务端改写时，用 userId + 正文兜底认领', async () => {
    const { danmakuItems, sendBarrage } = setupPocket()
    await sendBarrage('666')
    vi.advanceTimersByTime(250)

    pocketStub.handlers[0]({ kind: 'barrage', uuid: 'server-77', text: '666', nick: '我', userId: '711741' })
    vi.advanceTimersByTime(250)

    expect(danmakuItems.value).toHaveLength(1)
  })

  it('回推缺 userId 时不认领（宁可重复，也不误吞）', async () => {
    const { danmakuItems, sendBarrage } = setupPocket()
    await sendBarrage('666')
    vi.advanceTimersByTime(250)

    // 归一器在身份字段缺失时给空串，这里也传空串贴合真实入参
    pocketStub.handlers[0]({ kind: 'barrage', uuid: 'other-9', text: '666', nick: '', userId: '' })
    vi.advanceTimersByTime(250)

    expect(danmakuItems.value).toHaveLength(2)
  })

  it('口袋消息携带的发送者装饰与等级一起透传到弹幕条目（徽章/榜单身份供展示层消费）', async () => {
    const { danmakuItems } = setupPocket()
    const decorations = {
      badges: ['/mediasource/badge/small/jy_1_s.png'],
      seineBadges: [],
      specialBadges: ['/backstage/2026/0810/plpuit9w411wqqe727x04gb.png'],
      fanBadge: { text: '沈馨', level: 23, img: '/backstage/2024/0918/dk6qqwacr4s09hqxyh4ag7l.png', levelColor: '7A6AE4', textColor: 'ffffff' },
      nameplates: [],
      inTop: true,
    }
    pocketStub.handlers[0]({ kind: 'barrage', uuid: 'deco-1', text: '来了', nick: '小河', userId: '711741', level: 12, decorations })
    vi.advanceTimersByTime(250)

    expect(danmakuItems.value).toHaveLength(1)
    expect(danmakuItems.value[0].level).toBe(12)
    expect(danmakuItems.value[0].decorations).toBe(decorations)
  })

  it('全屏礼物特效消息路由到 onGiftEffect 回调，礼物气泡仍照常入弹幕流', async () => {
    const { danmakuItems, onGiftEffect } = setupPocket()
    const giftEffect = {
      giftName: '皇冠',
      num: 1,
      icon: '/backstage/2023/0815/vgm7b56j7hcfa4wx7bzxm6p.png',
      zipPath: '/backstage/2023/1020/g7pccl8ymcmp5i6g194nf01.zip',
      zipMd5: '13a3a8b6bdadfde8242fbc68fda5b711',
      playTime: 7,
      acceptName: '刘诗彤',
    }
    pocketStub.handlers[0]({ kind: 'gift', uuid: 'gift-1', text: '赠送 1 × 「皇冠」🎁', nick: '再见幽兰', userId: '112345', giftEffect })
    vi.advanceTimersByTime(250)

    expect(onGiftEffect).toHaveBeenCalledTimes(1)
    expect(onGiftEffect).toHaveBeenCalledWith(giftEffect)
    expect(danmakuItems.value.map(item => item.content)).toEqual(['赠送 1 × 「皇冠」🎁'])

    // 普通礼物（无 giftEffect）只进气泡流，不触发特效回调
    pocketStub.handlers[0]({ kind: 'gift', uuid: 'gift-2', text: '赠送 1 × 「荧光棒-NII」🎁', nick: '路人', userId: '1' })
    vi.advanceTimersByTime(250)
    expect(onGiftEffect).toHaveBeenCalledTimes(1)
    expect(danmakuItems.value).toHaveLength(2)
  })

  it('进场事件透传 avatar/entry 到弹幕条目；携带特效 zip 时额外路由到 onEntryEffect', async () => {
    const { danmakuItems, onEntryEffect } = setupPocket()
    const entry = {
      id: '1308429631977492480',
      iosUrl: '/backstage/2026/0923/5zx8dvk46953q90p6nb97ca.zip',
      nameColor: '#FFE3AC',
      describeColor: '#FFE3AC',
    }
    pocketStub.handlers[0]({ kind: 'system', uuid: 'enter-1', text: '来了', nick: '零三', userId: '100', level: 7, avatar: '/avatar/a.jpg', entry })
    vi.advanceTimersByTime(250)

    expect(onEntryEffect).toHaveBeenCalledTimes(1)
    expect(onEntryEffect).toHaveBeenCalledWith(expect.objectContaining({ nick: '零三', text: '来了', avatar: '/avatar/a.jpg', entry }))
    expect(danmakuItems.value[0].avatar).toBe('/avatar/a.jpg')
    expect(danmakuItems.value[0].entry).toEqual(entry)

    // 无特效 zip 的进场事件只进气泡流，不触发 PAG 横幅回调
    pocketStub.handlers[0]({ kind: 'system', uuid: 'enter-2', text: '进入了房间', nick: '普通VIP', userId: '101', entry: {} })
    vi.advanceTimersByTime(250)
    expect(onEntryEffect).toHaveBeenCalledTimes(1)
    expect(danmakuItems.value).toHaveLength(2)
    expect(danmakuItems.value[1].entry).toEqual({})
  })
})
