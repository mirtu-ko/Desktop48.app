import type { LiveSource } from '@common/float-window'
import type { PocketAuthState, PocketRoomChannelState, PocketRoomPermission } from '../src/preload/ipc-contract'
import { readFileSync } from 'node:fs'
import { POCKET_DANMAKU_MAX_LENGTH } from '@common/live-danmaku'
import { ElMessage } from 'element-plus'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope, ref } from 'vue'
import { useLiveDanmakuCompose } from '../src/renderer/src/composables/live/use-live-danmaku-compose'
import { expectSourceMatch, normalizeNewlines } from './helpers/source'

vi.mock('@renderer/utils/debug', () => ({ debugLog: vi.fn() }))
vi.mock('@renderer/utils/umami', () => ({ trackEvent: vi.fn() }))
vi.mock('element-plus', () => ({
  ElMessage: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() },
}))

const livePlayerSource = normalizeNewlines(readFileSync(new URL('../src/renderer/src/components/player/LivePlayer.vue', import.meta.url), 'utf8'))

const loggedInState: PocketAuthState = {
  accountId: 'acc-a',
  loggedIn: true,
  userId: '999',
  nickname: '我',
  avatar: '',
  mobileMasked: '',
  plainFallback: false,
  savedAt: 1,
}

function openPermission(overrides: Partial<PocketRoomPermission> = {}): PocketRoomPermission {
  return {
    sendText: true,
    cdTime: 10,
    roomRole: '0',
    followFlag: true,
    hasMsgBoard: true,
    ...overrides,
  }
}

function toChannelState(permission: PocketRoomPermission | null): PocketRoomChannelState {
  if (!permission)
    return { status: 'missing', message: '' }
  return {
    status: 'ok',
    meta: { channelId: 'ch-10001', serverId: 'srv-10001', ownerId: 10001, hasMsgBoard: permission.hasMsgBoard },
    permission,
    closed: permission.hasMsgBoard === false,
  }
}

const scopes: ReturnType<typeof effectScope>[] = []

function setup(options: {
  source?: LiveSource
  loggedIn?: boolean
  ownerUserId?: string
  permission?: PocketRoomPermission | null
  permissionError?: Error
  channel?: { serverId: string, channelId: string } | null
  channelError?: Error
  inspectChannel?: (channelId: string, force?: boolean) => Promise<PocketRoomChannelState>
} = {}) {
  const scope = effectScope()
  scopes.push(scope)
  const ownerUserId = ref(options.ownerUserId ?? '10001')
  const authState = ref<PocketAuthState>({ ...loggedInState, loggedIn: options.loggedIn ?? true })
  const pocketChatroomId = ref('room-1')
  const realName = ref('测试成员')
  const danmakuEnabled = ref(true)
  const liveEnded = ref(false)
  const loadFailed = ref(false)
  const isDisposed = ref(false)
  const pocketStatus = ref<'connecting' | 'connected' | 'reconnecting' | 'disconnected'>('connected')
  const sendBarrage = vi.fn(async () => {})
  const refreshDetailAfterMute = vi.fn(async () => {})
  const onCloseWindow = vi.fn()
  const resolveChannel = vi.fn(async () => {
    if (options.channelError)
      throw options.channelError
    return options.channel === undefined ? { serverId: 'srv-10001', channelId: 'ch-10001' } : options.channel
  })
  const inspectChannel = options.inspectChannel ?? vi.fn(async () => {
    if (options.permissionError)
      throw options.permissionError
    return toChannelState(options.permission === undefined ? openPermission() : options.permission)
  })
  const compose = scope.run(() => useLiveDanmakuCompose({
    source: () => options.source ?? 'user',
    ownerUserId,
    pocketChatroomId,
    realName,
    danmakuEnabled,
    liveEnded,
    loadFailed,
    isDisposed,
    pocketStatus,
    sendBarrage,
    isGiftSending: () => false,
    closeGiftPanel: vi.fn(),
    refreshDetailAfterMute,
    onCloseWindow,
    authState,
    resolveChannel,
    inspectChannel,
  }))!

  return {
    ...compose,
    danmakuEnabled,
    ownerUserId,
    authState,
    resolveChannel,
    inspectChannel,
    sendBarrage,
    refreshDetailAfterMute,
    onCloseWindow,
  }
}

