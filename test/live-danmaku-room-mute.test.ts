import type { PocketRoomChannelState, PocketRoomPermission } from '../src/preload/ipc-contract'
import { readFileSync } from 'node:fs'
import { parse } from '@vue/compiler-sfc'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { expectSourceContains, expectSourceMatch, normalizeNewlines } from './helpers/source'

/**
 * 直播弹幕的「成员房间禁言」检测：直播详情拿到房主 userId 后经 room-channel 解析成员大房间，
 * 再读 room/info 的 userFunction.sendText（与房间页同一判据），被禁言时限制发送弹幕。
 * 这里既验证检测函数本身的判定口径（未知 / 接口失败均放行），也从源码守住发送入口与发送时的接线。
 */

const source = normalizeNewlines(readFileSync(new URL('../src/renderer/src/components/player/LivePlayer.vue', import.meta.url), 'utf8'))
const { descriptor } = parse(source)
const script = ts.createSourceFile('LivePlayer.ts', descriptor.scriptSetup!.content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
const detectCode = script.statements
  .filter(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'detectMemberRoomMute')
  .map(statement => statement.getText(script))
  .join('\n')

interface DetectorDeps {
  ownerUserId: ReturnType<typeof ref<string>>
  pocketAuthState: ReturnType<typeof ref<any>>
  props: { source: string }
  pocketAccountKey: (state: any) => string
  resolveMemberRoomChannel: (userId: string | number) => Promise<{ serverId: string, channelId: string } | null>
  debugLog: (...args: unknown[]) => void
  mainAPI: { pocketInspectRoomChannel: (channelId: string, force?: boolean) => Promise<PocketRoomChannelState> }
}

/** 从 LivePlayer 源码摘出真实的 detectMemberRoomMute 函数，在 Node 里注入依赖运行 */
function createDetector(deps: DetectorDeps) {
  // eslint-disable-next-line no-new-func
  const factory = new Function('deps', `
    const { ref, ownerUserId, pocketAuthState, props, pocketAccountKey, resolveMemberRoomChannel, debugLog, mainAPI } = deps;
    const window = { mainAPI };
    const roomMuted = ref(false);
    let roomMuteToken = 0;
    ${ts.transpile(detectCode, { target: ts.ScriptTarget.ES2022 })}
    return { detectMemberRoomMute, roomMuted };
  `) as (deps: DetectorDeps & { ref: typeof ref }) => {
    detectMemberRoomMute: () => Promise<boolean | null>
    roomMuted: ReturnType<typeof ref<boolean>>
  }
  return factory({ ...deps, ref })
}

const loggedInState = {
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

function setup(options: {
  source?: string
  loggedIn?: boolean
  ownerUserId?: string
  permission?: PocketRoomPermission | null
  permissionError?: Error
  channel?: { serverId: string, channelId: string } | null
  channelError?: Error
} = {}) {
  const ownerUserId = ref(options.ownerUserId ?? '10001')
  const pocketAuthState = ref({ ...loggedInState, loggedIn: options.loggedIn ?? true })
  const resolveMemberRoomChannel = vi.fn(async () => {
    if (options.channelError)
      throw options.channelError
    return options.channel === undefined ? { serverId: 'srv-10001', channelId: 'ch-10001' } : options.channel
  })
  const pocketInspectRoomChannel = vi.fn(async () => {
    if (options.permissionError)
      throw options.permissionError
    return toChannelState(options.permission === undefined ? openPermission() : options.permission)
  })
  const debugLog = vi.fn()
  const detector = createDetector({
    ownerUserId,
    pocketAuthState,
    props: { source: options.source ?? 'user' },
    pocketAccountKey: state => `${state.accountId}|${state.loggedIn}|${state.savedAt}`,
    resolveMemberRoomChannel,
    debugLog,
    mainAPI: { pocketInspectRoomChannel },
  })
  return { ...detector, ownerUserId, pocketAuthState, resolveMemberRoomChannel, pocketInspectRoomChannel, debugLog }
}

async function flushMicrotasks() {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('直播弹幕 / 成员房间禁言判定口径', () => {
  it('成员房间 sendText=false：判定被禁言', async () => {
    const { detectMemberRoomMute, roomMuted, resolveMemberRoomChannel, pocketInspectRoomChannel } = setup({
      permission: openPermission({ sendText: false, cdTime: 30 }),
    })

    expect(await detectMemberRoomMute()).toBe(true)
    expect(roomMuted.value).toBe(true)
    expect(resolveMemberRoomChannel).toHaveBeenCalledWith('10001')
    expect(pocketInspectRoomChannel).toHaveBeenCalledWith('ch-10001')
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
    const { detectMemberRoomMute, roomMuted } = setup({
      permission: openPermission({ sendText: false, hasMsgBoard: false }),
    })

    expect(await detectMemberRoomMute()).toBe(false)
    expect(roomMuted.value).toBe(false)
  })

  it('解析频道 / 拉权限失败：按未知放行，交给服务端兜底', async () => {
    const channelFail = setup({ channelError: new Error('频道解析失败') })
    expect(await channelFail.detectMemberRoomMute()).toBe(false)
    expect(channelFail.roomMuted.value).toBe(false)
    expect(channelFail.debugLog).toHaveBeenCalled()

    const permissionFail = setup({ permissionError: new Error('room/info 失败') })
    expect(await permissionFail.detectMemberRoomMute()).toBe(false)
    expect(permissionFail.roomMuted.value).toBe(false)
    expect(permissionFail.debugLog).toHaveBeenCalled()

    const noChannel = setup({ channel: null })
    expect(await noChannel.detectMemberRoomMute()).toBe(false)
    expect(noChannel.pocketInspectRoomChannel).not.toHaveBeenCalled()
  })

  it('仅个人直播且已登录、拿到房主 userId 时才检测', async () => {
    const open = setup({ source: 'open' })
    expect(await open.detectMemberRoomMute()).toBe(false)
    expect(open.resolveMemberRoomChannel).not.toHaveBeenCalled()

    const guest = setup({ loggedIn: false })
    expect(await guest.detectMemberRoomMute()).toBe(false)
    expect(guest.resolveMemberRoomChannel).not.toHaveBeenCalled()

    const noOwner = setup({ ownerUserId: '' })
    expect(await noOwner.detectMemberRoomMute()).toBe(false)
    expect(noOwner.resolveMemberRoomChannel).not.toHaveBeenCalled()
  })

  it('回包期间又发起新检测 / 换号：旧回包不得覆盖新状态', async () => {
    const pending: Array<(value: PocketRoomChannelState) => void> = []
    const ownerUserId = ref('10001')
    const pocketAuthState = ref({ ...loggedInState })
    const detector = createDetector({
      ownerUserId,
      pocketAuthState,
      props: { source: 'user' },
      pocketAccountKey: state => `${state.accountId}|${state.loggedIn}|${state.savedAt}`,
      resolveMemberRoomChannel: async () => ({ serverId: 'srv-10001', channelId: 'ch-10001' }),
      debugLog: vi.fn(),
      mainAPI: {
        pocketInspectRoomChannel: () => new Promise((resolve) => { pending.push(resolve) }),
      },
    })

    const first = detector.detectMemberRoomMute()
    await flushMicrotasks()
    const second = detector.detectMemberRoomMute()
    await flushMicrotasks()
    expect(pending).toHaveLength(2)

    // 第一轮（旧令牌）先回：不得把状态写成禁言，返回值也为 null（过期）
    pending[0]!(toChannelState(openPermission({ sendText: false })))
    expect(await first).toBeNull()
    expect(detector.roomMuted.value).toBe(false)

    // 第二轮（最新）回可发言，状态保持放行
    pending[1]!(toChannelState(openPermission()))
    expect(await second).toBe(false)
    expect(detector.roomMuted.value).toBe(false)
  })

  it('检测在途时换号：旧账号的回包作废', async () => {
    let resolveState!: (value: PocketRoomChannelState) => void
    const pocketAuthState = ref({ ...loggedInState })
    const detector = createDetector({
      ownerUserId: ref('10001'),
      pocketAuthState,
      props: { source: 'user' },
      pocketAccountKey: state => `${state.accountId}|${state.loggedIn}|${state.savedAt}`,
      resolveMemberRoomChannel: async () => ({ serverId: 'srv-10001', channelId: 'ch-10001' }),
      debugLog: vi.fn(),
      mainAPI: {
        pocketInspectRoomChannel: () => new Promise((resolve) => { resolveState = resolve }),
      },
    })

    const task = detector.detectMemberRoomMute()
    await flushMicrotasks()
    pocketAuthState.value = { ...loggedInState, accountId: 'acc-b', savedAt: 2 }
    resolveState(toChannelState(openPermission({ sendText: false })))
    expect(await task).toBeNull()
    expect(detector.roomMuted.value).toBe(false)
  })
})

describe('livePlayer 发送弹幕入口与发送时的禁言拦截接线', () => {
  it('发送前复核成员房间禁言：过期或被禁言都直接返回，不调用 sendBarrage', () => {
    const submit = source.match(/async function submitDanmaku\(\)[\s\S]*?\n\}/)?.[0] ?? ''
    expect(submit).toContain('const muted = await detectMemberRoomMute()')
    expect(submit).toMatch(/if \(muted === null\)[\s\S]*?return/)
    expect(submit).toMatch(/if \(muted\) \{[\s\S]*?return/)
    expect(submit.indexOf('await detectMemberRoomMute()')).toBeLessThan(submit.indexOf('await sendBarrage(content)'))
    expectSourceContains(source, 'muted = state.status === \'ok\' && !state.closed && state.permission.sendText === false')
  })

  it('展开输入条前拦住禁言态并提示原因；检测到禁言时收起已展开输入条', () => {
    const toggle = source.match(/function toggleDanmakuCompose\(\)[\s\S]*?\n\}/)?.[0] ?? ''
    expect(toggle).toContain('if (roomMuted.value)')
    expect(toggle).toContain('notifyRoomMuted()')
    expectSourceContains(source, 'composing.value && !roomMuted.value')
    expectSourceMatch(source, /watch\(roomMuted,[\s\S]*?composing\.value = false[\s\S]*?notifyRoomMuted\(\)/)
    expectSourceContains(source, 'void detectMemberRoomMute()')
  })

  it('发送入口保持可见但标出禁言态（点击给原因），不直接消失让无解释可看', () => {
    const button = source.match(/<button\s+v-if="canSendDanmaku"[\s\S]*?<\/button>/)?.[0] ?? ''
    expect(button).toContain('\'is-disabled\': roomMuted')
    expect(button).toContain(':aria-disabled="roomMuted || undefined"')
    expect(button).toContain('你已被禁言，暂时不能发送弹幕')
    expectSourceMatch(source, /\.danmaku-send-toggle \{[\s\S]*?&\.is-disabled/)
  })
})

describe('livePlayer DISABLE_SPEAK 处理', () => {
  const handler = source.match(/async function handleDisableSpeak\(notice: PocketDisableNotice\)[\s\S]*?\n\}/)?.[0] ?? ''

  it('踢出只处理 targetId 等于本人的事件', () => {
    expect(handler).toContain('const myId = pocketAuthState.value.userId')
    expect(handler).toMatch(/notice\.op === 3\)[\s\S]*?!myId \|\| !notice\.targetId \|\| notice\.targetId !== myId[\s\S]*?return/)
  })

  it('禁言/拉黑带 targetId 且不是本人时忽略，避免误报或误关窗', () => {
    expect(handler).toMatch(/notice\.targetId && \(!myId \|\| notice\.targetId !== myId\)[\s\S]*?return/)
    expect(handler.indexOf('notice.targetId &&')).toBeGreaterThan(handler.indexOf('notice.op === 3'))
    expect(handler.indexOf('notice.targetId &&')).toBeLessThan(handler.indexOf('notice.op === 2'))
  })

  it('本人被禁言后立即置 roomMuted 并收起输入条，再重取详情', () => {
    const muteBranch = handler.slice(handler.indexOf('你已被禁言') - 200)
    expect(muteBranch).toContain('composing.value = false')
    expect(muteBranch).toContain('roomMuted.value = true')
    expect(muteBranch).toContain('session.fetchLiveDetail()')
    expect(handler.indexOf('roomMuted.value = true')).toBeLessThan(handler.indexOf('session.fetchLiveDetail()'))
  })
})