async function flushMicrotasks() {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

afterEach(() => {
  for (const scope of scopes.splice(0))
    scope.stop()
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

describe('直播弹幕 / 成员房间禁言判定口径', () => {
  it('成员房间 sendText=false：判定被禁言', async () => {
    const state = setup({
      permission: openPermission({ sendText: false, cdTime: 30 }),
    })

    expect(await state.detectMemberRoomMute()).toBe(true)
    expect(state.roomMuted.value).toBe(true)
    expect(state.resolveChannel).toHaveBeenCalledWith('10001')
    expect(state.inspectChannel).toHaveBeenCalledWith('ch-10001')
  })

  it('成员房间 sendText=true / 权限回包为空：按可发言处理', async () => {
    const normal = setup({ permission: openPermission() })
    expect(await normal.detectMemberRoomMute()).toBe(false)
    expect(normal.roomMuted.value).toBe(false)

    const unknown = setup({ permission: null })
    expect(await unknown.detectMemberRoomMute()).toBe(false)
    expect(unknown.roomMuted.value).toBe(false)
  })

  it('房间已关闭退到直播频道（hasMsgBoard=false）：不把直播间频道当成成员房间禁言', async () => {
    const state = setup({
      permission: openPermission({ sendText: false, hasMsgBoard: false }),
    })

    expect(await state.detectMemberRoomMute()).toBe(false)
    expect(state.roomMuted.value).toBe(false)
  })

  it('解析频道 / 拉权限失败：按未知放行，交给服务端兜底', async () => {
    const channelFail = setup({ channelError: new Error('频道解析失败') })
    expect(await channelFail.detectMemberRoomMute()).toBe(false)
    expect(channelFail.roomMuted.value).toBe(false)

    const permissionFail = setup({ permissionError: new Error('room/info 失败') })
    expect(await permissionFail.detectMemberRoomMute()).toBe(false)
    expect(permissionFail.roomMuted.value).toBe(false)

    const noChannel = setup({ channel: null })
    expect(await noChannel.detectMemberRoomMute()).toBe(false)
    expect(noChannel.inspectChannel).not.toHaveBeenCalled()
  })

  it('仅个人直播且已登录、拿到房主 userId 时才检测', async () => {
    const open = setup({ source: 'open' })
    expect(await open.detectMemberRoomMute()).toBe(false)
    expect(open.resolveChannel).not.toHaveBeenCalled()

    const guest = setup({ loggedIn: false })
    expect(await guest.detectMemberRoomMute()).toBe(false)
    expect(guest.resolveChannel).not.toHaveBeenCalled()

    const noOwner = setup({ ownerUserId: '' })
    expect(await noOwner.detectMemberRoomMute()).toBe(false)
    expect(noOwner.resolveChannel).not.toHaveBeenCalled()
  })

  it('回包期间又发起新检测：旧回包不得覆盖新状态', async () => {
    const pending: Array<(value: PocketRoomChannelState) => void> = []
    const state = setup({
      inspectChannel: () => new Promise((resolve) => { pending.push(resolve) }),
    })
    // 跳过 immediate watch 产生的一次初始调用
    await flushMicrotasks()
    pending.length = 0

    const first = state.detectMemberRoomMute()
    await flushMicrotasks()
    const second = state.detectMemberRoomMute()
    await flushMicrotasks()
    expect(pending).toHaveLength(2)

    pending[0]!(toChannelState(openPermission({ sendText: false })))
    expect(await first).toBeNull()
    expect(state.roomMuted.value).toBe(false)

    pending[1]!(toChannelState(openPermission()))
    expect(await second).toBe(false)
    expect(state.roomMuted.value).toBe(false)
  })

  it('检测在途时换号：旧账号的回包作废', async () => {
    let resolveState!: (value: PocketRoomChannelState) => void
    const state = setup({
      inspectChannel: () => new Promise((resolve) => { resolveState = resolve }),
    })
    await flushMicrotasks()

    const task = state.detectMemberRoomMute()
    await flushMicrotasks()
    state.authState.value = { ...loggedInState, accountId: 'acc-b', savedAt: 2 }
    resolveState(toChannelState(openPermission({ sendText: false })))
    expect(await task).toBeNull()
    expect(state.roomMuted.value).toBe(false)
  })
})

describe('useLiveDanmakuCompose 发送弹幕与 DISABLE_SPEAK 门控', () => {
  it('发送前复核禁言：被禁言时不调用 sendBarrage 并收起输入条', async () => {
    const state = setup({ permission: openPermission({ sendText: false }) })
    state.composing.value = true
    state.draft.value = '你好'
    await state.submitDanmaku()
    expect(state.sendBarrage).not.toHaveBeenCalled()
    expect(state.composing.value).toBe(false)
  })

  it('踢出只处理 targetId 等于本人的事件', async () => {
    const state = setup()
    await state.handleDisableSpeak({ op: 3, operatorType: 1, operatorId: '10001', targetId: '888' })
    expect(state.onCloseWindow).not.toHaveBeenCalled()

    await state.handleDisableSpeak({ op: 3, operatorType: 1, operatorId: '10001', targetId: '999' })
    expect(state.onCloseWindow).toHaveBeenCalledTimes(1)
  })

  it('禁言/拉黑带 targetId 且不是本人时忽略', async () => {
    const state = setup()
    await state.handleDisableSpeak({ op: 2, operatorType: 1, operatorId: '10001', targetId: '888' })
    expect(state.onCloseWindow).not.toHaveBeenCalled()

    await state.handleDisableSpeak({ op: 2, operatorType: 1, operatorId: '10001', targetId: '999' })
    expect(state.onCloseWindow).toHaveBeenCalledTimes(1)
  })

  it('本人被禁言后立即置 roomMuted、收起输入条并重取详情', async () => {
    const state = setup()
    state.composing.value = true
    await state.handleDisableSpeak({ op: 1, operatorType: 1, operatorId: '10001', targetId: '999' })
    expect(state.composing.value).toBe(false)
    expect(state.roomMuted.value).toBe(true)
    expect(state.refreshDetailAfterMute).toHaveBeenCalledTimes(1)
  })

  it('禁言态点击发送入口不得展开输入条，节流提示并触发复核恢复', async () => {
    const inspectChannel = vi.fn<(_channelId: string, _force?: boolean) => Promise<PocketRoomChannelState>>()
      .mockResolvedValueOnce(toChannelState(openPermission({ sendText: false })))
      .mockResolvedValue(toChannelState(openPermission({ sendText: true })))
    const state = setup({ inspectChannel })
    await flushMicrotasks()
    expect(state.roomMuted.value).toBe(true)

    state.toggleDanmakuCompose()
    state.toggleDanmakuCompose()
    expect(state.composing.value).toBe(false)
    expect(state.danmakuComposeOpen.value).toBe(false)
    expect(ElMessage.warning).toHaveBeenCalledTimes(1)
    expect(ElMessage.warning).toHaveBeenCalledWith('你已被禁言，暂时不能发送弹幕')

    await flushMicrotasks()
    expect(state.roomMuted.value).toBe(false)
    // 初始化 + 两次点击各触发一次复核，三次都走有效回包
    expect(inspectChannel).toHaveBeenCalledTimes(3)
    expect(inspectChannel).toHaveBeenNthCalledWith(3, 'ch-10001')
  })

  it('展开输入条会自动开启消息层，后续禁言到达时收起并提示', async () => {
    const inspectChannel = vi.fn<(_channelId: string, _force?: boolean) => Promise<PocketRoomChannelState>>()
      .mockResolvedValueOnce(toChannelState(openPermission({ sendText: true })))
      .mockResolvedValueOnce(toChannelState(openPermission({ sendText: false })))
    const state = setup({ inspectChannel })
    await flushMicrotasks()
    state.danmakuEnabled.value = false

    state.toggleDanmakuCompose()
    expect(state.danmakuEnabled.value).toBe(true)
    expect(state.danmakuComposeOpen.value).toBe(true)

    await flushMicrotasks()
    expect(state.composing.value).toBe(false)
    expect(state.danmakuComposeOpen.value).toBe(false)
    expect(ElMessage.warning).toHaveBeenCalledWith('你已被禁言，暂时不能发送弹幕')
  })

  it('handleDisableSpeak 置禁言后，在途旧检测回包不得把 roomMuted 写回 false', async () => {
    const pending: Array<(value: PocketRoomChannelState) => void> = []
    const state = setup({
      inspectChannel: () => new Promise((resolve) => { pending.push(resolve) }),
    })
    await flushMicrotasks()
    pending.length = 0

    const inflight = state.detectMemberRoomMute()
    await flushMicrotasks()
    expect(pending).toHaveLength(1)

    await state.handleDisableSpeak({ op: 1, operatorType: 1, operatorId: '10001', targetId: '999' })
    expect(state.roomMuted.value).toBe(true)

    pending[0]!(toChannelState(openPermission({ sendText: true })))
    expect(await inflight).toBeNull()
    expect(state.roomMuted.value).toBe(true)
  })

  it('prefillDanmakuCompose 正常填入草稿、开启隐藏消息层并按长度上限截断，禁言态拦截', async () => {
    const state = setup()
    await flushMicrotasks()
    state.danmakuEnabled.value = false

    const overlong = '字'.repeat(POCKET_DANMAKU_MAX_LENGTH + 15)
    state.prefillDanmakuCompose(`  ${overlong}  `)
    expect(state.danmakuEnabled.value).toBe(true)
    expect(state.composing.value).toBe(true)
    expect(state.draft.value).toHaveLength(POCKET_DANMAKU_MAX_LENGTH)

    const mutedState = setup({ permission: openPermission({ sendText: false }) })
    await flushMicrotasks()
    mutedState.prefillDanmakuCompose('跟发')
    expect(mutedState.composing.value).toBe(false)
    expect(mutedState.draft.value).toBe('')
    expect(ElMessage.warning).toHaveBeenCalledWith('你已被禁言，暂时不能发送弹幕')
  })

  it('发送入口模板保持可见并标出禁言态', () => {
    const button = livePlayerSource.match(/<button\s+v-if="canSendDanmaku"[\s\S]*?<\/button>/)?.[0] ?? ''
    expect(button).toContain('\'is-disabled\': roomMuted')
    expect(button).toContain(':aria-disabled="roomMuted || undefined"')
    expect(button).toContain('你已被禁言，暂时不能发送弹幕')
    expectSourceMatch(livePlayerSource, /\.danmaku-send-toggle \{[\s\S]*?&\.is-disabled/)
  })
})
