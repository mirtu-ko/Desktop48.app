import type { FloatPlayerKind, FloatPlayerPayload, PocketRoomBatch, PocketRoomChannel, PocketRoomGate, PocketRoomPermission, PocketRoomQChatMessage, PocketServerDetail } from '@preload/ipc-contract'
import type { PocketRoomMessageView } from '../src/renderer/src/utils/pocket-room-message'
import type { RoomSnapshotRow } from '../src/renderer/src/utils/room-list-snapshot'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref, watch } from 'vue'
import { pocketAccountKey } from '../src/common/pocket-accounts'
import { setDevSmallRoomQChatPreview } from '../src/renderer/src/utils/dev-flags'
import { normalizePocketRoomMessage } from '../src/renderer/src/utils/pocket-room-message'
import { parseRoomListSnapshot, ROOM_LIST_SNAPSHOT_KEY, serializeRoomListSnapshot } from '../src/renderer/src/utils/room-list-snapshot'

/**
 * use-pocket-rooms 编排层：关注名单合并、房间遍历（过滤无房间）、左列预览、消息拉取 / 轮询 /
 * 翻历史、切人与降级、房间发言（QChat 发送 / 删除 / 实时推送）。真实接入 pocket-room-message
 * （归一）与 member-flags；仅 mock 成员目录、直播列表、口袋登录态、主进程房间接口。
 */

const { directoryMock, apisMock, authMock, roomMock, roomBatchHandlers } = vi.hoisted(() => ({
  directoryMock: {
    /** userId → 成员详情；默认查不到（降级为「口袋用户 N」） */
    find: async (_userId: number) => null as any,
    /** userId → 官方账号（officialInfo）；默认查不到 */
    findOfficial: async (_userId: number) => null as any,
  },
  apisMock: {
    lives: async (_next: string, _options?: unknown) => ({ next: '0', liveList: [] as any[] }),
  },
  authMock: {
    state: null as any,
    setLoggedIn: (value: boolean) => {
      authMock.state.value = { ...authMock.state.value, loggedIn: value }
    },
  },
  roomMock: {
    /** userId → 抛错（频道解析失败，加载时按无房间过滤）；未设置 = 全部成功 */
    channelFail: new Set<number>(),
    /** channelId → 消息失败（消息拉取失败） */
    messageFail: new Set<string>(),
    /** channelId → 「频道不存在」（房主更新/删除小房间后旧频道失效） */
    channelMissing: new Set<string>(),
  },
  /** 主进程 QChat 推送 handler（每个实例注册一个；广播给全部） */
  roomBatchHandlers: [] as Array<(batch: PocketRoomBatch) => void>,
}))

vi.mock('@renderer/stores/member-directory', () => ({
  useMemberDirectoryStore: () => ({
    findMemberByUserId: (userId: number) => directoryMock.find(userId),
    findOfficialAccount: (userId: number) => directoryMock.findOfficial(userId),
  }),
}))

vi.mock('@renderer/services/apis', () => ({
  default: {
    lives: (next: string, options?: unknown) => apisMock.lives(next, options),
  },
}))

vi.mock('@renderer/stores/pocket-auth', async () => {
  const { ref } = await import('vue')
  const state = ref({
    loggedIn: true,
    accountId: '',
    nickname: '',
    avatar: '',
    userId: '999',
    mobileMasked: '',
    plainFallback: false,
    savedAt: 0,
  })
  authMock.state = state
  return {
    pocketAuthState: state,
    pocketAuthErrorMessage: (error: Error) => error.message,
    refreshPocketAuthState: async () => state.value,
  }
})

vi.mock('@renderer/utils/debug', () => ({ debugLog: vi.fn(), perfLog: vi.fn() }))

const visibilityMock = vi.hoisted(() => ({ current: null as { value: 'visible' | 'hidden' } | null }))
vi.mock('@vueuse/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vueuse/core')>()
  const { shallowRef } = await import('vue')
  const visibility = shallowRef<'visible' | 'hidden'>('visible')
  visibilityMock.current = visibility
  return { ...actual, useDocumentVisibility: () => visibility }
})

interface LiveItem {
  liveId: string
  title: string
  ctime: string
  liveType: number
  liveMode: number
  userInfo: { userId: number, nickname: string }
}

/** 直播列表条目（只挑编排层会读的字段） */
/** 与 use-pocket-rooms 的 owner 口径一致（pocketAccountKey） */
function snapshotOwner(userId = '999'): string {
  return pocketAccountKey({ loggedIn: true, accountId: '', userId, mobileMasked: '', nickname: '', savedAt: 0 })
}

function live(liveId: string, userId: number, title = `${liveId} 的直播`): LiveItem {
  return { liveId, title, ctime: '1728000000000', liveType: 1, liveMode: 0, userInfo: { userId, nickname: `口袋昵称${userId}` } }
}

/** 房间消息（CustomMessageV2 形态；接口按 msgTime 倒序返回，最新在前） */
function roomMsg(msgIdClient: string, msgTime: number, text: string, nick = '粉丝甲') {
  return {
    msgIdServer: `srv-${msgIdClient}`,
    msgIdClient,
    msgType: 'TEXT',
    msgTime,
    bodys: text,
    extInfo: JSON.stringify({ user: { userId: 1, nickName: nick, level: 5 } }),
  }
}

/** 传输层消息（QChat 24/11 推送与发送回显同形状；ext 可带发送者资料） */
function qchatMsg(overrides: Partial<PocketRoomQChatMessage> = {}): PocketRoomQChatMessage {
  return {
    serverId: 'srv-10001',
    channelId: 'ch-10001',
    fromAccount: 'acc-1',
    fromClientType: 0,
    fromNick: '粉丝甲',
    time: 1728000010,
    type: 0,
    body: '',
    attachment: '',
    ext: '',
    msgIdClient: 'push-1',
    msgIdServer: 'push-srv-1',
    ...overrides,
  }
}

/** 带发送者资料的 ext（userId 口径见 normalizePocketRoomMessage） */
function extOf(userId: number | string, nickName: string): string {
  return JSON.stringify({ user: { userId: String(userId), nickName, level: 5 } })
}

/** 发送 ACK + 合成回显（主进程 sendRoomMessage 的返回形状；ACK 只回 ID 与时刻） */
function sendEcho(overrides: { body?: string, msgIdClient?: string, time?: number } = {}) {
  const msgIdClient = overrides.msgIdClient ?? 'mine-1'
  const time = overrides.time ?? 1728000009
  return {
    msgIdClient,
    msgIdServer: 'srv-mine-1',
    time,
    message: {
      serverId: 'srv-10001',
      channelId: 'ch-10001',
      fromAccount: 'acc-me',
      fromClientType: 0,
      fromNick: '我',
      type: 0,
      body: overrides.body ?? '我发的消息',
      attachment: '',
      ext: extOf(999, '我'),
      msgIdClient,
      msgIdServer: 'srv-mine-1',
      time,
    },
  }
}

/**
 * setup() 创建的 effectScope：afterEach 必须停掉。停不掉的实例（watch(loggedIn) → load）
 * 会在下个用例翻登录态时被唤醒，那时全局 stub 已卸载，打出 window is not defined 噪音。
 */
let activeScope: ReturnType<typeof effectScope> | null = null
/** 临时多开的 composable 实例（<KeepAlive :key> 重建后 Rooms 重挂载）：同样要停掉，理由同上 */
const extraScopes: Array<ReturnType<typeof effectScope>> = []

interface SetupOptions {
  /** 口袋账号关注 ID */
  pocketIds?: number[]
  /** 本地关注名单（主进程 getMemberFlags 解析结果） */
  localFlags?: Array<{ userId: number, realName: string, teamColor: string }>
  /** 本地屏蔽名单（同为 getMemberFlags，kind='blocked'）：进左列前会被剔除 */
  blockedFlags?: Array<{ userId: number, realName: string, teamColor: string }>
  /** getLiveList 分页：数组元素为一页 */
  livePages?: Array<{ next: string, liveList: LiveItem[] }>
  /** true = pocketGetFollowedIds 抛错（过期/网络） */
  pocketFollowFails?: boolean
  /** 成员目录反查结果 */
  directory?: Record<number, { realName: string, avatar: string, teamName: string, teamColor: string }>
  /** 官方账号（officialInfo）反查结果：成员目录查不到时的回退源 */
  officials?: Record<number, { name: string, avatar: string }>
  /** channelId → { 请求 nextTime: 响应页 }；响应页 nextTime 即更早历史的游标 */
  roomPages?: Record<string, Record<number, { nextTime: number, messages: ReturnType<typeof roomMsg>[] }>>
  /** 该范围的消息请求一律失败（用来验证换口径失败时不留旧口径内容） */
  messageFailScope?: 'member' | 'all'
  /** 按范围分开配置的回包（用来验证换口径后列表以新一页为准）；优先于 roomPages */
  roomPagesByScope?: Record<'member' | 'all', Record<string, Record<number, { nextTime: number, messages: ReturnType<typeof roomMsg>[] }>>>
  /** channelId → { 请求 nextTime: 响应页 }；精华消息（与 roomPages 分开，与范围无关） */
  essencePages?: Record<string, Record<number, { nextTime: number, messages: ReturnType<typeof roomMsg>[] }>>
  /** serverId → 最新一条消息（lastMsgList 条目） */
  lastMessages?: Array<{ channelId: string, serverId?: string, starName?: string, msgContent: string, msgTime?: number }>
  /** serverId → 该 server 下的频道（seine 频道详情，页签显示频道名） */
  serverChannels?: Record<string, Array<{ channelId: string, channelName: string, icon?: string, channelCustom?: { channelIcon?: string } }>>
  /** serverId → server 资料（chatServerInfo：名称 / 图标 / 背景等） */
  serverDetails?: Record<string, Partial<Omit<PocketServerDetail, 'channels'>>>
  /** true = server/detail 请求失败 */
  serverDetailFail?: boolean
  /** serverId → 房间服务器图标（team/server/list 的 serverIcon） */
  serverIcons?: Record<string, string>
  /** true = 拉取服务器图标失败 */
  serverIconsFail?: boolean
  /** userId → 已发现的小房间频道；未设置 = 未发现（页签只有大房间） */
  smallChannels?: Record<number, PocketRoomChannel>
  /** userId → 重新发现时返回的频道（房主换上新频道）；未设置 = 与 smallChannels 相同 */
  refreshSmallChannels?: Record<number, PocketRoomChannel | null>
  /** channelId → 暗号问题；未设置 = 无门禁，切进去直接拉消息 */
  roomQuestions?: Record<string, { questionId: string, question: string }>
  /** channelId → 门禁定性；未设置时按 roomQuestions 推导（有题面 = question，否则无门禁） */
  roomGates?: Record<string, PocketRoomGate | null>
  /** channelId → 正确暗号；不设置则该频道的提交一律判错 */
  roomAnswers?: Record<string, string>
  /** 答题通过后 room/info 的返回；未设置 = 通过后门禁立即解除（null） */
  gateAfterAnswer?: Record<string, PocketRoomGate | null>
  /** 答题通过后连续 force 查询门禁的回包序列（模拟延迟生效）；优先于 gateAfterAnswer */
  gateAfterAnswerSequence?: Record<string, Array<PocketRoomGate | null>>
  /** 消息接口 403 文案（按 channelId）；设置后 oracle 可模拟无权限重锁 */
  messageAccessDenied?: Record<string, string>
  /** channelId → room/info 报错文案（关闭中的旧频道 / 已删除频道） */
  roomPermissionErrors?: Record<string, string>
  /** channelId → 发言权限；未设置 = 未知（null，不禁用输入） */
  roomPermissions?: Record<string, PocketRoomPermission>
  /** 开发调试：小房间 QChat 只读历史预览回包（query → page） */
  qchatHistory?: (query: { serverId: string, channelId: string, beginTime?: number, endTime?: number, limit?: number }) => { messages: PocketRoomQChatMessage[], hasMore: boolean, nextTime: number }
}

async function setup(options: SetupOptions = {}) {
  // 同一用例内可能重复 setup（换一套回包重跑）：先停掉上一个实例，否则旧实例的
  // watch(loggedIn) 会存活到下一个用例翻登录态时被唤醒，那时 window stub 已经不在了
  activeScope?.stop()
  activeScope = null

  const calls = {
    pocketFollowedIds: 0,
    livePages: [] as string[],
    channelFetched: [] as number[],
    lastMessageFetched: [] as string[][],
    messageFetched: [] as Array<{ channelId: string, nextTime: number, scope: 'member' | 'all' }>,
    essenceFetched: [] as Array<{ channelId: string, nextTime: number }>,
    serverChannelsFetched: [] as string[],
    serverDetailFetched: [] as Array<{ serverId: string, force: boolean }>,
    serverIconsFetched: [] as string[][],
    answerChecks: [] as Array<{ channelId: string, answer: string }>,
    /** 小房间失效通知（渲染层打开失败 → 主进程作废归属） */
    smallChannelInvalidated: [] as number[],
    /** 小房间重新发现请求（force = 旧频道刚失效，绕过主进程的发现间隔） */
    smallChannelRefreshed: [] as Array<{ userId: number, force: boolean }>,
    roomGatesFetched: [] as string[],
    roomGatesForced: [] as string[],
    openFloatWindow: [] as Array<[FloatPlayerKind, FloatPlayerPayload]>,
    /** QChat 进房订阅（切房先订新房再退旧房，顺序即断言） */
    qchatEntered: [] as Array<{ serverId: string, channelId: string }>,
    /** QChat 退订 */
    qchatLeft: [] as Array<{ serverId: string, channelId: string }>,
    /** 开发调试：小房间 QChat 只读历史预览请求 */
    qchatHistoryFetched: [] as Array<{ serverId: string, channelId: string, beginTime?: number, endTime?: number, limit?: number }>,
    /** 只读预览订阅（readOnly=true 的 QChat 进房） */
    qchatReadOnlyEntered: [] as Array<{ serverId: string, channelId: string }>,
  }
  roomMock.channelFail = new Set()
  roomMock.messageFail = new Set()
  roomMock.channelMissing = new Set()
  roomBatchHandlers.length = 0
  const answeredChannels = new Set<string>()
  const answeredGateCalls = new Map<string, number>()
  const windowListeners = new Map<string, Set<(...args: unknown[]) => void>>()

  vi.stubGlobal('window', {
    addEventListener: vi.fn((type: string, listener: (...args: unknown[]) => void) => {
      const listeners = windowListeners.get(type) ?? new Set()
      listeners.add(listener)
      windowListeners.set(type, listeners)
    }),
    removeEventListener: vi.fn((type: string, listener: (...args: unknown[]) => void) => {
      windowListeners.get(type)?.delete(listener)
    }),
    // 开发调试桥（preload 仅在 DEV 注入）：小房间 QChat 只读历史预览入口
    __desktop48Dev: {
      roomQChatHistory: vi.fn(async (query: { serverId: string, channelId: string, beginTime?: number, endTime?: number, limit?: number }) => {
        calls.qchatHistoryFetched.push(query)
        return options.qchatHistory?.(query) ?? { messages: [], hasMore: false, nextTime: 0 }
      }),
    },
    mainAPI: {
      getAllMembers: vi.fn(async () => ({
        allmembers: [],
        officials: Object.entries(options.officials ?? {}).map(([userId, item]) => ({ userId: Number(userId), realName: item.name, avatar: item.avatar })),
      })),
      pocketGetFollowedIds: vi.fn(async () => {
        calls.pocketFollowedIds++
        if (options.pocketFollowFails)
          throw new Error('登录已过期')
        return options.pocketIds ?? []
      }),
      getMemberFlags: vi.fn(async (kind: string) =>
        (kind === 'blocked' ? options.blockedFlags : options.localFlags) ?? []),
      pocketGetAuthState: vi.fn(async () => authMock.state.value),
      pocketGetRoomChannel: vi.fn(async (userId: number) => {
        calls.channelFetched.push(userId)
        if (roomMock.channelFail.has(userId))
          throw new Error('频道解析失败')
        return { serverId: `srv-${userId}`, channelId: `ch-${userId}` }
      }),
      // 批量频道解析（首灌）：镜像主进程语义——逐个记 channelFetched，全部失败才 throw
      pocketGetRoomChannels: vi.fn(async (userIds: number[]) => {
        const results: Array<{ userId: number, channel: { serverId: string, channelId: string } }> = []
        let firstError: Error | null = null
        let failed = 0
        for (const userId of userIds) {
          calls.channelFetched.push(userId)
          if (roomMock.channelFail.has(userId)) {
            failed++
            firstError ??= new Error('频道解析失败')
            results.push({ userId, channel: { serverId: '', channelId: '' } })
            continue
          }
          results.push({ userId, channel: { serverId: `srv-${userId}`, channelId: `ch-${userId}` } })
        }
        if (userIds.length && failed === userIds.length)
          throw firstError
        return results
      }),
      // 房间通道状态（权限 / 门禁 / 题面合一）
      pocketInspectRoomChannel: vi.fn(async (channelId: string, force = false) => {
        calls.roomGatesFetched.push(channelId)
        if (force)
          calls.roomGatesForced.push(channelId)
        const error = options.roomPermissionErrors?.[channelId]
        if (error)
          throw new Error(error)
        let gate: PocketRoomGate | null = null
        if (answeredChannels.has(channelId)) {
          const sequence = options.gateAfterAnswerSequence?.[channelId]
          if (sequence?.length) {
            const index = answeredGateCalls.get(channelId) ?? 0
            answeredGateCalls.set(channelId, index + 1)
            gate = sequence[Math.min(index, sequence.length - 1)]
          }
          else if (options.gateAfterAnswer && channelId in options.gateAfterAnswer) {
            gate = options.gateAfterAnswer[channelId]
          }
        }
        else if (options.roomGates && channelId in options.roomGates) {
          gate = options.roomGates[channelId]
        }
        else if (options.roomQuestions?.[channelId]) {
          gate = { kind: 'question' as const, status: 2001, message: '' }
        }
        if (gate) {
          return {
            status: 'gated' as const,
            gate,
            question: gate.kind === 'question' ? (options.roomQuestions?.[channelId] ?? null) : null,
          }
        }
        const permission = options.roomPermissions?.[channelId]
        if (!permission) {
          return {
            status: 'ok' as const,
            meta: { channelId, serverId: '', ownerId: 0, hasMsgBoard: true },
            permission: { channelId, sendText: true, cdTime: 0, roomRole: '0', followFlag: true, hasMsgBoard: true },
            closed: false,
          }
        }
        const full = { channelId, ...permission }
        return {
          status: 'ok' as const,
          meta: { channelId, serverId: '', ownerId: 0, hasMsgBoard: full.hasMsgBoard },
          permission: full,
          closed: full.hasMsgBoard === false,
        }
      }),
      pocketGetRoomLastMessages: vi.fn(async (serverIds: string[]) => {
        calls.lastMessageFetched.push(serverIds)
        return (options.lastMessages ?? []).filter(item =>
          serverIds.includes(item.serverId ?? `srv-${item.channelId.replace('ch-', '')}`))
      }),
      pocketGetRoomMessages: vi.fn(async (channelId: string, _serverId: string, nextTime = 0, scope: 'member' | 'all' = 'member') => {
        calls.messageFetched.push({ channelId, nextTime, scope })
        if (roomMock.channelMissing.has(channelId))
          throw new Error('频道不存在')
        if (options.messageAccessDenied?.[channelId])
          throw new Error(options.messageAccessDenied[channelId])
        if (roomMock.messageFail.has(channelId) || options.messageFailScope === scope)
          throw new Error('消息拉取失败')
        const page = options.roomPagesByScope?.[scope]?.[channelId]?.[nextTime]
          ?? options.roomPages?.[channelId]?.[nextTime]
          ?? { nextTime: 0, messages: [] }
        return page
      }),
      // 精华消息：默认空列表（房间没有精华时顶部条不渲染），按 channelId + nextTime 取配置页
      pocketGetRoomEssenceMessages: vi.fn(async (channelId: string, _serverId: string, nextTime = 0) => {
        calls.essenceFetched.push({ channelId, nextTime })
        return options.essencePages?.[channelId]?.[nextTime] ?? { nextTime: 0, messages: [] }
      }),
      pocketGetServerDetail: vi.fn(async (serverId: string, force = false) => {
        calls.serverChannelsFetched.push(serverId)
        calls.serverDetailFetched.push({ serverId, force })
        if (options.serverDetailFail)
          throw new Error('频道资料拉取失败')
        return {
          serverId,
          ...(options.serverDetails?.[serverId] ?? {}),
          channels: options.serverChannels?.[serverId] ?? [],
        }
      }),
      pocketGetRoomServerIcons: vi.fn(async (serverIds: string[]) => {
        calls.serverIconsFetched.push(serverIds)
        if (options.serverIconsFail)
          throw new Error('获取服务端列表失败')
        return serverIds
          .map(serverId => ({ serverId, avatar: options.serverIcons?.[serverId] ?? '' }))
          .filter(item => !!item.avatar)
      }),
      // 失效通知：主进程作废该成员的归属，下一轮检测重新枚举该 server
      pocketInvalidateSmallChannel: vi.fn(async (userId: number) => {
        calls.smallChannelInvalidated.push(userId)
      }),
      // 小房间频道发现走主进程枚举：默认未发现（页签只有大房间）。
      // refreshSmallChannels 描述「强制重枚举后」的结果（房主已换上新频道），非强制仍返回已发现的
      pocketRefreshSmallChannel: vi.fn(async (userId: number, force = false) => {
        calls.smallChannelRefreshed.push({ userId, force })
        if (force && options.refreshSmallChannels && userId in options.refreshSmallChannels)
          return options.refreshSmallChannels[userId]
        return options.smallChannels?.[userId] ?? null
      }),
      pocketCheckRoomAnswer: vi.fn(async (channelId: string, _questionId: string, answer: string) => {
        calls.answerChecks.push({ channelId, answer })
        if (options.roomAnswers?.[channelId] === answer) {
          answeredChannels.add(channelId)
          return { ok: true, via: 'server' as const }
        }
        return { ok: false, reason: 'wrong' as const, message: '暗号不正确' }
      }),
      openFloatWindow: vi.fn(async (kind: FloatPlayerKind, payload: FloatPlayerPayload) => {
        calls.openFloatWindow.push([kind, payload])
      }),
      // 房间发言（QChat）：默认全部成功。回显由各用例按需配置
      pocketRoomBatch: vi.fn((handler: (batch: PocketRoomBatch) => void) => {
        roomBatchHandlers.push(handler)
        return () => {}
      }),
      pocketRoomQChatEnter: vi.fn(async (serverId: string, channelId: string, _forceReconnect = false, _preferVisitor = false, readOnly = false) => {
        calls.qchatEntered.push({ serverId, channelId })
        if (readOnly)
          calls.qchatReadOnlyEntered.push({ serverId, channelId })
        return { ok: true }
      }),
      pocketRoomQChatLeave: vi.fn(async (serverId: string, channelId: string) => {
        calls.qchatLeft.push({ serverId, channelId })
      }),
      pocketSendRoomMessage: vi.fn(async () => ({
        msgIdClient: 'mine-1',
        msgIdServer: 'srv-mine-1',
        time: 1728000009,
        message: {
          serverId: 'srv-10001',
          channelId: 'ch-10001',
          fromAccount: 'acc-me',
          fromClientType: 0,
          fromNick: '我',
          type: 0,
          body: '我发的消息',
          attachment: '',
          ext: JSON.stringify({ user: { userId: 999, nickName: '我', avatar: '', level: 0, roleId: 0 } }),
          msgIdClient: 'mine-1',
          msgIdServer: 'srv-mine-1',
          time: 1728000009,
        },
      })),
      pocketDeleteRoomMessage: vi.fn(async () => {}),
      // 标记房间已读（进房 / 贴底时由页面层调用）：未读真相在主进程，这里只收下调用
      pocketMarkRead: vi.fn(async () => {}),
      // 开直播窗前会做 FFmpeg 校验（use-live-guard）：给就绪态，选中直播的用例才开得出窗
      getFfmpegStatus: vi.fn(async () => ({
        ok: true,
        problem: null,
        directory: '/opt/ffmpeg',
        binaryPath: '/opt/ffmpeg/ffmpeg',
        source: 'directory',
      })),
    },
  })

  directoryMock.find = async (userId: number) => options.directory?.[userId] ?? null
  directoryMock.findOfficial = async (userId: number) => options.officials?.[userId] ?? null
  const pages = options.livePages ?? [{ next: '0', liveList: [] }]
  let pageIndex = 0
  apisMock.lives = async (next: string) => {
    calls.livePages.push(next)
    const page = pages[Math.min(pageIndex, pages.length - 1)]
    pageIndex++
    return page
  }

  const { usePocketRooms } = await import('@renderer/composables/use-pocket-rooms')
  // 解锁表是模块级单例，跨用例存活：每个用例开头清空，还原成「进程刚起来」的状态
  const { clearSmallRoomUnlocks } = await import('@renderer/utils/small-room-unlock')
  clearSmallRoomUnlocks()
  // 大房间频道解析缓存同理（详情卡入口与临时房间共用，见 test/room-channel.test.ts）
  const { clearRoomChannelCache, resolveMemberRoomChannel } = await import('@renderer/services/room-channel')
  clearRoomChannelCache()
  for (const extra of extraScopes.splice(0))
    extra.stop()
  // 未读镜像也是模块级单例：清空后才建新实例，免得上个用例的未读影响本次排序
  const { markRoomRead, unreadCountOf, usePocketUnreadStore } = await import('@renderer/stores/pocket-unread')
  const { unreadRooms, closedChannels, roomPreviews } = usePocketUnreadStore()
  unreadRooms.value = {}
  closedChannels.value = []
  roomPreviews.value = new Map()
  // 共享直播状态同为模块级单例：首灌现在复用 120s 新鲜缓存（不再强行刷新），
  // 不复位的话上个用例的直播列表会让本次直接命中缓存、不打接口
  const { liveItems, loaded: liveLoaded, lastFetchedAt } = (await import('@renderer/stores/live-status')).useLiveStatusStore()
  liveItems.value = []
  liveLoaded.value = false
  lastFetchedAt.value = 0
  // 关注 / 屏蔽名单 store 同样是模块级单例，且 ensureLoaded 只灌一次：显式重灌，
  // 还原成「进程刚起来」的状态（否则上个用例的屏蔽名单会漏到本次）
  const { useBlockedMembersStore, useFollowedMembersStore } = await import('@renderer/stores/member-flags')
  const blockedStore = useBlockedMembersStore()
  await blockedStore.refreshBlockedMembers()
  await useFollowedMembersStore().refreshFollowedMembers()
  const scope = effectScope()
  const api = scope.run(() => usePocketRooms())!
  activeScope = scope
  return {
    api,
    calls,
    scope,
    unreadCountOf,
    markRoomRead,
    /** 模拟主进程未读广播（快照里只含 count > 0 的房间）；latestTimes 可给各房间的最新未读时刻 */
    setUnread: (counts: Record<number, number>, latestTimes: Record<number, number> = {}) => {
      unreadRooms.value = Object.fromEntries(
        Object.entries(counts).map(([userId, count]) => [
          userId,
          { count, bigCount: count, smallCount: 0, latestTime: latestTimes[Number(userId)] ?? 0 },
        ]),
      )
    },
    /** 模拟主进程关闭频道快照广播（不点房间也能标记） */
    setClosedChannels: (channels: Array<{ serverId: string, channelId: string }>) => {
      closedChannels.value = channels
    },
    /** 模拟主进程检测轮的预览广播（pocketUnreadBatch.previews 镜像） */
    setPreviews: (items: Array<{ channelId: string, msgContent: string, msgTime?: number, starName?: string }>) => {
      roomPreviews.value = new Map(items.map(item => [item.channelId, {
        channelId: item.channelId,
        starName: item.starName ?? '',
        msgContent: item.msgContent,
        msgTime: item.msgTime ?? 0,
        unreadCount: null,
      }]))
    },
    /** 详情卡入口显隐用的那条解析路径（与临时房间共用缓存） */
    resolveRoomChannel: resolveMemberRoomChannel,
    /**
     * 直接改屏蔽名单单例：模拟「在本页挂在 keep-alive 后台时，于成员页 / 直播页屏蔽了某人」。
     * 走 store 的响应式名单，watch(blockedMembers) 据此就地摘条目。
     */
    setBlocked: (userIds: number[]) => {
      blockedStore.blockedMembers.value = userIds.map(userId => ({
        userId,
        realName: `成员${userId}`,
        teamColor: '',
      }))
    },
    /** 再开一个 composable 实例：模拟页面层重建（实例换了，模块级单例状态应当留着） */
    newInstance: () => {
      const extra = effectScope()
      extraScopes.push(extra)
      return extra.run(() => usePocketRooms())!
    },
    /** 当前房间消息流的 [昵称, 正文, 时刻] 摘要 */
    digest: () => api.messages.value.map(item => [item.nick, item.text, item.msgTime]),
    /** 模拟主进程推送 QChat 事件批次（广播给本实例注册的全部 handler） */
    emitRoomBatch: (batch: PocketRoomBatch) => {
      for (const handler of roomBatchHandlers)
        handler(batch)
    },
    /** 模拟窗口聚焦事件 */
    emitWindowFocus: () => {
      for (const listener of windowListeners.get('focus') ?? [])
        listener()
    },
  }
}

/**
 * 内存 localStorage：node 环境没有，首屏快照需要一个。
 * 每个用例开头清空，还原成「刚装上应用」的状态（否则上个用例写的快照会漏到本次水合）。
 */
const storage = new Map<string, string>()
const storageStub = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storage.set(key, value)
  },
  removeItem: (key: string) => {
    storage.delete(key)
  },
  clear: () => storage.clear(),
}

beforeEach(() => {
  vi.useFakeTimers()
  storage.clear()
  vi.stubGlobal('localStorage', storageStub)
  if (visibilityMock.current)
    visibilityMock.current.value = 'visible'
})

afterEach(async () => {
  setDevSmallRoomQChatPreview(false)
  vi.useRealTimers()
  activeScope?.stop()
  activeScope = null
  for (const extra of extraScopes.splice(0))
    extra.stop()
  // 登录态是模块级单例：收尾必须在实例全部 stop 之后，翻转才不会唤醒 watch(loggedIn)
  authMock.state.value = { ...authMock.state.value, userId: '999', loggedIn: true }
  await Promise.resolve()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  // 置顶名单同为模块级单例（node 环境没有 localStorage，内存态仍要复位）
  const { pinnedIds, toggleRoomPin } = (await import('@renderer/stores/room-pins')).useRoomPinsStore()
  for (const userId of [...pinnedIds.value])
    toggleRoomPin(userId)
})

describe('use-pocket-rooms / 房间列表构建', () => {
  it.each([false, true])('小号关注小王后切回大号，本机收藏=%s', async (saved) => {
    const id = 10001
    const { api } = await setup({
      localFlags: saved ? [{ userId: id, realName: '小王', teamColor: '' }] : [],
    })
    const { pocketAccountKey } = await import('../src/common/pocket-accounts')
    const { setPocketFollow } = await import('@renderer/composables/use-pocket-follow')
    const follows = new Map<string, number[]>()
    window.mainAPI.pocketFollowMember = vi.fn(async (memberId) => {
      follows.set(authMock.state.value.userId, [memberId])
    })
    vi.mocked(window.mainAPI.pocketGetFollowedIds).mockImplementation(async () => follows.get(authMock.state.value.userId) ?? [])
    authMock.state.value = { ...authMock.state.value, userId: 'small' }
    await nextTick()
    await api.load()
    expect(await setPocketFollow(id, true, pocketAccountKey(authMock.state.value))).toBe(true)
    await api.load()
    expect(api.rooms.value.map(room => room.followSource)).toEqual([saved ? 'both' : 'pocket'])

    authMock.state.value = { ...authMock.state.value, userId: 'main' }
    await nextTick()
    await vi.waitFor(() => expect(api.loading.value).toBe(false))
    expect(api.rooms.value.map(room => [room.userId, room.followSource])).toEqual(saved ? [[id, 'local']] : [])
  })

  it('口袋关注 ∪ 本地关注，在直播的排前面，其余按昵称排序', async () => {
    const { api } = await setup({
      pocketIds: [10002, 10001],
      localFlags: [{ userId: 10003, realName: '丙', teamColor: '' }],
      livePages: [{ next: '0', liveList: [live('L1', 10003, '丙的电台'), live('L2', 10001, '甲的直播')] }],
      directory: {
        10001: { realName: '甲', avatar: '/a.jpg', teamName: 'TEAM SII', teamColor: '88ccff' },
        10002: { realName: '乙', avatar: '', teamName: 'TEAM NII', teamColor: 'ffcc88' },
        10003: { realName: '丙', avatar: '/c.jpg', teamName: 'TEAM HII', teamColor: 'ccff88' },
      },
    })
    await api.load()

    expect(api.rooms.value.map(room => [room.userId, room.nickname, !!room.live]))
      .toEqual([[10003, '丙', true], [10001, '甲', true], [10002, '乙', false]])
    // 详情由成员目录补全；目录查不到时昵称兜底
    expect(api.rooms.value[0].teamName).toBe('TEAM HII')
    expect(api.rooms.value[2].avatar).toBe('')
  })

  it('已关闭的房间沉到列表下方，压过直播与未读', async () => {
    const { api, setUnread, setClosedChannels } = await setup({
      pocketIds: [10001, 10002],
      livePages: [{ next: '0', liveList: [live('L1', 10001, '甲的直播')] }],
      directory: {
        10001: { realName: '甲', avatar: '', teamName: 'TEAM SII', teamColor: '88ccff' },
        10002: { realName: '乙', avatar: '', teamName: 'TEAM NII', teamColor: 'ffcc88' },
      },
    })
    // 10001 在直播且有未读，但房间已关闭（快照给了旧留言频道）：关闭优先，仍然沉底
    setClosedChannels([{ serverId: 'srv-10001', channelId: 'ch-archive' }])
    setUnread({ 10001: 2 }, { 10001: 1_700_000_000 })
    await api.load()

    expect(api.rooms.value.map(room => room.userId)).toEqual([10002, 10001])
  })

  it('直播列表分页拉全：next 非 0 继续翻，关注成员在哪页都能匹配', async () => {
    const { api, calls } = await setup({
      pocketIds: [10002],
      livePages: [
        { next: '5', liveList: [live('L1', 999)] },
        { next: '0', liveList: [live('L2', 10002)] },
      ],
    })
    await api.load()

    expect(calls.livePages).toEqual(['0', '5'])
    expect(api.rooms.value[0].live?.liveId).toBe('L2')
  })

  it('目录查不到的成员用「口袋用户 N」兜底，不影响房间出现', async () => {
    const { api } = await setup({
      pocketIds: [777],
      livePages: [{ next: '0', liveList: [live('L9', 777, '神秘房间')] }],
    })
    await api.load()

    expect(api.rooms.value).toHaveLength(1)
    // 直播条目自带昵称时优先用它；目录与直播都没有才兜底
    expect(api.rooms.value[0].nickname).toBe('口袋昵称777')
  })

  it('未登录：不发任何请求，房间为空', async () => {
    authMock.setLoggedIn(false)
    const { api, calls } = await setup({ pocketIds: [1] })
    await api.load()

    expect(api.loggedIn.value).toBe(false)
    expect(api.rooms.value).toEqual([])
    expect(calls.pocketFollowedIds).toBe(0)
  })

  it('口袋关注拉取失败：降级为本地名单并给出提示', async () => {
    const { api } = await setup({
      pocketFollowFails: true,
      localFlags: [{ userId: 10001, realName: '甲', teamColor: '' }],
    })
    await api.load()

    expect(api.pocketFollowError.value).toBe('登录已过期')
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001])
  })
})

describe('use-pocket-rooms / 屏蔽优先', () => {
  function blockFixture(blockedFlags: SetupOptions['blockedFlags']): SetupOptions {
    return {
      pocketIds: [10001, 10002],
      blockedFlags,
      directory: {
        10001: { realName: '甲', avatar: '', teamName: '', teamColor: '' },
        10002: { realName: '乙', avatar: '', teamName: '', teamColor: '' },
      },
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '甲的留言')] } },
        'ch-10002': { 0: { nextTime: 0, messages: [roomMsg('b', 200, '乙的留言')] } },
      },
    }
  }

  // 关注与屏蔽正交（见 use-member-actions）：账号关注照旧存在，但屏蔽的成员不进左列——
  // 顺带也就不必为它解析房间频道
  it('被屏蔽的成员不进左列，也不为它解析频道', async () => {
    const { api, calls } = await setup(blockFixture([{ userId: 10002, realName: '乙', teamColor: '' }]))
    await api.load()

    expect(api.rooms.value.map(room => room.userId)).toEqual([10001])
    expect(calls.channelFetched).toEqual([10001])
  })

  // 屏蔽入口在成员页 / 直播页 / 回放页，本页常挂在 keep-alive 后台：
  // 只靠 load() 过滤的话，切回来看到的还是旧列表
  it('屏蔽名单变化：条目就地摘除，正看着的成员右侧一并收起', async () => {
    const { api, setBlocked } = await setup(blockFixture([]))
    await api.load()
    await api.selectRoom(10002)
    expect(api.chatStatus.value).toBe('ready')

    setBlocked([10002])
    await nextTick()

    expect(api.rooms.value.map(room => room.userId)).toEqual([10001])
    expect(api.selectedUserId.value).toBeNull()
    expect(api.chatStatus.value).toBe('idle')
  })

  // 临时条目是用户从成员详情卡主动打开的，显式意图压过屏蔽
  it('临时房间不受屏蔽影响', async () => {
    const { api, setBlocked } = await setup({
      pocketIds: [10001],
      blockedFlags: [{ userId: 10001, realName: '甲', teamColor: '' }],
      directory: { 10002: { realName: '乙', avatar: '', teamName: '', teamColor: '' } },
    })
    await api.load()
    expect(api.rooms.value).toEqual([])

    setBlocked([10001, 10002])
    await nextTick()
    expect(await api.openTemporaryRoom(10002)).toEqual({ ok: true })

    expect(api.rooms.value.map(room => [room.userId, !!room.temporary])).toEqual([[10002, true]])
  })
})

describe('use-pocket-rooms / 取关移出左列', () => {
  // 左列的唯一来源是「口袋关注 ∪ 本地关注」：取关把两边都摘掉后，这条记录不该再留在列表里
  it('applyRoomFollowSource(undefined)：摘掉条目、收起正看着的右侧，并重写快照', async () => {
    const { api } = await setup({
      pocketIds: [10001, 10002],
      directory: {
        10001: { realName: '甲', avatar: '', teamName: '', teamColor: '' },
        10002: { realName: '乙', avatar: '', teamName: '', teamColor: '' },
      },
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '甲的留言')] } },
        'ch-10002': { 0: { nextTime: 0, messages: [roomMsg('b', 200, '乙的留言')] } },
      },
    })
    await api.load()
    await api.selectRoom(10002)
    expect(api.chatStatus.value).toBe('ready')

    api.applyRoomFollowSource(10002, undefined)

    expect(api.rooms.value.map(room => room.userId)).toEqual([10001])
    expect(api.selectedUserId.value).toBeNull()
    expect(api.messages.value).toEqual([])
    expect(api.chatStatus.value).toBe('idle')
    // 快照同步重写：下次冷启动首帧不该再把已取关的房间水合回来
    const snapshot = parseRoomListSnapshot(storage.get(ROOM_LIST_SNAPSHOT_KEY), snapshotOwner())
    expect(snapshot.map(row => row.userId)).toEqual([10001])
  })
})

describe('use-pocket-rooms / 关注来源就地重算', () => {
  const flags = () => [
    { userId: 10001, realName: '甲', teamColor: '' },
    { userId: 10002, realName: '乙', teamColor: '' },
  ]

  it('本地取关但账号仍关注：房间保留，来源降为 pocket', async () => {
    const { api } = await setup({ pocketIds: [10001, 10002], localFlags: flags() })
    await api.load()
    expect(api.rooms.value.map(room => [room.userId, room.followSource]))
      .toEqual([[10001, 'both'], [10002, 'both']])

    const { useFollowedMembersStore } = await import('@renderer/stores/member-flags')
    const store = useFollowedMembersStore()
    store.followedMembers.value = store.followedMembers.value.filter(member => Number(member.userId) !== 10002)
    await nextTick()

    expect(api.rooms.value.map(room => [room.userId, room.followSource]))
      .toEqual([[10001, 'both'], [10002, 'pocket']])
  })

  it('账号先取关（镜像更新）再本地取关：房间移出左列', async () => {
    const { api } = await setup({ pocketIds: [10001, 10002], localFlags: flags() })
    await api.load()

    const { useFollowedMembersStore } = await import('@renderer/stores/member-flags')
    const store = useFollowedMembersStore()
    const { usePocketFollowSync } = await import('@renderer/composables/use-pocket-follow')
    usePocketFollowSync().ids.value.delete(10002)
    store.followedMembers.value = store.followedMembers.value.filter(member => Number(member.userId) !== 10002)
    await nextTick()

    expect(api.rooms.value.map(room => room.userId)).toEqual([10001])
  })
})

describe('use-pocket-rooms / 左列排序', () => {
  /**
   * 三个关注成员：昵称取「成员N」保证 localeCompare('zh') 结果确定（成员1 < 成员2 < 成员3），
   * 其中 10001 在直播 —— 用来验证「正在直播」压过未读这一档。
   */
  function sortFixture(): SetupOptions {
    return {
      pocketIds: [10001, 10002, 10003],
      livePages: [{ next: '0', liveList: [live('L1', 10001, '成员1开播了')] }],
      directory: {
        10001: { realName: '成员1', avatar: '', teamName: '', teamColor: '' },
        10002: { realName: '成员2', avatar: '', teamName: '', teamColor: '' },
        10003: { realName: '成员3', avatar: '', teamName: '', teamColor: '' },
      },
    }
  }

  it('「正在直播」压过未读排最前；未读只在非直播档内优先，再按昵称', async () => {
    const { api, setUnread } = await setup(sortFixture())
    await api.load()
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001, 10002, 10003])

    setUnread({ 10003: 5 })
    await nextTick()

    // 10001 在直播 → 仍居首；10003 有未读 → 在非直播档内压过 10002
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001, 10003, 10002])
  })

  it('新消息到达：该房间在非直播档内浮到最前，压不过在播成员', async () => {
    const { api, setUnread } = await setup(sortFixture())
    await api.load()

    setUnread({ 10003: 1 })
    await nextTick()

    // 10001 在直播 → 仍居首；10003 新消息 → 非直播档内浮到 10002 之前
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001, 10003, 10002])
  })

  // 回归：进房即 markRead（本地乐观清零 + 主进程广播）。若未读变化一律重排，
  // 用户刚点的那一条会在他眼皮底下被抽走，观感是「列表在躲我」。
  it('读掉未读不重排：条目留在原位，下一次自然排序才归位', async () => {
    const { api, markRoomRead, setUnread } = await setup(sortFixture())
    await api.load()
    setUnread({ 10003: 2 })
    await nextTick()
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001, 10003, 10002])

    await markRoomRead(10003)
    await nextTick()

    expect(api.rooms.value.map(room => room.userId)).toEqual([10001, 10003, 10002])

    // 手动刷新 = 一次自然排序：按当下未读归位
    await api.load(true)
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001, 10002, 10003])
  })

  it('临时房间的置顶优先于未读：带未读的关注房间也不越位', async () => {
    const { api, setUnread } = await setup(sortFixture())
    await api.load()
    setUnread({ 10001: 9 })
    await nextTick()
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001, 10002, 10003])

    await api.openTemporaryRoom(10004)

    expect(api.rooms.value.map(room => [room.userId, !!room.temporary]))
      .toEqual([[10004, true], [10001, false], [10002, false], [10003, false]])
  })

  /** 置顶切换直接打 store：与页面右键菜单同一个入口，连带验证 watch(pinnedIds) 的重排 */
  async function pin(userId: number) {
    const { toggleRoomPin } = await import('@renderer/stores/room-pins')
    toggleRoomPin(userId)
    await nextTick()
  }

  it('置顶优先于直播与未读；取消置顶回到自然排序', async () => {
    const { api, setUnread } = await setup(sortFixture())
    await api.load()
    setUnread({ 10001: 9 })
    await nextTick()
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001, 10002, 10003])

    await pin(10003)
    // 置顶是显式意图：既压过在播的 10001，也压过它的未读
    expect(api.rooms.value.map(room => room.userId)).toEqual([10003, 10001, 10002])

    await pin(10003)
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001, 10002, 10003])
  })

  it('多个置顶：置顶档内仍按自然判据（直播、未读、昵称依次兜底）', async () => {
    const { api, setUnread } = await setup(sortFixture())
    await api.load()

    await pin(10002)
    await pin(10003)
    setUnread({ 10002: 4 })
    await nextTick()

    // 10002 / 10003 同档 → 有未读的 10002 在前；10001 没置顶，在播也排后面
    expect(api.rooms.value.map(room => room.userId)).toEqual([10002, 10003, 10001])
  })

  it('置顶压得过「已关闭沉底」：关了的房间用户点名要就照样排最前', async () => {
    const { api, setClosedChannels } = await setup(sortFixture())
    setClosedChannels([{ serverId: 'srv-10001', channelId: 'ch-archive' }])
    await api.load()
    expect(api.rooms.value.map(room => room.userId)).toEqual([10002, 10003, 10001])

    await pin(10001)
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001, 10002, 10003])
  })

  it('置顶压不过临时房间：刚点进来的那个恒在最前', async () => {
    const { api } = await setup(sortFixture())
    await api.load()
    await pin(10001)
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001, 10002, 10003])

    await api.openTemporaryRoom(10004)

    expect(api.rooms.value.map(room => room.userId)).toEqual([10004, 10001, 10002, 10003])
  })

  it('多个有未读：非直播档内按最新一条未读的时刻降序，昵称只兜底', async () => {
    const { api, setUnread } = await setup(sortFixture())
    await api.load()

    // 10002 的未读更新（时刻 200 > 100）→ 压过昵称更小的 10003 排到非直播档最前
    setUnread({ 10002: 1, 10003: 1 }, { 10002: 200, 10003: 100 })
    await nextTick()

    expect(api.rooms.value.map(room => room.userId)).toEqual([10001, 10002, 10003])
  })

  it('已有未读又来新消息（latestTime 前移）：浮到非直播档最前', async () => {
    const { api, setUnread } = await setup(sortFixture())
    await api.load()
    setUnread({ 10002: 1, 10003: 1 }, { 10002: 100, 10003: 200 })
    await nextTick()
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001, 10003, 10002])

    // 10002 的未读最新时刻前移 100 → 300：即使条数不变也要浮上来
    setUnread({ 10002: 1, 10003: 1 }, { 10002: 300, 10003: 200 })
    await nextTick()

    expect(api.rooms.value.map(room => room.userId)).toEqual([10001, 10002, 10003])
  })

  // 与「读掉未读不重排」同一条口径：latestTime 回落（清掉某一路未读）属于「读掉」，不抽条目
  it('latestTime 回落不重排：条目留在原位', async () => {
    const { api, setUnread } = await setup(sortFixture())
    await api.load()
    setUnread({ 10002: 1, 10003: 1 }, { 10002: 300, 10003: 200 })
    await nextTick()
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001, 10002, 10003])

    setUnread({ 10002: 1, 10003: 1 }, { 10002: 50, 10003: 200 })
    await nextTick()

    expect(api.rooms.value.map(room => room.userId)).toEqual([10001, 10002, 10003])
  })
})

describe('use-pocket-rooms / 房间服务器图标', () => {
  const SERVER_ICON = '/mediasource/server/icon.jpg'
  const SERVER_ICON_URL = 'https://source.48.cn/mediasource/server/icon.jpg'

  it('成员头像先兜底，serverIcon 返回后替换并写入快照', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      directory: { 10001: { realName: '甲', avatar: 'https://source.48.cn/official.jpg', teamName: '', teamColor: '' } },
      serverIcons: { 'srv-10001': SERVER_ICON },
    })
    await api.load()
    for (let i = 0; i < 10; i++)
      await Promise.resolve()

    expect(calls.serverIconsFetched).toEqual([['srv-10001']])
    expect(api.rooms.value[0]?.avatar).toBe(SERVER_ICON_URL)
    const snapshot = storage.get(ROOM_LIST_SNAPSHOT_KEY)
    expect(JSON.parse(snapshot!).rooms[0].avatar).toBe(SERVER_ICON_URL)
  })

  it('服务器图标拉取失败时保留成员头像兜底', async () => {
    const { api } = await setup({
      pocketIds: [10001],
      directory: { 10001: { realName: '甲', avatar: 'https://source.48.cn/official.jpg', teamName: '', teamColor: '' } },
      serverIconsFail: true,
    })
    await api.load()
    for (let i = 0; i < 10; i++)
      await Promise.resolve()

    expect(api.rooms.value[0]?.avatar).toBe('https://source.48.cn/official.jpg')
  })

  it('官方号没有服务器图标时保留 officialInfo 头像', async () => {
    const { api } = await setup({
      pocketIds: [63],
      officials: { 63: { name: '袋王', avatar: 'https://source.48.cn/daiwang.jpg' } },
    })
    await api.load()
    for (let i = 0; i < 10; i++)
      await Promise.resolve()

    expect(api.rooms.value[0]?.avatar).toBe('https://source.48.cn/daiwang.jpg')
  })

  it('server/detail 带回的 serverIcon 会回填左列头像与快照', async () => {
    const DETAIL_ICON = '/mediasource/server/detail.jpg'
    const DETAIL_ICON_URL = 'https://source.48.cn/mediasource/server/detail.jpg'
    const MEMBER_AVATAR = 'https://source.48.cn/official.jpg'
    const { api, calls } = await setup({
      pocketIds: [10001],
      directory: { 10001: { realName: '甲', avatar: MEMBER_AVATAR, teamName: '', teamColor: '' } },
      serverDetails: { 'srv-10001': { serverIcon: DETAIL_ICON } },
    })
    await api.load()
    for (let i = 0; i < 10; i++)
      await Promise.resolve()
    expect(calls.serverIconsFetched).toEqual([['srv-10001']])
    expect(api.rooms.value[0]?.avatar).toBe(MEMBER_AVATAR)

    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.rooms.value[0]?.avatar).toBe(DETAIL_ICON_URL)
    const snapshot = storage.get(ROOM_LIST_SNAPSHOT_KEY)
    expect(JSON.parse(snapshot!).rooms[0].avatar).toBe(DETAIL_ICON_URL)
  })

  it('图标请求在途时 server/detail 回填的图标不会被空结果覆盖', async () => {
    const DETAIL_ICON = '/mediasource/server/detail-race.jpg'
    const DETAIL_ICON_URL = 'https://source.48.cn/mediasource/server/detail-race.jpg'
    const { api } = await setup({
      pocketIds: [10001],
      serverDetails: { 'srv-10001': { serverIcon: DETAIL_ICON } },
    })
    let release!: (icons: Array<{ serverId: string, avatar: string }>) => void
    vi.mocked(window.mainAPI.pocketGetRoomServerIcons).mockImplementationOnce(() => new Promise((resolve) => {
      release = resolve
    }))
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.rooms.value[0]?.avatar).toBe(DETAIL_ICON_URL)

    release([])
    await vi.advanceTimersByTimeAsync(0)
    expect(api.rooms.value[0]?.avatar).toBe(DETAIL_ICON_URL)
  })
})

describe('use-pocket-rooms / 官方频道', () => {
  /**
   * 关注名单里可能混着官方号（袋王 / 各团官方号）：它们不在成员名录里，
   * 名字与头像回退 officialInfo（member-directory 的 findOfficialAccount），
   * 其余口径与成员房间完全一致——照常解析频道、进左列、计未读、参与排序。
   */
  it('官方号用 officialInfo 的真名与头像，且照常解析房间', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001, 63],
      directory: { 10001: { realName: '成员1', avatar: 'https://source.48.cn/member.jpg', teamName: 'TEAM SII', teamColor: 'FF0000' } },
      officials: { 63: { name: '袋王', avatar: 'https://source.48.cn/mediasource/avatar/daiwang.jpg' } },
    })
    await api.load()

    const official = api.rooms.value.find(room => room.userId === 63)
    expect(official?.nickname).toBe('袋王')
    expect(official?.avatar).toBe('https://source.48.cn/mediasource/avatar/daiwang.jpg')
    // 官方号没有队伍归属，队伍标不渲染；通过 isOfficialAccount 暴露官方标识
    expect(official?.teamName).toBe('')
    expect(api.isOfficialAccount(63)).toBe(true)
    expect(api.isOfficialAccount(10001)).toBe(false)
    // 走同一条频道解析路径，不因不在成员名录里被过滤
    expect(calls.channelFetched).toContain(63)
  })

  it('官方号进房默认「全部消息」，普通成员仍默认「只看成员」', async () => {
    const { api, calls } = await setup({
      pocketIds: [63, 10001],
      directory: { 10001: { realName: '成员1', avatar: '', teamName: '', teamColor: '' } },
      officials: { 63: { name: '袋王', avatar: '' } },
    })
    await api.load()

    await api.selectRoom(63)
    await nextTick()
    expect(api.messageScope.value).toBe('all')
    expect(calls.messageFetched.at(-1)?.scope).toBe('all')

    await api.selectRoom(10001)
    await nextTick()
    expect(api.messageScope.value).toBe('member')
    expect(calls.messageFetched.at(-1)?.scope).toBe('member')
  })

  it('官方号与成员互切：默认范围复位不打断进房，QChat 立即订阅且消息只拉一次', async () => {
    const { api, calls } = await setup({
      pocketIds: [63, 10001],
      directory: { 10001: { realName: '成员1', avatar: '', teamName: '', teamColor: '' } },
      officials: { 63: { name: '袋王', avatar: '' } },
    })
    await api.load()

    await api.selectRoom(63)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.messageScope.value).toBe('all')
    expect(calls.messageFetched.map(item => [item.channelId, item.scope])).toEqual([['ch-63', 'all']])
    expect(calls.qchatEntered).toEqual([{ serverId: 'srv-63', channelId: 'ch-63' }])
    expect(api.qchatStatus.value).toBe('connected')

    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.messageScope.value).toBe('member')
    expect(calls.messageFetched.map(item => [item.channelId, item.scope])).toEqual([
      ['ch-63', 'all'],
      ['ch-10001', 'member'],
    ])
    expect(calls.qchatEntered).toEqual([
      { serverId: 'srv-63', channelId: 'ch-63' },
      { serverId: 'srv-10001', channelId: 'ch-10001' },
    ])
    expect(api.qchatStatus.value).toBe('connected')
  })

  // 同一个 userId 同时存在于成员名录与官方号索引时以成员为准：官方号不覆盖成员详情
  it('成员与官方号索引撞车时成员优先', async () => {
    const { api } = await setup({
      pocketIds: [10001],
      directory: { 10001: { realName: '成员1', avatar: '', teamName: '', teamColor: '' } },
      officials: { 10001: { name: '袋王', avatar: '' } },
    })
    await api.load()

    expect(api.rooms.value[0]?.nickname).toBe('成员1')
  })
})

describe('use-pocket-rooms / 房间遍历与过滤', () => {
  it('解析不出频道的成员（无房间/房间已关闭）从列表过滤，并计入隐藏数', async () => {
    const { api, calls } = await setup({ pocketIds: [10001, 10002] })
    roomMock.channelFail.add(10002)
    await api.load()

    expect(api.rooms.value.map(room => room.userId)).toEqual([10001])
    expect(api.hiddenRoomCount.value).toBe(1)
    expect(calls.channelFetched).toEqual([10001, 10002])
  })

  it('频道为空（接口成功但无 serverId/channelId）按无房间过滤', async () => {
    const { api } = await setup({ pocketIds: [10001, 10002] })
    const channelsMock = vi.mocked(window.mainAPI.pocketGetRoomChannels)
    channelsMock.mockImplementationOnce(async () => [
      { userId: 10001, channel: { serverId: '', channelId: '' } },
      { userId: 10002, channel: { serverId: 'srv-10002', channelId: 'ch-10002' } },
    ])
    await api.load()

    // 批量回包里 10001 的频道为空（mockImplementationOnce 按调用序命中）
    expect(api.rooms.value).toHaveLength(1)
    expect(api.hiddenRoomCount.value).toBe(1)
  })

  it('能解析出频道的成员一律保留：不再按 channelStatus 过滤（语义不明，实测正常房间也非 0）', async () => {
    const { api } = await setup({ pocketIds: [10001, 10002] })
    await api.load()

    expect(api.rooms.value.map(room => room.userId)).toEqual([10001, 10002])
    expect(api.hiddenRoomCount.value).toBe(0)
  })

  it('全部解析异常（接口故障）：整页报错而不是展示空列表', async () => {
    const { api } = await setup({ pocketIds: [10001, 10002] })
    roomMock.channelFail.add(10001)
    roomMock.channelFail.add(10002)
    await api.load()

    expect(api.rooms.value).toEqual([])
    expect(api.loadError.value).toBe('频道解析失败')
    expect(api.loading.value).toBe(false)
  })

  it('token 失效：整页报错「登录已过期」', async () => {
    const { api } = await setup({ pocketIds: [10001] })
    vi.mocked(window.mainAPI.pocketGetRoomChannels).mockImplementationOnce(async () => {
      throw new Error('登录已过期，请重新登录口袋48账号')
    })
    await api.load()

    expect(api.loadError.value).toBe('登录已过期，请重新登录口袋48账号')
    expect(api.rooms.value).toEqual([])
  })
})

describe('use-pocket-rooms / 左列最新消息预览', () => {
  it('首灌：批量 lastMsgList → 房间预览文案（含类型分发）', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001, 10002],
      lastMessages: [
        { channelId: 'ch-10001', msgContent: JSON.stringify({ messageType: 'TEXT', text: '大家晚安' }), msgTime: 300 },
        { channelId: 'ch-10002', msgContent: JSON.stringify({ messageType: 'IMAGE' }), msgTime: 200 },
      ],
    })
    await api.load()

    expect(calls.lastMessageFetched).toEqual([['srv-10001', 'srv-10002']])
    expect(api.rooms.value.map(room => [room.userId, room.preview])).toEqual([
      [10001, '大家晚安'],
      [10002, '[图片消息]'],
    ])
  })

  it('无预览的房间预览为空串', async () => {
    const { api } = await setup({ pocketIds: [10001] })
    await api.load()

    expect(api.rooms.value[0].preview).toBe('')
  })

  it('预览批量拉取失败：静默降级，房间照常可用', async () => {
    const { api } = await setup({ pocketIds: [10001] })
    vi.mocked(window.mainAPI.pocketGetRoomLastMessages).mockImplementationOnce(async () => {
      throw new Error('批量接口故障')
    })
    await api.load()

    expect(api.rooms.value).toHaveLength(1)
    expect(api.rooms.value[0].preview).toBe('')
    expect(api.loadError.value).toBe('')
  })

  it('选中房间轮询到新消息：左列预览即时更新', async () => {
    const { api } = await setup({
      pocketIds: [10001],
      roomPages: { 'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, 'first')] } } },
    })
    await api.load()
    await api.selectRoom(10001)

    const messagesMock = vi.mocked(window.mainAPI.pocketGetRoomMessages)
    messagesMock.mockImplementationOnce(async (_channelId: string, _serverId: string) => {
      return { nextTime: 0, messages: [roomMsg('b', 200, 'second')] }
    })
    await vi.advanceTimersByTimeAsync(5000)

    expect(api.rooms.value[0].preview).toBe('second')
    expect(api.rooms.value[0].previewTime).toBe(200)
  })

  // 回归：批量接口拿不到真实 msgTime（恒为 0），时间守卫在这条链路上无从建立。旧守卫
  // `0 >= previewTime` 对「曾被 5s 轮询推高过水位」的房间永不成立，表现为选中过一次之后
  // 该房文案冻结，切走也不再更新。
  it('镜像预览广播：msgTime=0 时仍更新「曾被轮询推高过水位」的非选中房间', async () => {
    const { api, setPreviews } = await setup({
      pocketIds: [10001, 10002],
      lastMessages: [
        { channelId: 'ch-10001', msgContent: '甲的首灌快照', msgTime: 0 },
        { channelId: 'ch-10002', msgContent: '乙的首灌快照', msgTime: 0 },
      ],
      roomPages: { 'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, 'first')] } } },
    })
    await api.load()
    await api.selectRoom(10001)

    // 选中期间 5s 轮询把 10001 的水位推到真实时间 200
    vi.mocked(window.mainAPI.pocketGetRoomMessages).mockImplementationOnce(async () => ({
      nextTime: 0,
      messages: [roomMsg('b', 200, 'second')],
    }))
    await vi.advanceTimersByTimeAsync(5000)
    expect(api.rooms.value.find(room => room.userId === 10001)?.previewTime).toBe(200)

    // 切走：10001 成为非选中房间，预览改由主进程镜像广播维护
    await api.selectRoom(10002)

    setPreviews([
      { channelId: 'ch-10001', starName: '甲', msgContent: '更新的新消息', msgTime: 0 },
    ])
    await nextTick()

    const room = api.rooms.value.find(item => item.userId === 10001)
    // 批量快照不带时间（msgTime=0）但文案更新了：要能写进预览
    expect(room?.preview).toBe('更新的新消息')
    // 文案虽更新，本地真实水位不被 0 冲掉（供后续带真实时间的快照比较）
    expect(room?.previewTime).toBe(200)
  })
})

describe('use-pocket-rooms / 选中连房与消息流', () => {
  it('选中成员：解析频道并拉取消息，倒序返回翻转为时间升序', async () => {
    const { api, calls, digest } = await setup({
      pocketIds: [10001],
      roomPages: {
        'ch-10001': {
          0: {
            nextTime: 100,
            messages: [roomMsg('c', 300, ' newest '), roomMsg('b', 200, 'middle'), roomMsg('a', 100, 'oldest')],
          },
        },
      },
    })
    await api.load()
    await api.selectRoom(10001)

    expect(calls.channelFetched).toEqual([10001])
    expect(calls.messageFetched).toEqual([{ channelId: 'ch-10001', nextTime: 0, scope: 'member' }])
    expect(digest()).toEqual([['粉丝甲', 'oldest', 100], ['粉丝甲', 'middle', 200], ['粉丝甲', 'newest', 300]])
    expect(api.chatStatus.value).toBe('ready')
  })

  it('历史到底的两种回包形状：连续零新增后判定到头并锁住，不再连环请求', async () => {
    // 实测服务端到头时回等值游标而非归零；单次零新增可能是假信号，连续两次才认定
    const { api, calls } = await setup({
      pocketIds: [10001],
      roomPages: {
        'ch-10001': {
          0: { nextTime: 100, messages: [roomMsg('a', 100, 'first')] },
          // 到头形状一：空页 + 等值游标
          100: { nextTime: 100, messages: [] },
        },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    expect(api.historyExhausted.value).toBe(false)

    // 第一次零新增：只是 miss，游标归零转兜底探测
    await api.loadMoreHistory()
    expect(api.historyExhausted.value).toBe(false)
    // 第二次（兜底游标 = 最早持有 msgTime 100）仍零新增 → 到头
    await api.loadMoreHistory()
    expect(api.historyExhausted.value).toBe(true)
    const afterFirst = calls.messageFetched.length

    // 到头后锁死：再调不发请求
    await api.loadMoreHistory()
    expect(calls.messageFetched.length).toBe(afterFirst)

    // 到头形状二：重发同页（同 id + 推进游标）→ 去重零新增
    const { api: api2, calls: calls2 } = await setup({
      pocketIds: [10001],
      roomPages: {
        'ch-10001': {
          0: { nextTime: 200, messages: [roomMsg('a', 100, 'first')] },
          200: { nextTime: 300, messages: [roomMsg('a', 100, 'first')] },
        },
      },
    })
    await api2.load()
    await api2.selectRoom(10001)
    await api2.loadMoreHistory()
    expect(api2.historyExhausted.value).toBe(false)
    await api2.loadMoreHistory()
    expect(api2.historyExhausted.value).toBe(true)
    const afterSecond = calls2.messageFetched.length
    await api2.loadMoreHistory()
    expect(calls2.messageFetched.length).toBe(afterSecond)
  })

  it('零新增但游标前进不算到头：重复页 / 口径滤空页 / 时间空洞都跟随游标穿过', async () => {
    // 判到头只认「无进展」（游标没前进且零新增）；游标还在走就跟着穿，不该归零重探测
    // 形状一：重发同页（全是已持有）+ 推进游标 → 零新增但跟走，下一翻拿到更早消息
    const { api, calls } = await setup({
      pocketIds: [10001],
      roomPages: {
        'ch-10001': {
          0: { nextTime: 200, messages: [roomMsg('a', 200, 'first')] },
          200: { nextTime: 150, messages: [roomMsg('a', 200, 'first')] },
          150: { nextTime: 100, messages: [roomMsg('z', 150, 'older')] },
        },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    await api.loadMoreHistory()
    expect(api.historyExhausted.value).toBe(false)
    await api.loadMoreHistory()
    expect(api.messages.value.map(item => item.text)).toEqual(['older', 'first'])
    expect(calls.messageFetched.at(-1)).toEqual({ channelId: 'ch-10001', nextTime: 150, scope: 'member' })

    // 形状二：只看成员时整页官方发言被口径滤空（views 非空但零新增）+ 游标前进 → 跟走不判死
    const officialMsg = {
      ...roomMsg('o', 150, '官方通知', '口袋官方'),
      extInfo: JSON.stringify({ user: { userId: 121569667, nickName: '口袋官方', level: 0 } }),
    }
    const { api: api2 } = await setup({
      pocketIds: [10001],
      roomPages: {
        'ch-10001': {
          0: { nextTime: 200, messages: [roomMsg('a', 200, 'first')] },
          200: { nextTime: 150, messages: [officialMsg] },
          150: { nextTime: 100, messages: [roomMsg('z', 150, 'older')] },
        },
      },
    })
    await api2.load()
    await api2.selectRoom(10001)
    await api2.loadMoreHistory()
    expect(api2.historyExhausted.value).toBe(false)
    await api2.loadMoreHistory()
    expect(api2.messages.value.map(item => item.text)).toEqual(['older', 'first'])
    expect(api2.historyExhausted.value).toBe(false)

    // 形状三：时间空洞（空回包 + 推进游标）→ 跳过空洞拿到更早消息
    const { api: api3 } = await setup({
      pocketIds: [10001],
      roomPages: {
        'ch-10001': {
          0: { nextTime: 200, messages: [roomMsg('a', 200, 'first')] },
          200: { nextTime: 100, messages: [] },
          100: { nextTime: 50, messages: [roomMsg('z', 50, 'oldest')] },
        },
      },
    })
    await api3.load()
    await api3.selectRoom(10001)
    await api3.loadMoreHistory()
    expect(api3.historyExhausted.value).toBe(false)
    await api3.loadMoreHistory()
    expect(api3.messages.value.map(item => item.text)).toEqual(['oldest', 'first'])
    expect(api3.historyExhausted.value).toBe(false)
  })

  it('未开播成员：选中后同样加载房间消息（留言流与直播无关）', async () => {
    const { api, calls } = await setup({
      pocketIds: [10002],
      livePages: [{ next: '0', liveList: [] }],
      roomPages: { 'ch-10002': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '在吗')] } } },
    })
    await api.load()
    await api.selectRoom(10002)

    expect(api.rooms.value[0].live).toBeNull()
    expect(calls.channelFetched).toEqual([10002])
    expect(api.messages.value).toHaveLength(1)
    expect(api.chatStatus.value).toBe('ready')
  })

  it('频道解析失败（缓存未命中）：error 态 + 原因', async () => {
    const { api } = await setup({
      pocketIds: [10001],
      roomPages: { 'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, 'hi')] } } },
    })
    // 不走首灌直接选中：频道缓存未命中，走懒解析分支（首灌已解析的房间不会到这）
    roomMock.channelFail.add(10001)
    await api.selectRoom(10001)

    expect(api.chatStatus.value).toBe('error')
    expect(api.chatStatusText.value).toBe('频道解析失败')
    roomMock.channelFail.clear()
    await api.retryRoomMessages()
    expect(api.chatStatus.value).toBe('ready')
    expect(api.messages.value[0].text).toBe('hi')
  })

  it('消息拉取失败：error 态，切走再切回可重试', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      roomPages: { 'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, 'hi')] } } },
    })
    await api.load()
    roomMock.messageFail.add('ch-10001')
    await api.selectRoom(10001)
    expect(api.chatStatus.value).toBe('error')

    roomMock.messageFail.clear()
    await api.selectRoom(10002)
    await api.selectRoom(10001)
    expect(api.chatStatus.value).toBe('ready')
    // 频道在首灌遍历时已全部解析并缓存，选中不再重复解析
    expect(calls.channelFetched).toEqual([10001, 10002])
  })

  it('错误页重试保留小房间和全部消息，同一时间只拉一次，不重复请求精华', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'small' } },
      roomPages: { small: { 0: { nextTime: 0, messages: [roomMsg('s', 100, '小房间')] } } },
    })
    await api.load()
    await api.selectRoom(10001)
    await api.setViewMode('small')
    roomMock.messageFail.add('small')
    api.messageScope.value = 'all'
    await vi.advanceTimersByTimeAsync(0)
    expect(api.chatStatus.value).toBe('error')
    const before = calls.messageFetched.length
    const essence = calls.essenceFetched.length
    roomMock.messageFail.clear()
    await Promise.all([api.retryRoomMessages(), api.retryRoomMessages()])
    expect(api.chatStatus.value).toBe('ready')
    expect(api.viewMode.value).toBe('small')
    expect(api.messageScope.value).toBe('all')
    expect(calls.messageFetched.slice(before)).toEqual([{ channelId: 'small', scope: 'all', nextTime: 0 }])
    expect(calls.essenceFetched).toHaveLength(essence)
    expect(api.messages.value[0].text).toBe('小房间')
  })

  it('历史加载失败保留列表、状态与游标，手动重试后清除错误', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      roomPages: {
        'ch-10001': {
          0: { nextTime: 90, messages: [roomMsg('a', 100, '最新')] },
          90: { nextTime: 70, messages: [roomMsg('b', 80, '更早')] },
        },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    roomMock.messageFail.add('ch-10001')
    await api.loadMoreHistory()
    expect(api.historyError.value).toBe('消息拉取失败')
    expect(api.chatStatus.value).toBe('ready')
    expect(api.chatStatusText.value).toBe('')
    expect(api.messages.value.map(item => item.text)).toEqual(['最新'])
    roomMock.messageFail.clear()
    await api.loadMoreHistory()
    expect(api.historyError.value).toBe('')
    expect(calls.messageFetched.slice(-2).map(item => item.nextTime)).toEqual([90, 90])
    expect(api.messages.value.map(item => item.text)).toEqual(['更早', '最新'])
  })

  it('换房后旧历史请求失败不覆盖新房间的加载状态和错误', async () => {
    const { api } = await setup({ pocketIds: [10001, 10002] })
    await api.load()
    await api.selectRoom(10001)
    const getMessages = vi.mocked(window.mainAPI.pocketGetRoomMessages)
    let fail!: (reason: Error) => void
    getMessages.mockImplementationOnce(() => new Promise((_, reject) => {
      fail = reject
    }))
    const old = api.loadMoreHistory()
    await api.selectRoom(10002)
    expect(api.loadingMore.value).toBe(false)
    let finish!: () => void
    getMessages.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ nextTime: 0, messages: [] })
    }))
    const pending = api.loadMoreHistory()
    fail(new Error('旧房间错误'))
    await old
    expect(api.loadingMore.value).toBe(true)
    expect(api.historyError.value).toBe('')
    finish()
    await pending
    expect(api.loadingMore.value).toBe(false)
  })

  it('门禁手动重查合并连点，确认放行后恢复原频道', async () => {
    const roomGates: Record<string, PocketRoomGate | null> = {
      small: { kind: 'unknown', status: 0, message: '暂时无法确认入房权限' },
    }
    const { api, calls } = await setup({
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'small' } },
      roomGates,
    })
    await api.load()
    await api.selectRoom(10001)
    await api.setViewMode('small')
    expect(api.smallLocked.value).toBe(true)
    await api.retryRoomMessages()
    expect(calls.messageFetched.some(item => item.channelId === 'small')).toBe(false)
    roomGates.small = null
    await Promise.all([api.retrySmallGate(), api.retrySmallGate()])
    expect(calls.roomGatesForced).toEqual(['small'])
    expect(api.chatStatus.value).toBe('ready')
    expect(api.smallLocked.value).toBe(false)
    expect(api.viewMode.value).toBe('small')
    expect(calls.messageFetched.filter(item => item.channelId === 'small')).toHaveLength(1)
  })

  it('限流提示使用主进程剩余时间，切换错误或卸载后清理计时器', async () => {
    const { useRoomLoadFeedback } = await import('../src/renderer/src/composables/rooms/use-room-load-feedback')
    const message = ref('请求过于频繁（HTTP 429），请在 5 秒后重试')
    const scope = effectScope()
    const timers = vi.getTimerCount()
    const feedback = scope.run(() => useRoomLoadFeedback(() => message.value))!
    expect(feedback.retrySeconds.value).toBe(5)
    await vi.advanceTimersByTimeAsync(2000)
    expect(feedback.retrySeconds.value).toBe(3)
    message.value = '网络错误'
    expect(feedback.retrySeconds.value).toBe(0)
    expect(vi.getTimerCount()).toBe(timers)
    message.value = '请求过于频繁（HTTP 429），请在 15 秒后重试'
    scope.stop()
    expect(vi.getTimerCount()).toBe(timers)
  })

  it('频道解析结果按成员缓存：切回不重复请求', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001, 10002],
    })
    await api.load()
    await api.selectRoom(10001)
    await api.selectRoom(10002)
    await api.selectRoom(10001)

    expect(calls.channelFetched).toEqual([10001, 10002])
  })

  it('轮询增量：只追加新消息，已见消息不重复插入', async () => {
    const { api, calls, digest } = await setup({
      pocketIds: [10001],
      roomPages: { 'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, 'first')] } } },
    })
    await api.load()
    await api.selectRoom(10001)
    expect(digest()).toEqual([['粉丝甲', 'first', 100]])

    // 轮询回包：旧消息 + 一条新的（Once 实现同样要记 calls）
    const messagesMock = vi.mocked(window.mainAPI.pocketGetRoomMessages)
    messagesMock.mockImplementationOnce(async (_channelId: string, _serverId: string, nextTime = 0) => {
      calls.messageFetched.push({ channelId: 'ch-10001', nextTime, scope: 'member' })
      return {
        nextTime: 0,
        messages: [roomMsg('c', 300, 'third'), roomMsg('a', 100, 'first'), roomMsg('b', 200, 'second')],
      }
    })
    await vi.advanceTimersByTimeAsync(5000)

    expect(calls.messageFetched).toHaveLength(2)
    expect(digest()).toEqual([
      ['粉丝甲', 'first', 100],
      ['粉丝甲', 'second', 200],
      ['粉丝甲', 'third', 300],
    ])
  })

  it('加载更早历史：prepend 到消息流头部，游标到头后禁用', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      roomPages: {
        'ch-10001': {
          0: { nextTime: 100, messages: [roomMsg('b', 200, 'newer'), roomMsg('a', 100, 'older')] },
          100: { nextTime: 50, messages: [roomMsg('z', 50, 'oldest')] },
          50: { nextTime: 0, messages: [] },
        },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    expect(api.messages.value.map(item => item.text)).toEqual(['older', 'newer'])
    expect(api.historyExhausted.value).toBe(false)

    await api.loadMoreHistory()
    expect(api.messages.value.map(item => item.text)).toEqual(['oldest', 'older', 'newer'])
    expect(calls.messageFetched.at(-1)).toEqual({ channelId: 'ch-10001', nextTime: 100, scope: 'member' })

    // 更早一页 nextTime=0 + 空页：单次零新增只是 miss（可能是假信号），游标归零转兜底探测
    await api.loadMoreHistory()
    expect(api.historyExhausted.value).toBe(false)
    // 连续两次零新增才认定到头（第二次请求用最早持有消息作探测游标）
    await api.loadMoreHistory()
    expect(api.historyExhausted.value).toBe(true)
  })

  it('轮询回包不写历史游标：上翻不被最新一页游标打断（实测会把游标打回今天致误判到头）', async () => {
    const { api, calls, digest } = await setup({
      pocketIds: [10001],
      roomPages: {
        'ch-10001': {
          0: { nextTime: 100, messages: [roomMsg('a', 100, 'today')] },
          100: { nextTime: 50, messages: [roomMsg('b', 50, 'yesterday')] },
        },
      },
    })
    await api.load()
    await api.selectRoom(10001)

    // 轮询回包带着「最新一页」的游标 500：若被写进 historyCursor，
    // 下次上翻会拉回已持有消息 → 零新增 → 误判到头
    vi.mocked(window.mainAPI.pocketGetRoomMessages).mockImplementationOnce(async (_channelId: string, _serverId: string, nextTime = 0) => {
      calls.messageFetched.push({ channelId: 'ch-10001', nextTime, scope: 'member' })
      return { nextTime: 500, messages: [roomMsg('c', 600, 'newest')] }
    })
    await vi.advanceTimersByTimeAsync(5000)
    expect(digest().at(-1)).toEqual(['粉丝甲', 'newest', 600])

    // 上翻仍用 100，正常拿到昨天那页；到头判定不受轮询干扰
    await api.loadMoreHistory()
    expect(calls.messageFetched.at(-1)).toEqual({ channelId: 'ch-10001', nextTime: 100, scope: 'member' })
    expect(api.messages.value.map(item => item.text)).toEqual(['yesterday', 'today', 'newest'])
    expect(api.historyExhausted.value).toBe(false)
  })

  it('首屏回 nextTime=0 不当到头：上翻用最早持有消息兜底探测（懒服务端假象）', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      roomPages: {
        'ch-10001': {
          0: { nextTime: 0, messages: [roomMsg('a', 500, 'today')] },
          500: { nextTime: 0, messages: [roomMsg('b', 100, 'yesterday')] },
        },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    expect(api.historyExhausted.value).toBe(false)

    // 游标为 0 → 用已持有最早 msgTime 500 兜底，拉到更早一页
    await api.loadMoreHistory()
    expect(calls.messageFetched.at(-1)).toEqual({ channelId: 'ch-10001', nextTime: 500, scope: 'member' })
    expect(api.messages.value.map(item => item.text)).toEqual(['yesterday', 'today'])
    expect(api.historyExhausted.value).toBe(false)

    // 真到头：再探测（兜底 100）连续两次零新增后锁定
    await api.loadMoreHistory()
    expect(api.historyExhausted.value).toBe(false)
    await api.loadMoreHistory()
    expect(api.historyExhausted.value).toBe(true)
  })

  it('切人：清空消息流并重新加载新房间', async () => {
    const { api, calls, digest } = await setup({
      pocketIds: [10001, 10002],
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '甲房间')] } },
        'ch-10002': { 0: { nextTime: 0, messages: [roomMsg('b', 100, '乙房间')] } },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    expect(digest()).toEqual([['粉丝甲', '甲房间', 100]])

    await api.selectRoom(10002)
    expect(digest()).toEqual([['粉丝甲', '乙房间', 100]])
    expect(calls.messageFetched.map(item => item.channelId)).toEqual(['ch-10001', 'ch-10002'])
  })

  it('消息范围切换：重拉当前房间并换接口；官方账号发言只在「全部消息」出现', async () => {
    // homeowner 接口会混入官方系统账号 121569667 的发言（真实行为）
    const officialMsg = {
      ...roomMsg('a', 100, '官方通知', '口袋官方'),
      extInfo: JSON.stringify({ user: { userId: 121569667, nickName: '口袋官方', level: 0 } }),
    }
    const { api, calls, digest } = await setup({
      pocketIds: [10001],
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('b', 200, '成员发言'), officialMsg] } },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    // 默认 member 档：官方系统账号被过滤
    expect(digest()).toEqual([['粉丝甲', '成员发言', 200]])
    const epochBefore = api.chatEpoch.value

    api.messageScope.value = 'all'
    // watch 回调里重载有 await，须把微任务队列冲干净再断言
    await vi.advanceTimersByTimeAsync(0)
    // 同频道两接口口径不同，切档即重拉（去重键/游标随重载复位）
    expect(api.chatStatus.value).toBe('ready')
    // 新口径是整批替换而非追加：换批代号要推进，房间页据此不把整屏闪成「刚到」
    expect(api.chatEpoch.value).toBe(epochBefore + 1)
    expect(digest()).toEqual([
      ['口袋官方', '官方通知', 100],
      ['粉丝甲', '成员发言', 200],
    ])
    expect(calls.messageFetched.map(item => item.scope)).toEqual(['member', 'all'])
  })

  it('切消息范围不重拉精华、不重解析频道：只换消息流的口径', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      roomPages: { 'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '留言')] } } },
      essencePages: { 'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('e', 90, '精华留言')] } } },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.essenceFetched).toEqual([{ channelId: 'ch-10001', nextTime: 0 }])

    api.messageScope.value = 'all'
    await vi.advanceTimersByTimeAsync(0)

    // 精华按频道取、与消息范围无关：重载不该清空或重拉（清了顶部条会闪一下）
    expect(calls.essenceFetched).toEqual([{ channelId: 'ch-10001', nextTime: 0 }])
    expect(api.essenceMessages.value.map(item => item.text)).toEqual(['精华留言'])
    // 频道未变，不走重新解析
    expect(calls.channelFetched).toEqual([10001])
    expect(calls.messageFetched.map(item => item.scope)).toEqual(['member', 'all'])
  })

  it('切消息范围后新一页为空：清空旧口径的消息，不留残影', async () => {
    const { api } = await setup({
      pocketIds: [10001],
      roomPagesByScope: {
        member: { 'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '只看成员能看到的')] } } },
        all: { 'ch-10001': { 0: { nextTime: 0, messages: [] } } },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    expect(api.messages.value).toHaveLength(1)

    api.messageScope.value = 'all'
    await vi.advanceTimersByTimeAsync(0)

    // 重载保留旧消息直到回包，回包为空则必须以空列表落地
    expect(api.messages.value).toEqual([])
    expect(api.chatStatus.value).toBe('ready')
  })

  it('切消息范围失败：清空消息并置错误态，精华保留', async () => {
    const { api } = await setup({
      pocketIds: [10001],
      messageFailScope: 'all',
      roomPages: { 'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '只看成员能看到的')] } } },
      essencePages: { 'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('e', 90, '精华留言')] } } },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.chatStatus.value).toBe('ready')
    const timers = vi.getTimerCount()

    api.messageScope.value = 'all'
    expect(vi.getTimerCount()).toBe(timers - 1)
    await vi.advanceTimersByTimeAsync(0)

    // 旧口径的内容留在新档位下会被读成「这一档就这些」，失败即清空
    expect(api.messages.value).toEqual([])
    expect(api.chatStatus.value).toBe('error')
    expect(api.essenceMessages.value.map(item => item.text)).toEqual(['精华留言'])
    expect(vi.getTimerCount()).toBe(timers - 1)
    api.messageScope.value = 'member'
    await vi.advanceTimersByTimeAsync(0)
    expect(api.chatStatus.value).toBe('ready')
    expect(vi.getTimerCount()).toBe(timers)
  })

  it('已解锁时在大房间直接显示小房间提醒开关，不需要先读取小房间消息', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.viewMode.value).toBe('room')
    expect(api.smallAlertsAvailable.value).toBe(true)
    expect(calls.messageFetched.map(call => call.channelId)).toEqual(['ch-10001'])
    await api.setViewMode('small')
    expect(api.smallAlertsAvailable.value).toBe(true)
    await api.setViewMode('room')
    expect(api.smallAlertsAvailable.value).toBe(true)
    const messages = api.messages.value
    expect(api.handleSmallRoomAccessDenied({ channelId: 'ch-10001-small' }, new Error('暂无权限访问该频道'))).toBe(true)
    expect(api.smallAlertsAvailable.value).toBe(false)
    expect(api.messages.value).toBe(messages)
    expect(api.chatStatus.value).toBe('ready')
  })

  it('在大房间解锁状态未知、门禁拦截或频道关闭时不显示小房间提醒开关', async () => {
    const { api } = await setup({
      pocketIds: [10001, 10002, 10003],
      smallChannels: {
        10001: { serverId: 's1', channelId: 'small1' },
        10002: { serverId: 's2', channelId: 'small2' },
        10003: { serverId: 's3', channelId: 'small3', closed: true },
      },
      roomGates: {
        small1: { kind: 'unknown', status: 500, message: '未知' },
        small2: { kind: 'chicken-leg', status: 2002, message: '未解锁' },
      },
    })
    await api.load()
    for (const id of [10001, 10002, 10003]) {
      await api.selectRoom(id)
      await vi.advanceTimersByTimeAsync(0)
      expect(api.viewMode.value).toBe('room')
      expect(api.smallAlertsAvailable.value).toBe(false)
    }
  })

  it('点击小房间通知只进入对应的已解锁频道，若重锁或换房则不打开小房间', async () => {
    const roomGates: Record<string, PocketRoomGate | null> = {}
    const { api, calls } = await setup({
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } },
      roomGates,
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '大房间留言')] } },
        'ch-10001-small': { 0: { nextTime: 0, messages: [roomMsg('s', 300, '小房间密语')] } },
      },
    })
    await api.load()
    await api.selectRoom(10001, 'ch-10001-small')
    expect(api.viewMode.value).toBe('small')
    expect(api.smallAlertsAvailable.value).toBe(true)
    expect(calls.messageFetched.map(c => c.channelId)).toEqual(['ch-10001-small'])
    roomGates['ch-10001-small'] = { kind: 'chicken-leg', status: 2002, message: '需要权限' }
    await api.selectRoom(10001, 'ch-10001-small')
    expect(api.viewMode.value).toBe('room')
    expect(api.smallAlertsAvailable.value).toBe(false)
    await api.selectRoom(10001, 'old-channel')
    expect(api.viewMode.value).toBe('room')
    expect(calls.messageFetched.map(c => c.channelId)).toEqual(['ch-10001-small', 'ch-10001', 'ch-10001'])
  })

  it('小房间视图下切消息范围：留在小房间，只换拉取口径（回归：原先被弹回大房间）', async () => {
    const { api, calls, digest } = await setup({
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } },
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '大房间留言')] } },
        'ch-10001-small': { 0: { nextTime: 0, messages: [roomMsg('s', 300, '小房间密语')] } },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    // 小房间频道是 selectRoom 里 fire-and-forget 发现的，冲一遍微任务
    await vi.advanceTimersByTimeAsync(0)
    expect(api.smallChannel.value?.channelId).toBe('ch-10001-small')

    await api.setViewMode('small')
    expect(api.viewMode.value).toBe('small')
    expect(digest()).toEqual([['粉丝甲', '小房间密语', 300]])

    api.messageScope.value = 'all'
    await vi.advanceTimersByTimeAsync(0)

    // 范围切换只换口径：视图仍在小房间，拉的也还是小房间频道
    expect(api.viewMode.value).toBe('small')
    expect(digest()).toEqual([['粉丝甲', '小房间密语', 300]])
    expect(calls.messageFetched.map(item => [item.channelId, item.scope])).toEqual([
      ['ch-10001', 'member'],
      ['ch-10001-small', 'member'],
      ['ch-10001-small', 'all'],
    ])
  })

  it('小房间被暗号拦下时切消息范围：仍留在小房间（暗号层展示，不发小房间消息请求）', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } },
      roomQuestions: { 'ch-10001-small': { questionId: 'q1', question: '暗号是什么？' } },
      roomPages: { 'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '大房间留言')] } } },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.smallRequiresAnswer.value).toBe(true)

    await api.setViewMode('small')
    expect(api.viewMode.value).toBe('small')
    expect(api.smallLocked.value).toBe(true)

    api.messageScope.value = 'all'
    await vi.advanceTimersByTimeAsync(0)

    expect(api.viewMode.value).toBe('small')
    expect(api.smallLocked.value).toBe(true)
    // 锁定态本来就不拉小房间消息；切范围同样不该回落大房间重拉
    expect(calls.messageFetched.map(item => item.channelId)).toEqual(['ch-10001'])
  })

  it('小房间被房主更新（打开即「频道不存在」）：作废归属、退回大房间，不留在错误页', async () => {
    const { api, calls, digest } = await setup({
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } },
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '大房间留言')] } },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.smallChannel.value?.channelId).toBe('ch-10001-small')

    // 房主更新小房间：旧频道随即被删，拉消息回「频道不存在」
    roomMock.channelMissing.add('ch-10001-small')
    await api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(0)

    // 通知主进程作废归属（下一轮检测重新枚举），入口收起、视图回大房间
    expect(calls.smallChannelInvalidated).toEqual([10001])
    expect(api.smallChannel.value).toBeNull()
    expect(api.viewMode.value).toBe('room')
    expect(api.chatStatus.value).toBe('ready')
    expect(digest()).toEqual([['粉丝甲', '大房间留言', 100]])
  })

  it('点击旧通知后原小房间在拉消息时失效：退回大房间，不读新频道，仍可手动进入', async () => {
    const { api, calls, digest } = await setup({
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'old-small' } },
      refreshSmallChannels: { 10001: { serverId: 'srv-10001', channelId: 'new-small' } },
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '大房间留言')] } },
        'new-small': { 0: { nextTime: 0, messages: [roomMsg('n', 300, '新频道留言')] } },
      },
    })
    await api.load()
    roomMock.channelMissing.add('old-small')
    await api.selectRoom(10001, 'old-small')
    await vi.advanceTimersByTimeAsync(0)
    expect(api.viewMode.value).toBe('room')
    expect(digest()).toEqual([['粉丝甲', '大房间留言', 100]])
    expect(calls.messageFetched.map(call => call.channelId)).toEqual(['old-small', 'ch-10001'])
    expect(calls.essenceFetched.map(call => call.channelId)).not.toContain('new-small')
    expect(calls.qchatEntered.map(call => call.channelId)).toEqual(['ch-10001'])
    expect(api.smallChannel.value?.channelId).toBe('new-small')

    await api.setViewMode('small')
    expect(api.viewMode.value).toBe('small')
    expect(digest()).toEqual([['粉丝甲', '新频道留言', 300]])
  })

  it('小房间旧频道失效且房主已换新：作废后立刻重新发现，自动切到新频道', async () => {
    const { api, calls, digest } = await setup({
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } },
      refreshSmallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small-new' } },
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '大房间留言')] } },
        'ch-10001-small-new': { 0: { nextTime: 0, messages: [roomMsg('n', 300, '新房主频道留言')] } },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.smallChannel.value?.channelId).toBe('ch-10001-small')

    // 房主换掉了小房间：旧频道回「频道不存在」
    roomMock.channelMissing.add('ch-10001-small')
    await api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(0)

    // 作废后强制重新发现：拿到新频道就直接切进去，不退回大房间
    expect(calls.smallChannelInvalidated).toEqual([10001])
    expect(calls.smallChannelRefreshed).toEqual([
      { userId: 10001, force: false },
      { userId: 10001, force: true },
    ])
    expect(api.smallChannel.value?.channelId).toBe('ch-10001-small-new')
    expect(api.viewMode.value).toBe('small')
    expect(api.chatStatus.value).toBe('ready')
    expect(digest()).toEqual([['粉丝甲', '新房主频道留言', 300]])
  })

  it('小房间尚未发现时不缓存「没有」：主进程枚举发现后，再次选中即可显示入口', async () => {
    const smallChannels: Record<number, { serverId: string, channelId: string }> = {}
    const { api } = await setup({
      pocketIds: [10001, 10002],
      smallChannels,
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '大房间留言')] } },
        'ch-10002': { 0: { nextTime: 0, messages: [roomMsg('b', 110, '另一人留言')] } },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.smallChannel.value).toBeNull()

    // 主进程这一轮自愈发现了小房间（房主刚更新过频道）
    smallChannels[10001] = { serverId: 'srv-10001', channelId: 'ch-10001-small' }
    await api.selectRoom(10002)
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    expect(api.smallChannel.value?.channelId).toBe('ch-10001-small')
  })

  it('同房重选会校正小房间：房主刚换的新频道不用切走再回来', async () => {
    const smallChannels = { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } }
    const { api, calls } = await setup({
      pocketIds: [10001],
      smallChannels,
      roomPages: { 'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '大房间留言')] } } },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.smallChannel.value?.channelId).toBe('ch-10001-small')
    const fetchedBefore = calls.messageFetched.length

    // 房主换掉了小房间：主进程重新枚举，本地缓存还是旧频道
    smallChannels[10001] = { serverId: 'srv-10001', channelId: 'ch-10001-small-new' }
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    // 消息流原地不动，只把小房间入口校正到新频道（force：绕过主进程的发现间隔）
    expect(calls.messageFetched.length).toBe(fetchedBefore)
    expect(calls.smallChannelRefreshed.at(-1)).toEqual({ userId: 10001, force: true })
    expect(api.smallChannel.value?.channelId).toBe('ch-10001-small-new')
  })

  /** 小房间暗号用例的公共假环境：10001 的小房间被暗号拦着（答案 open-sesame），10002 另有暗号 */
  function smallRoomAnswerFixture() {
    return {
      pocketIds: [10001, 10002],
      smallChannels: {
        10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' },
        10002: { serverId: 'srv-10002', channelId: 'ch-10002-small' },
      },
      roomQuestions: {
        'ch-10001-small': { questionId: 'q1', question: '暗号是什么？' },
        'ch-10002-small': { questionId: 'q2', question: '暗号是什么？' },
      },
      roomAnswers: { 'ch-10001-small': 'open-sesame' },
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '大房间留言')] } },
        'ch-10002': { 0: { nextTime: 0, messages: [roomMsg('b', 110, '另一人留言')] } },
        'ch-10001-small': { 0: { nextTime: 0, messages: [roomMsg('s', 300, '小房间密语')] } },
      },
    } satisfies SetupOptions
  }

  it('关闭小房间不污染大房间关闭态：按频道分别判定，切视图互不串台', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      smallChannels: {
        10001: { serverId: 'srv-10001', channelId: 'ch-10001-small', closed: true },
      },
      roomPermissions: {
        'ch-10001': { sendText: true, cdTime: 10, roomRole: '0', followFlag: true, hasMsgBoard: true },
        'ch-10001-small': { sendText: false, cdTime: 30, roomRole: '0', followFlag: true, hasMsgBoard: false },
      },
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '大房间留言')] } },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    expect(api.smallRoomClosed.value).toBe(true)
    expect(api.roomClosed.value).toBe(false)
    expect(api.isRoomClosedOf(10001)).toBe(false)
    expect(calls.roomGatesFetched).not.toContain('ch-10001-small')

    await api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(50)
    expect(api.roomClosed.value).toBe(true)
    expect(api.isRoomClosedOf(10001)).toBe(false)

    await api.setViewMode('room')
    await vi.advanceTimersByTimeAsync(50)
    expect(api.roomClosed.value).toBe(false)
  })

  it('官方账号副频道 hasMsgBoard=0 是禁言不是关闭：不标关闭、权限正常生效', async () => {
    const { api } = await setup({
      pocketIds: [63],
      officials: { 63: { name: '袋王', avatar: '' } },
      smallChannels: {
        63: {
          serverId: 'srv-63',
          channelId: 'ch-63-announce',
          channelPocketType: 1,
          pocketAccessMode: 0,
        },
      },
      roomPermissions: {
        'ch-63': { sendText: false, cdTime: 10, roomRole: '0', followFlag: false, hasMsgBoard: false },
        'ch-63-announce': { sendText: false, cdTime: 30, roomRole: '0', followFlag: false, hasMsgBoard: false },
      },
    })
    await api.load()
    await api.selectRoom(63)
    await vi.advanceTimersByTimeAsync(50)
    expect(api.isOfficialAccount(63)).toBe(true)
    expect(api.roomClosed.value).toBe(false)
    expect(api.smallRoomClosed.value).toBe(false)

    await api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(50)
    expect(api.roomClosed.value).toBe(false)
    expect(api.smallRoomClosed.value).toBe(false)
    expect(api.canSpeak.value).toBe(false)
  })

  it('频道名回退：server/detail 未取到时用 room/info channelName（大小房间通用）', async () => {
    const { api } = await setup({
      pocketIds: [10001],
      smallChannels: {
        10001: { serverId: 'srv-10001', channelId: 'ch-10001-small', channelName: '小房间缓存名' },
      },
      roomPermissions: {
        'ch-10001': {
          sendText: true,
          cdTime: 10,
          roomRole: '0',
          followFlag: false,
          hasMsgBoard: true,
          channelId: 'ch-10001',
          channelName: '大房间 room/info 名',
        },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)

    expect(api.roomChannelName.value).toBe('大房间 room/info 名')
    expect(api.smallChannelName.value).toBe('小房间缓存名')
  })

  it('小房间未解锁时展示最新消息预览（来自未读镜像）', async () => {
    const { api, setPreviews } = await setup({
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } },
      roomGates: {
        'ch-10001-small': { kind: 'chicken-leg', status: 2002, message: '最近30天内赠送过鸡腿礼物可访问频道' },
      },
    })
    setPreviews([{
      channelId: 'ch-10001-small',
      starName: '粉丝甲',
      msgContent: JSON.stringify({ messageType: 'TEXT', text: '小房间最新一条' }),
    }])
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    expect(api.smallRoomPreview.value).toEqual({
      text: '小房间最新一条',
      starName: '粉丝甲',
      msgTime: 0,
    })
  })

  it('鸡腿门禁只取门禁定性，不拉暗号问题（省掉必失败的 room/info）', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } },
      roomGates: {
        'ch-10001-small': { kind: 'chicken-leg', status: 2002, message: '最近30天内赠送过鸡腿礼物可访问频道' },
      },
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '大房间留言')] } },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.smallGateNotice.value).toMatchObject({ kind: 'chicken-leg' })
    expect(api.smallQuestion.value).toBeNull()
    expect(calls.roomGatesFetched).toContain('ch-10001-small')

    await api.setViewMode('small')
    expect(api.smallLocked.value).toBe(true)
    expect(api.smallQuestion.value).toBeNull()
  })

  it('普通进房等待门禁结果：门禁未返回前不发小房间 HTTP 消息、不订阅 QChat', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } },
      roomQuestions: { 'ch-10001-small': { questionId: 'q1', question: '暗号是什么？' } },
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '大房间留言')] } },
      },
    })
    await api.load()
    const pendingInspect = Promise.withResolvers<Awaited<ReturnType<typeof window.mainAPI.pocketInspectRoomChannel>>>()
    vi.mocked(window.mainAPI.pocketInspectRoomChannel).mockImplementationOnce(async () => pendingInspect.promise)
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    const entering = api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(0)

    // 门禁结果未返回：处于锁定/等待态，但不会提前请求小房间消息或订阅 QChat
    expect(api.smallLocked.value).toBe(true)
    expect(calls.messageFetched.some(item => item.channelId === 'ch-10001-small')).toBe(false)
    expect(calls.qchatEntered.some(item => item.channelId === 'ch-10001-small')).toBe(false)

    pendingInspect.resolve({
      status: 'gated',
      gate: { kind: 'question', status: 2001, message: '' },
      question: { questionId: 'q1', question: '暗号是什么？' },
    })
    await vi.advanceTimersByTimeAsync(0)
    await entering
    await vi.advanceTimersByTimeAsync(0)

    expect(api.smallRequiresAnswer.value).toBe(true)
    expect(api.smallLocked.value).toBe(true)
    expect(calls.messageFetched.some(item => item.channelId === 'ch-10001-small')).toBe(false)
    expect(calls.qchatEntered.some(item => item.channelId === 'ch-10001-small')).toBe(false)
  })

  it('门禁查询失败：暂停普通进房并展示未知门禁，不提前拉消息', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } },
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '大房间留言')] } },
        'ch-10001-small': { 0: { nextTime: 0, messages: [roomMsg('s', 300, '不应拉取')] } },
      },
    })
    await api.load()
    vi.mocked(window.mainAPI.pocketInspectRoomChannel).mockRejectedValue(new Error('room/info 超时'))
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    await api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(0)

    expect(api.smallLocked.value).toBe(true)
    expect(api.smallGateNotice.value).toMatchObject({ kind: 'unknown', message: '暂时无法确认入房权限，请重试' })
    expect(calls.messageFetched.some(item => item.channelId === 'ch-10001-small')).toBe(false)
    expect(calls.qchatEntered.some(item => item.channelId === 'ch-10001-small')).toBe(false)
  })

  it('解锁态绑定 questionId：换题后旧题答案不再免验证', async () => {
    const { isSmallRoomUnlocked, markSmallRoomUnlocked } = await import('@renderer/utils/small-room-unlock')
    markSmallRoomUnlocked('ch-q', 'q1')
    expect(isSmallRoomUnlocked('ch-q', 'q1')).toBe(true)
    expect(isSmallRoomUnlocked('ch-q', 'q2')).toBe(false)
    expect(isSmallRoomUnlocked('ch-q')).toBe(true)
  })

  it('答题校验期间切房：服务端通过后仍记录解锁态，但不打开旧频道', async () => {
    const { api, calls } = await setup(smallRoomAnswerFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    await api.setViewMode('small')
    const answer = Promise.withResolvers<{ ok: boolean, via: 'server' }>()
    vi.mocked(window.mainAPI.pocketCheckRoomAnswer).mockReturnValueOnce(answer.promise)
    const pending = api.unlockSmall('open-sesame')
    await vi.advanceTimersByTimeAsync(0)
    await api.selectRoom(10002)
    await vi.advanceTimersByTimeAsync(0)
    vi.mocked(window.mainAPI.pocketInspectRoomChannel).mockResolvedValueOnce({ status: 'ok', meta: { channelId: 'ch-10001-small', serverId: '', ownerId: 0, hasMsgBoard: true }, permission: { channelId: 'ch-10001-small', sendText: true, cdTime: 0, roomRole: '0', followFlag: true, hasMsgBoard: true }, closed: false })
    answer.resolve({ ok: true, via: 'server' })
    await expect(pending).resolves.toMatchObject({ ok: true })

    const { isSmallRoomUnlocked } = await import('@renderer/utils/small-room-unlock')
    expect(isSmallRoomUnlocked('ch-10001-small', 'q1')).toBe(true)
    expect(calls.messageFetched.some(item => item.channelId === 'ch-10001-small')).toBe(false)

    // 切回原小房间时应命中已清空的门禁缓存，不再残留旧题面
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    await api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(0)
    expect(api.smallLocked.value).toBe(false)
    expect(api.smallQuestion.value).toBeNull()
  })

  it('同一频道换题后重新验证，之前通过的题目不再放行', async () => {
    const fixture = smallRoomAnswerFixture()
    const { api } = await setup(fixture)
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    await api.setViewMode('small')
    expect((await api.unlockSmall('open-sesame')).ok).toBe(true)
    fixture.roomQuestions['ch-10001-small'] = { questionId: 'q3', question: '新问题' }
    ;(fixture as SetupOptions).gateAfterAnswer = {
      'ch-10001-small': { kind: 'question', status: 2001, message: '' },
    }
    vi.setSystemTime(Date.now() + 310000)
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.smallQuestion.value?.questionId).toBe('q3')
    expect(api.smallLocked.value).toBe(true)
    expect(api.messages.value).toEqual([])
  })

  it('已解锁房间同房静默复查：不进入加载锁定，未知失败不清空已打开的房间', async () => {
    const fixture = smallRoomAnswerFixture()
    const { api } = await setup(fixture)
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    await api.setViewMode('small')
    expect((await api.unlockSmall('open-sesame')).ok).toBe(true)
    const opened = api.messages.value.map(item => item.text)
    expect(opened).toContain('小房间密语')

    // 门禁回包在途：不显示 loading，不收起消息
    const pendingInspect = Promise.withResolvers<Awaited<ReturnType<typeof window.mainAPI.pocketInspectRoomChannel>>>()
    vi.mocked(window.mainAPI.pocketInspectRoomChannel).mockReturnValueOnce(pendingInspect.promise)
    vi.setSystemTime(Date.now() + 310_000)
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.smallQuestionLoading.value).toBe(false)
    expect(api.smallLocked.value).toBe(false)
    expect(api.messages.value.map(item => item.text)).toEqual(opened)
    pendingInspect.resolve({ status: 'ok', meta: { channelId: 'ch-10001-small', serverId: '', ownerId: 0, hasMsgBoard: true }, permission: { channelId: 'ch-10001-small', sendText: true, cdTime: 0, roomRole: '0', followFlag: true, hasMsgBoard: true }, closed: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(api.smallLocked.value).toBe(false)

    // 复查返回未知错误：保留已解锁房间与消息，不误锁
    ;(fixture as SetupOptions).gateAfterAnswer = {
      'ch-10001-small': { kind: 'unknown', status: 500, message: '临时失败' },
    }
    vi.setSystemTime(Date.now() + 310_000)
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.smallGateNotice.value).toBeNull()
    expect(api.smallLocked.value).toBe(false)
    expect(api.messages.value.map(item => item.text)).toEqual(opened)
  })

  it('小房间门禁直接回报已关闭：显示关闭态，不拉消息或订阅', async () => {
    const id = 'ch-10001-small'
    const { api, calls } = await setup({
      ...smallRoomAnswerFixture(),
      roomGates: { [id]: { kind: 'unknown', status: 500, message: '房间已关闭' } },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.smallRoomClosed.value).toBe(true)
    expect(api.roomClosed.value).toBe(false)

    await api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(0)
    expect(api.roomClosed.value).toBe(true)
    expect(api.smallLocked.value).toBe(false)
    expect(api.smallGateNotice.value).toBeNull()
    expect(api.chatStatus.value).toBe('ready')
    expect(calls.messageFetched.map(item => item.channelId)).not.toContain(id)
    expect(calls.essenceFetched.map(item => item.channelId)).not.toContain(id)
    expect(calls.qchatEntered.map(item => item.channelId)).not.toContain(id)
  })

  it('已关闭小房间在 TTL 内重查直接复用关闭快照：不删除缓存、不闪回加载态', async () => {
    const id = 'ch-10001-small'
    const { api, calls } = await setup({
      ...smallRoomAnswerFixture(),
      roomGates: { [id]: { kind: 'unknown', status: 500, message: '房间已关闭' } },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    await api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(0)
    expect(api.smallRoomClosed.value).toBe(true)

    const fetched = calls.roomGatesFetched.length
    let closedFlaked = false
    let loadingFlaked = false
    const stopClosed = watch(api.smallRoomClosed, (closed) => {
      if (!closed)
        closedFlaked = true
    }, { flush: 'sync' })
    const stopLoading = watch(api.smallQuestionLoading, (loading) => {
      if (loading)
        loadingFlaked = true
    }, { flush: 'sync' })
    // 同房重选会触发一次门禁复查（非 force）：TTL 内的关闭快照应直接命中
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    stopClosed()
    stopLoading()
    expect(calls.roomGatesFetched.length).toBe(fetched)
    expect(closedFlaked).toBe(false)
    expect(loadingFlaked).toBe(false)
    expect(api.smallRoomClosed.value).toBe(true)
    expect(api.smallLocked.value).toBe(false)
  })

  it('解锁一次后同会话内免校验：判错不放行、切走成员再回来不重锁', async () => {
    const { api, calls, digest } = await setup(smallRoomAnswerFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    await api.setViewMode('small')
    expect(api.smallLocked.value).toBe(true)

    // 判错不放行，也不写进解锁表
    expect((await api.unlockSmall('乱猜')).ok).toBe(false)
    expect(api.smallLocked.value).toBe(true)
    // 判对即解锁并当场拉出小房间消息
    expect((await api.unlockSmall('open-sesame')).ok).toBe(true)
    expect(api.smallLocked.value).toBe(false)
    expect(digest()).toEqual([['粉丝甲', '小房间密语', 300]])

    await api.setViewMode('room')
    expect(api.smallAlertsAvailable.value).toBe(true)
    // 切到别的成员（其小房间另有暗号）再切回来：仍免校验，不该再要一次
    await api.selectRoom(10002)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.smallAlertsAvailable.value).toBe(false)
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.smallAlertsAvailable.value).toBe(true)
    await api.setViewMode('small')
    expect(api.smallLocked.value).toBe(false)
    expect(calls.answerChecks.map(item => item.answer)).toEqual(['乱猜', 'open-sesame'])
  })

  it('页面层重建（Rooms 实例重挂载）后仍免校验：解锁态活在模块级单例', async () => {
    const { api, calls, newInstance } = await setup(smallRoomAnswerFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    await api.setViewMode('small')
    expect((await api.unlockSmall('open-sesame')).ok).toBe(true)

    // App.vue 捕获渲染错误会 pageLayerKey += 1 重建整棵 <KeepAlive>：实例是新的，进程没重启
    const fresh = newInstance()
    await fresh.load()
    await fresh.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    await fresh.setViewMode('small')
    expect(fresh.smallLocked.value).toBe(false)
    expect(fresh.messages.value.map(item => [item.nick, item.text, item.msgTime]))
      .toEqual([['粉丝甲', '小房间密语', 300]])
    // 全程只有第一次那一声校验
    expect(calls.answerChecks.map(item => item.answer)).toEqual(['open-sesame'])
  })

  it('答题通过后短轮询确认门禁解除：延迟生效时等确认后才解锁', async () => {
    const { api, calls, digest } = await setup({
      ...smallRoomAnswerFixture(),
      gateAfterAnswerSequence: {
        'ch-10001-small': [
          { kind: 'question', status: 2001, message: '回答后尚未生效' },
          null,
        ],
      },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    await api.setViewMode('small')
    expect(api.smallLocked.value).toBe(true)

    const pending = api.unlockSmall('open-sesame')
    await vi.advanceTimersByTimeAsync(0)
    // 第一次 force 查询仍被拦：还没确认，不提前放行
    expect(api.smallLocked.value).toBe(true)
    expect(digest()).toEqual([])

    await vi.advanceTimersByTimeAsync(750)
    await expect(pending).resolves.toMatchObject({ ok: true })
    expect(api.smallLocked.value).toBe(false)
    expect(digest()).toEqual([['粉丝甲', '小房间密语', 300]])
    expect(calls.roomGatesForced.filter(id => id === 'ch-10001-small')).toHaveLength(2)
  })

  it('轮询结束门禁仍未解除：返回失败且不放行，不拉小房间消息', async () => {
    const { api, calls } = await setup({
      ...smallRoomAnswerFixture(),
      gateAfterAnswer: {
        'ch-10001-small': { kind: 'question', status: 2001, message: '回答后尚未生效' },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    await api.setViewMode('small')

    const pending = api.unlockSmall('open-sesame')
    await vi.advanceTimersByTimeAsync(2000)
    await expect(pending).resolves.toMatchObject({ ok: false, message: '回答后尚未生效' })
    expect(api.smallLocked.value).toBe(true)
    expect(calls.roomGatesForced.filter(id => id === 'ch-10001-small')).toHaveLength(3)
    expect(calls.messageFetched.some(item => item.channelId === 'ch-10001-small')).toBe(false)
    const { isSmallRoomUnlocked } = await import('@renderer/utils/small-room-unlock')
    expect(isSmallRoomUnlocked('ch-10001-small')).toBe(false)
  })

  it('消息接口 403：作废解锁、清空消息并停掉轮询，重新上锁；定时重查确认恢复后自动开房', async () => {
    const options: SetupOptions = smallRoomAnswerFixture()
    const { api, calls } = await setup(options)
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    await api.setViewMode('small')
    expect((await api.unlockSmall('open-sesame')).ok).toBe(true)
    expect(api.smallLocked.value).toBe(false)
    const { isSmallRoomUnlocked } = await import('@renderer/utils/small-room-unlock')
    expect(isSmallRoomUnlocked('ch-10001-small')).toBe(true)

    options.messageAccessDenied = { 'ch-10001-small': '暂无权限访问该频道' }
    await vi.advanceTimersByTimeAsync(5000)
    expect(api.smallLocked.value).toBe(true)
    expect(api.smallGateNotice.value).toMatchObject({ kind: 'unknown', status: 403 })
    expect(api.smallGateNotice.value?.message).toContain('暂无权限访问该频道')
    expect(api.messages.value).toEqual([])
    expect(isSmallRoomUnlocked('ch-10001-small')).toBe(false)

    // 403 后按普通 5s 失败重试会继续打消息接口；这里必须停掉轮询
    const afterDenied = calls.messageFetched.length
    await vi.advanceTimersByTimeAsync(15_000)
    expect(calls.messageFetched.length).toBe(afterDenied)
    expect(api.smallLocked.value).toBe(true)
    expect(api.smallAlertsAvailable.value).toBe(false)

    // 服务端恢复后，下一轮 60s 定时重查应清掉 403 重锁并重新拉消息
    delete options.messageAccessDenied
    await vi.advanceTimersByTimeAsync(60_000)
    expect(api.smallGateNotice.value).toBeNull()
    expect(api.smallLocked.value).toBe(false)
    expect(calls.messageFetched.length).toBeGreaterThan(afterDenied)
    expect(api.messages.value.some(item => item.text === '小房间密语')).toBe(true)
  })

  it.each([true, false])('消息 403 后重查遇到 429：冷却结束恢复拒绝提示，明确放行才重开（有放行快照 %s）', async (cached) => {
    const options: SetupOptions = smallRoomAnswerFixture()
    const { api, calls, emitWindowFocus } = await setup(options)
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    await api.setViewMode('small')
    expect((await api.unlockSmall('open-sesame')).ok).toBe(true)

    const channelId = 'ch-10001-small'
    const limited = { [channelId]: '请求过于频繁（HTTP 429），请在 65 秒后重试' }
    options.messageAccessDenied = { [channelId]: '暂无权限访问该频道' }
    if (!cached)
      options.roomPermissionErrors = limited
    await vi.advanceTimersByTimeAsync(5000)
    if (cached) {
      // 403 后立即复核得到 ok，仍须下一次主动检查明确放行。
      expect(api.smallGateNotice.value?.status).toBe(403)
      options.roomPermissionErrors = limited
      await api.retrySmallGate()
    }
    expect(api.smallGateNotice.value?.status).toBe(429)
    expect(api.smallGateRetrySeconds.value).toBe(65)
    const checks = calls.roomGatesForced.length
    const messages = calls.messageFetched.length
    delete options.roomPermissionErrors
    delete options.messageAccessDenied
    emitWindowFocus()
    await api.retrySmallGate()
    await vi.advanceTimersByTimeAsync(64_000)
    expect(api.smallGateRetrySeconds.value).toBe(1)
    expect(calls.roomGatesForced).toHaveLength(checks)
    expect(api.smallAlertsAvailable.value).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(api.smallGateRetrySeconds.value).toBe(0)
    expect(api.smallGateNotice.value).toMatchObject({ status: 403, message: '暂无权限访问该频道' })
    expect(api.smallLocked.value).toBe(true)
    expect(calls.messageFetched).toHaveLength(messages)

    await api.retrySmallGate()
    expect(calls.roomGatesForced).toHaveLength(checks + 1)
    expect(api.smallGateNotice.value).toBeNull()
    expect(api.smallLocked.value).toBe(false)
    expect(api.chatStatus.value).toBe('ready')
    expect(api.messages.value.some(item => item.text === '小房间密语')).toBe(true)
  })

  it('连续两次相同的 429 都会倒计时，切换成员后不会沿用上一间的限流提示', async () => {
    const options: SetupOptions = {
      pocketIds: [10001, 10002],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'small' } },
    }
    const { api } = await setup(options)
    await api.load()
    await api.selectRoom(10001)
    await api.setViewMode('small')
    options.messageAccessDenied = { small: '暂无权限访问该频道' }
    options.roomPermissionErrors = { small: '请求过于频繁（HTTP 429），请在 5 秒后重试' }
    await vi.advanceTimersByTimeAsync(5000)
    expect(api.smallGateRetrySeconds.value).toBe(5)
    await vi.advanceTimersByTimeAsync(5000)
    expect(api.smallGateNotice.value?.status).toBe(403)
    await api.retrySmallGate()
    expect(api.smallGateRetrySeconds.value).toBe(5)
    await api.selectRoom(10002)
    expect(api.smallGateRetrySeconds.value).toBe(0)
    expect(api.smallGateNotice.value).toBeNull()
  })

  it('不可作答门禁在页面可见时每 60s 重查：门槛解除后自动放行', async () => {
    const options: SetupOptions = {
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } },
      roomGates: {
        'ch-10001-small': { kind: 'chicken-leg', status: 2002, message: '最近30天内赠送过鸡腿礼物可访问频道' },
      },
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '大房间留言')] } },
        'ch-10001-small': { 0: { nextTime: 0, messages: [roomMsg('s', 300, '小房间密语')] } },
      },
    }
    const { api, calls } = await setup(options)
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    await api.setViewMode('small')
    expect(api.smallLocked.value).toBe(true)

    // 未解除：60s 重查一次，但仍锁定、不拉消息
    await vi.advanceTimersByTimeAsync(60_000)
    expect(api.smallLocked.value).toBe(true)
    expect(calls.roomGatesForced.filter(id => id === 'ch-10001-small').length).toBeGreaterThanOrEqual(1)
    expect(calls.messageFetched.some(item => item.channelId === 'ch-10001-small')).toBe(false)

    // 门槛解除（服务端 room/info 恢复 200）：下一轮自动清门禁并加载消息
    delete options.roomGates!['ch-10001-small']
    await vi.advanceTimersByTimeAsync(60_000)
    expect(api.smallLocked.value).toBe(false)
    expect(api.smallGateNotice.value).toBeNull()
    expect(api.messages.value.map(item => [item.nick, item.text, item.msgTime]))
      .toEqual([['粉丝甲', '小房间密语', 300]])
  })

  it('不可作答门禁强制重查瞬时失败：保留已确认门禁文案，不降级成未知错误', async () => {
    const options: SetupOptions = {
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } },
      roomGates: {
        'ch-10001-small': { kind: 'chicken-leg', status: 2002, message: '最近30天内赠送过鸡腿礼物可访问频道' },
      },
    }
    const { api } = await setup(options)
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    await api.setViewMode('small')
    expect(api.smallGateNotice.value).toMatchObject({ kind: 'chicken-leg' })

    vi.mocked(window.mainAPI.pocketInspectRoomChannel).mockRejectedValueOnce(new Error('room/info 超时'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(api.smallLocked.value).toBe(true)
    expect(api.smallGateNotice.value).toMatchObject({
      kind: 'chicken-leg',
      message: '最近30天内赠送过鸡腿礼物可访问频道',
    })
  })

  it('未知门禁重试遇网络失败：刷新为暂时无法确认提示，不误当成已确认门禁保留', async () => {
    const options: SetupOptions = {
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } },
      roomGates: {
        'ch-10001-small': { kind: 'unknown', status: 0, message: '频道不存在' },
      },
    }
    const { api } = await setup(options)
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    await api.setViewMode('small')
    expect(api.smallGateNotice.value).toMatchObject({ kind: 'unknown', message: '频道不存在' })

    vi.mocked(window.mainAPI.pocketInspectRoomChannel).mockRejectedValueOnce(new Error('room/info 超时'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(api.smallGateNotice.value).toMatchObject({
      kind: 'unknown',
      message: '暂时无法确认入房权限，请重试',
    })
  })

  it('不可作答门禁在窗口聚焦时立即重查，解除后自动放行', async () => {
    const options: SetupOptions = {
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } },
      roomGates: {
        'ch-10001-small': { kind: 'chicken-leg', status: 2002, message: '最近30天内赠送过鸡腿礼物可访问频道' },
      },
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '大房间留言')] } },
        'ch-10001-small': { 0: { nextTime: 0, messages: [roomMsg('s', 300, '小房间密语')] } },
      },
    }
    const { api, calls, emitWindowFocus } = await setup(options)
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    await api.setViewMode('small')
    expect(api.smallLocked.value).toBe(true)

    delete options.roomGates!['ch-10001-small']
    emitWindowFocus()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.roomGatesForced).toContain('ch-10001-small')
    expect(api.smallLocked.value).toBe(false)
    expect(api.messages.value.map(item => [item.nick, item.text, item.msgTime]))
      .toEqual([['粉丝甲', '小房间密语', 300]])
  })
})

describe('use-pocket-rooms / 精华消息', () => {
  it('进房拉取精华：按时间倒序，最新一条在最前（顶部条取 [0]）', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      essencePages: {
        'ch-10001': {
          0: { nextTime: 0, messages: [roomMsg('e1', 100, '旧精华'), roomMsg('e2', 300, '新精华')] },
        },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    expect(calls.essenceFetched).toEqual([{ channelId: 'ch-10001', nextTime: 0 }])
    expect(api.essenceMessages.value.map(item => item.text)).toEqual(['新精华', '旧精华'])
    expect(api.essenceExhausted.value).toBe(true)
  })

  it('没有精华：列表为空且不影响消息流', async () => {
    const { api } = await setup({
      pocketIds: [10001],
      roomPages: { 'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, 'hi')] } } },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    expect(api.essenceMessages.value).toEqual([])
    expect(api.essenceExhausted.value).toBe(true)
    expect(api.chatStatus.value).toBe('ready')
    expect(api.messages.value).toHaveLength(1)
  })

  it('精华接口失败：静默降级，房间照常就绪', async () => {
    const { api } = await setup({
      pocketIds: [10001],
      roomPages: { 'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, 'hi')] } } },
    })
    vi.mocked(window.mainAPI.pocketGetRoomEssenceMessages)
      .mockImplementationOnce(async () => {
        throw new Error('精华接口异常')
      })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    expect(api.essenceMessages.value).toEqual([])
    expect(api.chatStatus.value).toBe('ready')
    expect(api.chatStatusText.value).toBe('')
  })

  it('加载更多：按 nextTime 翻页，跨页重复条目只留一份', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      essencePages: {
        'ch-10001': {
          0: { nextTime: 500, messages: [roomMsg('e2', 300, '新精华')] },
          500: { nextTime: 0, messages: [roomMsg('e2', 300, '新精华'), roomMsg('e1', 100, '旧精华')] },
        },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.essenceExhausted.value).toBe(false)

    await api.loadMoreEssence()

    expect(calls.essenceFetched).toEqual([
      { channelId: 'ch-10001', nextTime: 0 },
      { channelId: 'ch-10001', nextTime: 500 },
    ])
    expect(api.essenceMessages.value.map(item => item.text)).toEqual(['新精华', '旧精华'])
    expect(api.essenceExhausted.value).toBe(true)
  })

  it('切房即清空上一个房间的精华', async () => {
    const { api } = await setup({
      pocketIds: [10001, 10002],
      essencePages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('e1', 100, '甲的精华')] } },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.essenceMessages.value).toHaveLength(1)

    await api.selectRoom(10002)
    await vi.advanceTimersByTimeAsync(0)

    expect(api.essenceMessages.value).toEqual([])
  })
})

describe('use-pocket-rooms / 临时房间（成员详情卡入口）', () => {
  /** 详情卡入口带进来的成员：10002 未关注、有大房间；10001 是已关注的且在直播 */
  function tempFixture(pocketIds: number[] = [10001]): SetupOptions {
    return {
      pocketIds,
      livePages: [{ next: '0', liveList: [live('L1', 10001, '甲开播了')] }],
      directory: {
        10001: { realName: '甲', avatar: '/a.jpg', teamName: 'TEAM SII', teamColor: '88ccff' },
        10002: { realName: '乙', avatar: '/b.jpg', teamName: 'TEAM NII', teamColor: 'ffcc88' },
      },
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '甲的留言')] } },
        'ch-10002': { 0: { nextTime: 0, messages: [roomMsg('t', 300, '乙的留言')] } },
      },
    }
  }

  it('打开未关注成员的大房间：左列插入标记临时的条目并置顶、自动选中，不写关注名单', async () => {
    const { api, calls, digest } = await setup(tempFixture())
    await api.load()
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001])

    const result = await api.openTemporaryRoom(10002)

    expect(result).toEqual({ ok: true })
    // 置顶：临时房间排在「正在直播的关注房间」前面
    expect(api.rooms.value.map(room => [room.userId, !!room.temporary, room.nickname]))
      .toEqual([[10002, true, '乙'], [10001, false, '甲']])
    expect(api.selectedRoom.value?.userId).toBe(10002)
    expect(api.chatStatus.value).toBe('ready')
    expect(digest()).toEqual([['粉丝甲', '乙的留言', 300]])
    // 关注的那位在首灌遍历时解析，临时这位按需解析
    expect(calls.channelFetched).toEqual([10001, 10002])
  })

  it('已在关注名单里的成员：不建第二条条目，直接选中关注房间', async () => {
    const { api } = await setup(tempFixture())
    await api.load()

    expect(await api.openTemporaryRoom(10001)).toEqual({ ok: true })

    expect(api.rooms.value.map(room => [room.userId, !!room.temporary])).toEqual([[10001, false]])
    expect(api.rooms.value.some(room => room.temporary)).toBe(false)
    expect(api.selectedRoom.value?.userId).toBe(10001)
  })

  it('与详情卡入口共用频道解析：先探测过的成员打开时不再重复请求', async () => {
    const { api, calls, resolveRoomChannel } = await setup(tempFixture())
    await api.load()

    // 详情卡打开该成员时已探过一次（入口显隐用）
    await resolveRoomChannel(10002)
    await api.openTemporaryRoom(10002)

    expect(calls.channelFetched.filter(id => id === 10002)).toHaveLength(1)
  })

  it('临时房间最多 3 间，刷新、重选和列表排序不改变首次打开顺序，失败或取消不占名额', async () => {
    const { api, calls } = await setup(tempFixture())
    await api.load()
    const ids = [10006, 10003, 10004]
    const temporaryIds = () => api.rooms.value.filter(room => room.temporary).map(room => room.userId).sort()
    for (const id of ids)
      await api.openTemporaryRoom(id)
    await api.load(true)
    await api.openTemporaryRoom(10006)
    expect(calls.channelFetched.filter(id => id === 10006)).toHaveLength(1)
    expect(temporaryIds()).toEqual([...ids].sort())

    const getChannel = vi.mocked(window.mainAPI.pocketGetRoomChannel)
    getChannel.mockResolvedValueOnce({ serverId: '', channelId: '' })
    expect((await api.openTemporaryRoom(10009)).message).toBe('未查询到该成员的大房间')
    getChannel.mockRejectedValueOnce(new Error('网络错误'))
    expect((await api.openTemporaryRoom(10010)).message).toBe('房间查询失败，请稍后重试')
    const controller = new AbortController()
    const opening = api.openTemporaryRoom(10011, undefined, controller.signal)
    controller.abort()
    expect((await opening).ok).toBe(false)
    expect(api.selectedUserId.value).toBe(10006)
    expect(temporaryIds()).toEqual([...ids].sort())

    expect((await api.openTemporaryRoom(10010)).ok).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(temporaryIds()).toEqual([...ids.slice(1), 10010].sort())
    expect(api.rooms.value.some(room => room.userId === 10001)).toBe(true)
    expect(api.selectedUserId.value).toBe(10010)
    expect(calls.qchatEntered.at(-1)?.channelId).toBe('ch-10010')
    expect(calls.qchatLeft).toEqual(calls.qchatEntered.slice(0, -1))

    await api.openTemporaryRoom(10012)
    expect(temporaryIds()).toEqual([...ids.slice(2), 10010, 10012].sort())
    await api.load()
    expect(temporaryIds()).toEqual([...ids.slice(2), 10010, 10012].sort())
  })

  it('关闭非当前临时房间不打断当前消息，也不重复退订；关闭当前房间停止轮询并退订', async () => {
    const { api, calls, digest } = await setup(tempFixture())
    await api.load()
    await api.openTemporaryRoom(10003)
    await api.openTemporaryRoom(10002)
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.qchatLeft.map(item => item.channelId)).toEqual(['ch-10003'])
    api.closeTemporaryRoom(10003)
    api.closeTemporaryRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.rooms.value.map(room => room.userId)).toEqual([10002, 10001])
    expect(api.selectedUserId.value).toBe(10002)
    expect(digest()).toEqual([['粉丝甲', '乙的留言', 300]])
    expect(calls.qchatLeft.map(item => item.channelId)).toEqual(['ch-10003'])
    const requests = calls.messageFetched.length
    api.closeTemporaryRoom(10002)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls.messageFetched).toHaveLength(requests)
    expect(calls.qchatLeft.map(item => item.channelId)).toEqual(['ch-10003', 'ch-10002'])
    expect(api.selectedUserId.value).toBeNull()
  })

  it('临时房间切到小房间后关闭，退订实际正在使用的小房间频道', async () => {
    const { api, calls } = await setup({
      ...tempFixture(),
      smallChannels: { 10002: { serverId: 'srv-10002', channelId: 'small' } },
    })
    await api.load()
    await api.openTemporaryRoom(10002)
    await vi.advanceTimersByTimeAsync(0)
    await api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.qchatLeft.map(item => item.channelId)).toEqual(['ch-10002'])
    api.closeTemporaryRoom(10002)
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.qchatLeft.map(item => item.channelId)).toEqual(['ch-10002', 'small'])
    expect(api.selectedRoom.value).toBeNull()
    expect(api.viewMode.value).toBe('room')
  })

  it('临时房间订阅未完成就关闭，迟到的订阅成功后仍会退订', async () => {
    const { api, calls } = await setup(tempFixture())
    await api.load()
    const subscription = Promise.withResolvers<{ ok: true }>()
    vi.mocked(window.mainAPI.pocketRoomQChatEnter).mockReturnValueOnce(subscription.promise)
    await api.openTemporaryRoom(10002)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.qchatStatus.value).toBe('connecting')
    api.closeTemporaryRoom(10002)
    subscription.resolve({ ok: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.qchatLeft.map(item => item.channelId)).toEqual(['ch-10002'])
    expect(api.qchatStatus.value).toBe('disconnected')
  })

  it('切房首屏消息失败也退订上一间临时房，重试成功才订阅新频道', async () => {
    const { api, calls } = await setup(tempFixture())
    await api.load()
    await api.openTemporaryRoom(10002)
    await vi.advanceTimersByTimeAsync(0)
    roomMock.messageFail.add('ch-10003')
    await api.openTemporaryRoom(10003)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.chatStatus.value).toBe('error')
    expect(calls.qchatLeft.map(item => item.channelId)).toEqual(['ch-10002'])
    expect(calls.qchatEntered).toHaveLength(1)
    roomMock.messageFail.clear()
    await api.retryRoomMessages()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.qchatEntered.map(item => item.channelId)).toEqual(['ch-10002', 'ch-10003'])
    expect(calls.qchatLeft).toHaveLength(1)
  })

  it('转为关注房间释放名额，退出再登录不恢复临时房间', async () => {
    const { api } = await setup(tempFixture())
    await api.load()
    for (const id of [10002, 10005, 10003])
      await api.openTemporaryRoom(id)
    api.applyRoomFollowSource(10005, 'local')
    await api.openTemporaryRoom(10009)
    expect(api.rooms.value.filter(room => room.temporary)).toHaveLength(3)
    expect(api.rooms.value.find(room => room.userId === 10005)?.temporary).toBe(false)
    expect(api.rooms.value.find(room => room.userId === 10002)?.temporary).toBe(true)
    authMock.setLoggedIn(false)
    await vi.advanceTimersByTimeAsync(0)
    authMock.setLoggedIn(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001])
  })

  it('搜索关闭后迟到的频道结果不会抢走当前会话', async () => {
    const { api } = await setup(tempFixture())
    await api.load()
    await api.selectRoom(10001)
    const controller = new AbortController()
    const opening = api.openTemporaryRoom(10002, undefined, controller.signal)
    controller.abort()
    expect((await opening).ok).toBe(false)
    expect(api.selectedUserId.value).toBe(10001)
    expect(api.rooms.value.some(room => room.temporary)).toBe(false)
  })

  it('查不到大房间：如实返回失败，不插入条目', async () => {
    const { api } = await setup(tempFixture([]))
    await api.load()
    vi.mocked(window.mainAPI.pocketGetRoomChannel)
      .mockImplementationOnce(async () => ({ serverId: '', channelId: '' }))

    const result = await api.openTemporaryRoom(10002)

    expect(result.ok).toBe(false)
    expect(result.message).toBe('未查询到该成员的大房间')
    expect(api.rooms.value).toEqual([])
    expect(api.selectedRoom.value).toBeNull()
  })

  it('未登录：拒绝打开且不发频道请求', async () => {
    authMock.setLoggedIn(false)
    const { api, calls } = await setup(tempFixture())

    const result = await api.openTemporaryRoom(10002)

    expect(result.ok).toBe(false)
    expect(result.message).toBe('登录口袋48账号后才能查看房间')
    expect(calls.channelFetched).toEqual([])
    expect(api.rooms.value).toEqual([])
  })

  it('刷新重建列表后临时条目仍在，选中不被打断', async () => {
    const { api, digest } = await setup(tempFixture())
    await api.load()
    await api.openTemporaryRoom(10002)

    await api.load()

    expect(api.rooms.value.map(room => [room.userId, !!room.temporary])).toEqual([[10002, true], [10001, false]])
    expect(api.rooms.value.find(room => room.userId === 10002)?.temporary).toBe(true)
    expect(api.selectedRoom.value?.userId).toBe(10002)
    expect(digest()).toEqual([['粉丝甲', '乙的留言', 300]])
  })

  it('关闭临时房间：撤掉条目并清空右侧，之后刷新也不会补回来', async () => {
    const { api } = await setup(tempFixture())
    await api.load()
    await api.openTemporaryRoom(10002)

    api.closeTemporaryRoom(10002)

    expect(api.rooms.value.map(room => room.userId)).toEqual([10001])
    expect(api.rooms.value.some(room => room.temporary)).toBe(false)
    expect(api.selectedRoom.value).toBeNull()
    expect(api.messages.value).toEqual([])

    await api.load()
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001])
  })

  // 临时条目点关注后转正：不再带「临时」标记，也不该在下次首灌时被当成重复条目撤掉
  it('临时房间点关注后转正：去掉临时标记，首灌不重复', async () => {
    const options = tempFixture()
    const { api } = await setup(options)
    await api.load()
    await api.openTemporaryRoom(10002)

    api.applyRoomFollowSource(10002, 'local')

    expect(api.rooms.value.some(room => room.temporary)).toBe(false)
    expect(api.rooms.value.map(room => [room.userId, !!room.temporary, room.followSource]))
      .toEqual([[10002, false, 'local'], [10001, false, 'pocket']])

    // 本地 flag 已落库：再首灌时它按普通关注房间重建，不会在临时条目之外多出一条
    options.localFlags = [{ userId: 10002, realName: '乙', teamColor: '' }]
    await api.load()
    expect(api.rooms.value.map(room => [room.userId, !!room.temporary]))
      .toEqual([[10001, false], [10002, false]])
  })

  it('临时房间的成员随后被关注：临时条目就地撤掉，只留关注条目且选中不断', async () => {
    const pocketIds = [10001]
    const { api } = await setup(tempFixture(pocketIds))
    await api.load()
    await api.openTemporaryRoom(10002)
    expect(api.rooms.value.find(room => room.userId === 10002)?.temporary).toBe(true)

    // 在别的页面关注了 TA：口袋关注名单变化，房间页重新首灌
    pocketIds.push(10002)
    await api.load()

    expect(api.rooms.value.map(room => [room.userId, !!room.temporary]))
      .toEqual([[10001, false], [10002, false]])
    expect(api.rooms.value.some(room => room.temporary)).toBe(false)
    expect(api.selectedRoom.value?.userId).toBe(10002)
  })
})

describe('use-pocket-rooms / 刷新与卸载', () => {
  it('作用域销毁：停止轮询，不再发请求', async () => {
    const { api, calls, scope } = await setup({
      pocketIds: [10001],
      roomPages: { 'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, 'hi')] } } },
    })
    await api.load()
    await api.selectRoom(10001)
    scope.stop()
    await vi.advanceTimersByTimeAsync(15_000)

    expect(calls.messageFetched).toHaveLength(1)
    expect(calls.livePages).toHaveLength(1)
  })

  /**
   * 直播分享卡视图模型（只挑 openSharedLive 会读的字段）。
   * 中间对象显式标注而不是直接 return 字面量：展开 Partial 会把未写出的必填字段
   * （imageWidth / imageHeight / videoWidth / videoHeight）退化成可选。
   */
  function shareMsg(overrides: Partial<PocketRoomMessageView> = {}): PocketRoomMessageView {
    const base: PocketRoomMessageView = {
      id: 'm1',
      msgIdClient: '',
      msgIdServer: '',
      kind: 'live',
      text: '[直播分享] 小猫咪来了',
      userId: '1',
      nick: '成员甲',
      avatar: '',
      avatarFrame: '',
      bubbleId: '',
      level: 0,
      isMember: true,
      msgTime: 1728000000000,
      quote: null,
      imageUrl: '',
      giftImage: '',
      imageWidth: 0,
      imageHeight: 0,
      audioUrl: '',
      videoUrl: '',
      videoPoster: '',
      videoWidth: 0,
      videoHeight: 0,

      liveId: 'L9',
      liveType: 2,
      liveMode: 0,
      liveStartTime: 1728000000000,
      liveCover: '',
      liveIsPlayback: false,
      shareCover: '',
      shareDesc: '',
      shareUrl: '',
    }
    return { ...base, ...overrides }
  }

  it('openSharedLive：liveId 在播 → 直播播放窗（kind=live）', async () => {
    // 在播判定来自首灌拉的直播列表：liveId 出现在列表里才走直播窗
    const { api, calls } = await setup({
      pocketIds: [10001],
      livePages: [{ next: '0', liveList: [live('L9', 10001)] }],
    })
    await api.load()
    api.openSharedLive(shareMsg())
    // openLive 保持同步签名，开窗前的 FFmpeg 校验在内部异步完成，这里等它跑完
    await vi.advanceTimersByTimeAsync(0)

    expect(calls.openFloatWindow).toHaveLength(1)
    expect(calls.openFloatWindow[0][0]).toBe('live')
    expect(calls.openFloatWindow[0][1]).toMatchObject({
      liveId: 'L9',
      title: '小猫咪来了',
      nickname: '成员甲',
      liveType: 2,
      startTime: 1728000000000,
    })
  })

  it('openSharedLive：liveId 不在播 → 回放播放窗（kind=playback，yaya_msg 同款选路）', async () => {
    // 分享消息不带可靠回放标记，以当前直播列表为准：不在播即回放
    const { api, calls } = await setup({ pocketIds: [10001] })
    await api.load()
    api.openSharedLive(shareMsg())

    expect(calls.openFloatWindow).toHaveLength(1)
    expect(calls.openFloatWindow[0][0]).toBe('playback')
  })

  it('openSharedLive：liveId 缺失（未解析到）时不开窗', async () => {
    const { api, calls } = await setup({ pocketIds: [10001] })
    await api.load()
    api.openSharedLive(shareMsg({ liveId: '', liveType: 0, liveStartTime: 0 }))

    expect(calls.openFloatWindow).toHaveLength(0)
  })

  it('openSharedLive：回放分享走回放播放窗（kind=playback）', async () => {
    const { api, calls } = await setup({ pocketIds: [10001] })
    await api.load()
    api.openSharedLive(shareMsg({ liveIsPlayback: true }))

    expect(calls.openFloatWindow).toHaveLength(1)
    expect(calls.openFloatWindow[0][0]).toBe('playback')
  })

  it('频道名：取服务端给的 channelName（页签显示真实名称的来源）', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      serverChannels: {
        'srv-10001': [
          { channelId: 'ch-10001', channelName: '小晴的房间' },
          { channelId: 'ch-small', channelName: '悄悄话频道' },
        ],
      },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    // 一次请求覆盖该 server 下全部频道
    expect(calls.serverChannelsFetched).toEqual(['srv-10001'])
    expect(api.roomChannelName.value).toBe('小晴的房间')
  })

  it('频道名：接口没给名称时留空（渲染层回退通用名）', async () => {
    const { api } = await setup({ pocketIds: [10001] })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    expect(api.roomChannelName.value).toBe('')
  })

  it('频道资料：server 资料与大小房间图标一次取回，图标优先 channelCustom.channelIcon', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      serverDetails: {
        'srv-10001': {
          serverName: 'Team SII',
          serverIcon: '/server-icon.png',
          serverBgWallImg: '/bg.jpg',
          serverOwnerName: '袋王',
          fansNum: '9867',
          guardNum: '4',
          visitorFollowDays: '61',
          visitorCardMonthDays: '0',
        },
      },
      serverChannels: {
        'srv-10001': [
          { channelId: 'ch-10001', channelName: '小晴的房间', icon: '/room-icon.png', channelCustom: { channelIcon: '/custom-room.png' } },
          { channelId: 'ch-small', channelName: '悄悄话频道', icon: '/small-icon.png' },
        ],
      },
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-small' } },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    expect(calls.serverChannelsFetched).toEqual(['srv-10001'])
    expect(api.selectedServerMeta.value).toMatchObject({
      serverName: 'Team SII',
      serverIcon: '/server-icon.png',
      fansNum: '9867',
      guardNum: '4',
      visitorFollowDays: '61',
      visitorCardMonthDays: '0',
    })
    expect(api.roomChannelIcon.value).toBe('/custom-room.png')
    expect(api.smallChannelIcon.value).toBe('/small-icon.png')
    expect(api.channelMetaLoading.value).toBe(false)
  })

  it('频道资料：接口失败静默降级，不保留 loading 也不影响房间选择', async () => {
    const { api } = await setup({ pocketIds: [10001], serverDetailFail: true })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    expect(api.selectedServerMeta.value).toBeNull()
    expect(api.roomChannelIcon.value).toBe('')
    expect(api.channelMetaLoading.value).toBe(false)
    expect(api.selectedUserId.value).toBe(10001)
  })

  it('自动加载复用关注列表，手动刷新要求主进程重拉', async () => {
    const { api } = await setup({ pocketIds: [10001] })
    await api.load()
    expect(window.mainAPI.pocketGetFollowedIds).toHaveBeenLastCalledWith(expect.any(String), false)
    await api.load(true)
    expect(window.mainAPI.pocketGetFollowedIds).toHaveBeenLastCalledWith(expect.any(String), true)
  })

  it('频道资料：手动刷新房间列表时强制重取当前 server 资料，频道名随之更新', async () => {
    const serverChannels = {
      'srv-10001': [{ channelId: 'ch-10001', channelName: '旧频道名' }],
    }
    const { api, calls } = await setup({ pocketIds: [10001], serverChannels })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.roomChannelName.value).toBe('旧频道名')
    expect(calls.serverDetailFetched).toEqual([{ serverId: 'srv-10001', force: false }])

    serverChannels['srv-10001'] = [{ channelId: 'ch-10001', channelName: '新频道名' }]
    await api.load(true)
    await vi.advanceTimersByTimeAsync(0)

    expect(calls.serverDetailFetched).toEqual([
      { serverId: 'srv-10001', force: false },
      { serverId: 'srv-10001', force: true },
    ])
    expect(api.roomChannelName.value).toBe('新频道名')
  })

  it('频道资料：快速切房时旧 server 的迟到详情不覆盖当前 server', async () => {
    const { api } = await setup({
      pocketIds: [10001, 10002],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-small' } },
      serverDetails: {
        'srv-10001': { serverName: 'Server A' },
        'srv-10002': { serverName: 'Server B' },
      },
      serverChannels: {
        'srv-10001': [{ channelId: 'ch-10001', channelName: 'A房' }],
        'srv-10002': [{ channelId: 'ch-10002', channelName: 'B房' }],
      },
    })
    await api.load()
    // 先让 10001 的 smallChannelCache / channelCache 就位，再进入 10002，确保旧回包发起时带有 small server 归属
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    await api.selectRoom(10002)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.selectedServerMeta.value?.serverName).toBe('Server B')

    const baseImpl = vi.mocked(window.mainAPI.pocketGetServerDetail).getMockImplementation()!
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof window.mainAPI.pocketGetServerDetail>>>()
    vi.mocked(window.mainAPI.pocketGetServerDetail).mockImplementation((serverId, force) => {
      if (serverId === 'srv-10001')
        return pending.promise
      return baseImpl(serverId, force)
    })
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    await api.selectRoom(10002)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.selectedServerMeta.value?.serverName).toBe('Server B')

    // srv-10001 的请求后返回：不能把当前选中的 srv-10002 资料覆盖掉
    pending.resolve({
      serverId: 'srv-10001',
      serverName: 'Server A',
      channels: [{ channelId: 'ch-10001', channelName: 'A房' }],
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(api.selectedUserId.value).toBe(10002)
    expect(api.selectedServerMeta.value?.serverName).toBe('Server B')
    expect(api.roomChannelName.value).toBe('B房')
  })

  it('频道资料：小房间失效后作废缓存并重取，新频道名能立刻显示', async () => {
    const serverChannels = {
      'srv-10001': [
        { channelId: 'ch-10001', channelName: '大房间' },
        { channelId: 'ch-10001-small', channelName: '旧小房间' },
      ],
    }
    const { api, calls } = await setup({
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } },
      refreshSmallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small-new' } },
      serverChannels,
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.smallChannelName.value).toBe('旧小房间')

    serverChannels['srv-10001'] = [
      { channelId: 'ch-10001', channelName: '大房间' },
      { channelId: 'ch-10001-small-new', channelName: '新小房间' },
    ]
    roomMock.channelMissing.add('ch-10001-small')
    await api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(0)

    expect(api.smallChannel.value?.channelId).toBe('ch-10001-small-new')
    expect(api.smallChannelName.value).toBe('新小房间')
    expect(calls.serverDetailFetched.filter(item => item.serverId === 'srv-10001')).toHaveLength(2)
  })
})

describe('use-pocket-rooms / 房间发言（QChat 发送与删除）', () => {
  /** 10001 / 10002 两个房间就绪，各带一条别人的留言（可作回复目标） */
  function sendFixture(): SetupOptions {
    return {
      pocketIds: [10001, 10002],
      directory: {
        10001: { realName: '甲', avatar: '', teamName: '', teamColor: '' },
        10002: { realName: '乙', avatar: '', teamName: '', teamColor: '' },
      },
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '别人的留言')] } },
        'ch-10002': { 0: { nextTime: 0, messages: [roomMsg('b', 100, '乙房间')] } },
      },
    }
  }

  it('房间级禁言：canSpeak=false，发送被拒且不进 IPC', async () => {
    const { api } = await setup({
      ...sendFixture(),
      // 实测口径：房主开全员禁言时 sendText=false、cdTime=30
      roomPermissions: { 'ch-10001': { sendText: false, cdTime: 30, roomRole: '0', followFlag: true, hasMsgBoard: true } },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    expect(api.canSpeak.value).toBe(false)
    // 禁言判定先于连接态：连接已随进房订阅就绪也不发
    expect(await api.sendMessage('禁言房间')).toEqual({ ok: false, message: '房主已开启全员禁言，暂时不能发言' })
    expect(window.mainAPI.pocketSendRoomMessage).not.toHaveBeenCalled()
  })

  it('房间已关闭（回包无留言板）：roomClosed=true，空态换成关闭文案', async () => {
    const { api } = await setup({
      ...sendFixture(),
      // 实测口径：房间关闭后 jump 退到直播频道，hasMsgBoard=0、消息恒为空页
      roomPermissions: { 'ch-10001': { sendText: false, cdTime: 30, roomRole: '0', followFlag: true, hasMsgBoard: false } },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    expect(api.roomClosed.value).toBe(true)
  })

  it('回包缺 hasMsgBoard（协议变动）：不判关闭，退回「暂无消息」', async () => {
    const { api } = await setup(sendFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    expect(api.roomClosed.value).toBe(false)
  })

  it('发言权限未知（接口失败 / 未取到）：不禁用输入，交给服务端兜底', async () => {
    const { api } = await setup(sendFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    expect(api.canSpeak.value).toBe(true)
  })

  it('发送成功：ACK 回显入列、冷却倒数、回复态清空', async () => {
    const { api, emitRoomBatch } = await setup(sendFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    // 进房即订阅，连接态由主进程经 pocketRoomBatch 异步推进
    emitRoomBatch({ kind: 'status', status: 'connected' })

    // 先进回复态：发送成功后清空
    api.startReply(api.messages.value[0])
    expect(api.replyTarget.value).toEqual({ msgIdClient: 'a', senderName: '粉丝甲', text: '别人的留言' })

    expect(await api.sendMessage('我发的消息')).toEqual({ ok: true })

    // 回显按 24/11 同一形状归一插入（time 秒 → 毫秒）
    expect(api.messages.value.at(-1)).toMatchObject({
      nick: '我',
      text: '我发的消息',
      msgIdClient: 'mine-1',
      msgTime: 1728000009000,
    })
    // 自己发的消息：userId 与登录态一致（删除入口的判据）
    expect(api.isOwnMessage(api.messages.value.at(-1)!)).toBe(true)
    // 冷却镜像启动（与主进程 SEND_INTERVAL_MS 同口径）
    expect(api.sendCooldownLeft.value).toBeGreaterThan(0)
    expect(api.replyTarget.value).toBeNull()
    // 回复目标透传到 IPC（服务端据此关联原消息）
    expect(window.mainAPI.pocketSendRoomMessage).toHaveBeenCalledWith(
      'srv-10001',
      'ch-10001',
      '我发的消息',
      { msgIdClient: 'a', senderName: '粉丝甲', text: '别人的留言' },
    )
    // 回复入参必须是可结构化克隆的纯对象：响应式 Proxy 过 IPC 会抛
    // 「An object could not be cloned.」，回复会 100% 发不出去
    const replyArg = vi.mocked(window.mainAPI.pocketSendRoomMessage).mock.calls.at(-1)?.[3]
    expect(() => structuredClone(replyArg)).not.toThrow()

    // 冷却到点归零（自调度 tick 收尾；末次 tick 落在 1600ms 档）
    await vi.advanceTimersByTimeAsync(1600)
    expect(api.sendCooldownLeft.value).toBe(0)
  })

  it('冷却跟服务端 cdTime 走：房间要求 10s 时，本地下限过了仍不可发', async () => {
    const { api } = await setup({
      ...sendFixture(),
      roomPermissions: { 'ch-10001': { sendText: true, cdTime: 10, roomRole: '0', followFlag: true, hasMsgBoard: true } },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    expect(await api.sendMessage('第一条')).toEqual({ ok: true })
    await vi.advanceTimersByTimeAsync(1600)
    // 1.5s 本地下限已过，但服务端窗口没到：镜像必须跟 cdTime，否则用户点了才被拒
    expect(api.sendCooldownLeft.value).toBeGreaterThan(0)

    await vi.advanceTimersByTimeAsync(8_600)
    expect(api.sendCooldownLeft.value).toBe(0)
  })

  it('发送失败（非连接错误）：如实回错，不重连，消息不入列，不开冷却', async () => {
    const { api, calls } = await setup(sendFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    vi.mocked(window.mainAPI.pocketSendRoomMessage).mockImplementationOnce(async () => {
      throw new Error('发送房间消息失败')
    })

    expect(await api.sendMessage('发不出去')).toEqual({ ok: false, message: '发送房间消息失败' })
    expect(calls.qchatEntered).toHaveLength(1)
    expect(api.messages.value.map(item => item.text)).not.toContain('发不出去')
    expect(api.sendCooldownLeft.value).toBe(0)
  })

  it('发送遇房间连接失效：自动重连当前频道并重发一次成功', async () => {
    const { api, calls } = await setup(sendFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    vi.mocked(window.mainAPI.pocketSendRoomMessage).mockImplementationOnce(async () => {
      throw new Error('房间连接已失效，请重新进入房间')
    })

    expect(await api.sendMessage('我发的消息')).toEqual({ ok: true })
    expect(vi.mocked(window.mainAPI.pocketRoomQChatEnter).mock.calls.at(-1))
      .toEqual(['srv-10001', 'ch-10001', false, false, false])
    expect(calls.qchatEntered.filter(item => item.channelId === 'ch-10001')).toHaveLength(2)
    expect(api.qchatStatus.value).toBe('connected')
    expect(api.qchatHint.value).toBe('')
    expect(api.messages.value.at(-1)).toMatchObject({ text: '我发的消息' })
  })

  it('发送遇房间连接失效且重连失败：返回重连原因并置 disconnected', async () => {
    const { api } = await setup(sendFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    vi.mocked(window.mainAPI.pocketSendRoomMessage).mockImplementationOnce(async () => {
      throw new Error('房间连接已失效，请重新进入房间')
    })
    vi.mocked(window.mainAPI.pocketRoomQChatEnter).mockResolvedValueOnce({ ok: false, message: '连接超时' })

    const result = await api.sendMessage('在吗')
    expect(result.ok).toBe(false)
    expect(result.message).toContain('房间连接已失效')
    expect(result.message).toContain('连接超时')
    expect(api.qchatStatus.value).toBe('disconnected')
    expect(api.qchatHint.value).toBe('连接超时')
  })

  it('未进房 / 纯空白：拒绝发送且不进 IPC', async () => {
    const { api } = await setup(sendFixture())
    await api.load()

    // 未选中房间：无频道
    expect(await api.sendMessage('在吗')).toEqual({ ok: false, message: '请先进入房间' })

    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(await api.sendMessage('   ')).toEqual({ ok: false })
    expect(window.mainAPI.pocketSendRoomMessage).not.toHaveBeenCalled()
  })

  it('发送回执晚到只清理原回复，保留发送期间新选中的引用', async () => {
    const { api } = await setup(sendFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    const first = api.messages.value[0]
    api.startReply(first)
    const pending = api.sendMessage('第一行\n第二行')
    api.startReply({ ...first, msgIdClient: 'new', text: '下一条引用' })
    expect(await pending).toEqual({ ok: true })
    expect(api.replyTarget.value?.msgIdClient).toBe('new')
    expect(window.mainAPI.pocketSendRoomMessage).toHaveBeenCalledWith(
      'srv-10001',
      'ch-10001',
      '第一行\n第二行',
      expect.objectContaining({ msgIdClient: 'a' }),
    )
  })

  it('aCK 回包期间切房：旧频道的回显不得插进新房间', async () => {
    const { api } = await setup(sendFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    // 挂起发送：回包落地前切到 10002
    let release: (value: unknown) => void = () => {}
    vi.mocked(window.mainAPI.pocketSendRoomMessage).mockImplementationOnce(async () => {
      await new Promise((resolve) => {
        release = resolve
      })
      return sendEcho({ body: '旧房尾音' })
    })
    const pending = api.sendMessage('旧房尾音')
    await api.selectRoom(10002)
    release(null)

    expect((await pending).ok).toBe(true)
    expect(api.messages.value.map(item => item.text)).toEqual(['乙房间'])
  })

  it('删除自己发的消息：本地立即摘除，传播延迟内不回屏', async () => {
    const { api } = await setup(sendFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    await api.sendMessage('我发的消息')
    const mine = api.messages.value.at(-1)!

    expect(await api.deleteOwnMessage(mine)).toEqual({ ok: true })

    expect(api.messages.value.map(item => item.text)).not.toContain('我发的消息')
    expect(window.mainAPI.pocketDeleteRoomMessage).toHaveBeenCalledWith('ch-10001', 'mine-1', 1728000009000)

    // 服务端传播延迟内轮询回包仍带着它：去重键留着，不回屏
    vi.mocked(window.mainAPI.pocketGetRoomMessages).mockImplementationOnce(async () => ({
      nextTime: 0,
      messages: [{
        msgIdServer: 'srv-mine-1',
        msgIdClient: 'mine-1',
        msgType: 'TEXT',
        msgTime: 1728000009000,
        bodys: '我发的消息',
        extInfo: extOf(999, '我'),
      }],
    }))
    await vi.advanceTimersByTimeAsync(5000)
    expect(api.messages.value.map(item => item.text)).not.toContain('我发的消息')
  })

  it('只能删自己的：删别人的消息被拒且不进 IPC', async () => {
    const { api } = await setup(sendFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    expect(await api.deleteOwnMessage(api.messages.value[0]))
      .toEqual({ ok: false, message: '只能删除自己发送的消息' })
    expect(window.mainAPI.pocketDeleteRoomMessage).not.toHaveBeenCalled()
    expect(api.messages.value).toHaveLength(1)
  })

  it('eligibility：文本/回复/礼物可回复，媒体不可；删除只对自己且 ID 时刻齐全', async () => {
    const { api } = await setup(sendFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    const view = (raw: unknown) => normalizePocketRoomMessage(raw)!
    const otherText = view(roomMsg('t1', 100, '你好'))
    const myText = view({ ...roomMsg('t2', 200, '我的'), extInfo: extOf(999, '我') })
    const image = view({ ...roomMsg('t3', 300, ''), msgType: 'IMAGE', bodys: '{}' })
    const gift = view({
      ...roomMsg('t4', 400, ''),
      msgType: 'GIFT_TEXT',
      bodys: JSON.stringify({ giftInfo: { giftName: '小心心', giftNum: 1 } }),
    })
    const myNoTime = view({ ...roomMsg('t5', 0, '我的'), extInfo: extOf(999, '我') })

    // 可回复：有 msgIdClient 的文本 / 礼物，且正文非占位
    expect(api.canReplyMessage(otherText)).toBe(true)
    expect(api.canReplyMessage(gift)).toBe(true)
    // 媒体消息没有可引用的文字，引用块会只剩空壳
    expect(api.canReplyMessage(image)).toBe(false)

    // 可删除：自己发的 + msgIdClient + msgTime > 0（删除接口三者都要）
    expect(api.canDeleteMessage(myText)).toBe(true)
    expect(api.canDeleteMessage(otherText)).toBe(false)
    expect(api.canDeleteMessage(myNoTime)).toBe(false)

    // 进入回复态登记摘要；不可回复的消息不进态
    api.startReply(otherText)
    expect(api.replyTarget.value).toEqual({ msgIdClient: 't1', senderName: '粉丝甲', text: '你好' })
    api.cancelReply()
    expect(api.replyTarget.value).toBeNull()
    api.startReply(image)
    expect(api.replyTarget.value).toBeNull()
  })
})

describe('use-pocket-rooms / QChat 实时推送（24/11）', () => {
  function pushFixture(): SetupOptions {
    return {
      pocketIds: [10001, 10002],
      directory: {
        10001: { realName: '甲', avatar: '', teamName: '', teamColor: '' },
        10002: { realName: '乙', avatar: '', teamName: '', teamColor: '' },
      },
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '别人的留言')] } },
        'ch-10002': { 0: { nextTime: 0, messages: [roomMsg('b', 100, '乙房间')] } },
      },
    }
  }

  it('连接状态批次：更新 qchatStatus 与附言', async () => {
    const { api, emitRoomBatch } = await setup(pushFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    emitRoomBatch({ kind: 'status', status: 'connected' })
    expect(api.qchatStatus.value).toBe('connected')
    expect(api.qchatHint.value).toBe('')

    emitRoomBatch({ kind: 'status', status: 'reconnecting', message: '第 2 次重连' })
    expect(api.qchatStatus.value).toBe('reconnecting')
    expect(api.qchatHint.value).toBe('第 2 次重连')
  })

  it('当前频道消息入列（秒 → 毫秒）；DELETE 通知过滤', async () => {
    const { api, emitRoomBatch } = await setup(pushFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    emitRoomBatch({ kind: 'message', message: qchatMsg({ body: '实时消息', ext: extOf(10001, '甲'), msgIdClient: 'push-1' }) })
    expect(api.messages.value.at(-1)).toMatchObject({
      text: '实时消息',
      msgIdClient: 'push-1',
      msgTime: 1728000010000,
    })

    emitRoomBatch({ kind: 'message', message: qchatMsg({
      type: 100,
      attachment: JSON.stringify({ messageType: 'DELETE' }),
      msgIdClient: 'push-del',
    }) })
    expect(api.messages.value.map(item => item.msgIdClient)).not.toContain('push-del')
  })

  it('非当前频道 / 退房后的尾包不插入', async () => {
    const { api, emitRoomBatch } = await setup(pushFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    // 切房瞬间可能收到旧频道尾包
    emitRoomBatch({ kind: 'message', message: qchatMsg({ channelId: 'ch-other', body: '别房消息' }) })
    expect(api.messages.value.map(item => item.text)).not.toContain('别房消息')

    await api.selectRoom(null)
    emitRoomBatch({ kind: 'message', message: qchatMsg({ body: '退房尾包' }) })
    expect(api.messages.value.map(item => item.text)).not.toContain('退房尾包')
  })

  it('「只看成员」档：推送只收房主与自己，与轮询口径一致', async () => {
    const { api, emitRoomBatch } = await setup(pushFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    // 别人的发言：member 档过滤（homeowner 链路本就不返回别人）
    emitRoomBatch({ kind: 'message', message: qchatMsg({ body: '别人的', ext: extOf(1, '粉丝甲'), msgIdClient: 'push-other' }) })
    expect(api.messages.value.map(item => item.msgIdClient)).not.toContain('push-other')

    // 房主（10001）与自己（999，登录态）都收
    emitRoomBatch({ kind: 'message', message: qchatMsg({ body: '房主说的', ext: extOf(10001, '甲'), msgIdClient: 'push-owner' }) })
    emitRoomBatch({ kind: 'message', message: qchatMsg({ body: '我说的', ext: extOf(999, '我'), msgIdClient: 'push-mine' }) })
    expect(api.messages.value.map(item => item.msgIdClient))
      .toEqual(expect.arrayContaining(['push-owner', 'push-mine']))

    // 切到「全部消息」：别人的发言也收
    api.messageScope.value = 'all'
    await vi.advanceTimersByTimeAsync(0)
    emitRoomBatch({ kind: 'message', message: qchatMsg({ body: '别人的', ext: extOf(1, '粉丝甲'), msgIdClient: 'push-other-2' }) })
    expect(api.messages.value.map(item => item.msgIdClient)).toContain('push-other-2')
  })

  it('全部消息走已订阅频道的历史和排除游标，切回房主仍用 homeowner', async () => {
    const { api, calls, emitRoomBatch } = await setup(pushFixture())
    const first = qchatMsg({ msgIdServer: '123', body: '消息' })
    const history = vi.fn().mockResolvedValueOnce({ messages: [first], nextTime: 1728000010000, hasMore: true }).mockResolvedValueOnce({ messages: [qchatMsg({ msgIdClient: 'older', msgIdServer: '122' })], nextTime: 0, hasMore: false })
    window.mainAPI.pocketRoomHistory = history
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    api.messageScope.value = 'all'
    emitRoomBatch({ kind: 'message', message: qchatMsg({ msgIdClient: 'arrived', time: first.time + 1 }) })
    await vi.advanceTimersByTimeAsync(0)
    expect(history).toHaveBeenCalledWith('srv-10001', 'ch-10001', 0, '')
    expect(api.messages.value.map(item => item.msgIdClient)).toEqual(['push-1', 'arrived'])
    await api.loadMoreHistory()
    expect(history).toHaveBeenLastCalledWith('srv-10001', 'ch-10001', 1728000010000, '123')
    expect(api.historyExhausted.value).toBe(true)
    expect(api.messages.value[0].msgIdClient).toBe('older')
    api.messageScope.value = 'member'
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.messageFetched.map(v => v.scope)).toEqual(['member', 'member'])
    expect(history).toHaveBeenCalledTimes(2)
  })

  it.each(['403', '暂无权限访问该频道'])('qChat 历史超时回退一次 HTTP，拒绝访问则停止（%s）', async (denial) => {
    const { api, calls } = await setup(pushFixture())
    window.mainAPI.pocketRoomHistory = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockRejectedValueOnce(new Error(denial))
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    api.messageScope.value = 'all'
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.messageFetched.map(v => v.scope)).toEqual(['member', 'all'])
    api.messageScope.value = 'member'
    await vi.advanceTimersByTimeAsync(0)
    api.messageScope.value = 'all'
    await vi.advanceTimersByTimeAsync(0)
    expect(api.chatStatus.value).toBe('error')
    expect(calls.messageFetched.map(v => v.scope)).toEqual(['member', 'all', 'member'])
  })

  it('双源去重：推送与轮询回包同 msgIdClient 只显示一次', async () => {
    const { api, emitRoomBatch } = await setup(pushFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    // 推送先到（房主身份，member 档可见）
    emitRoomBatch({ kind: 'message', message: qchatMsg({ body: '同一条', ext: extOf(10001, '甲'), msgIdClient: 'dup-1' }) })
    // 轮询回包再带同一条
    vi.mocked(window.mainAPI.pocketGetRoomMessages).mockImplementationOnce(async () => ({
      nextTime: 0,
      messages: [{
        msgIdServer: 'srv-dup-1',
        msgIdClient: 'dup-1',
        msgType: 'TEXT',
        msgTime: 1728000010000,
        bodys: '同一条',
        extInfo: extOf(1, '粉丝甲'),
      }],
    }))
    await vi.advanceTimersByTimeAsync(5000)

    expect(api.messages.value.filter(item => item.msgIdClient === 'dup-1')).toHaveLength(1)
  })

  it('发送回显与推送回显同 msgIdClient：只显示一次', async () => {
    const { api, emitRoomBatch } = await setup(pushFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    await api.sendMessage('我发的消息') // 回显先入列
    emitRoomBatch({ kind: 'message', message: qchatMsg({ body: '我发的消息', ext: extOf(999, '我'), msgIdClient: 'mine-1' }) })

    expect(api.messages.value.filter(item => item.msgIdClient === 'mine-1')).toHaveLength(1)
  })
})

describe('use-pocket-rooms / QChat 订阅同步', () => {
  function syncFixture(): SetupOptions {
    return {
      pocketIds: [10001, 10002],
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '甲房间')] } },
        'ch-10002': { 0: { nextTime: 0, messages: [roomMsg('b', 100, '乙房间')] } },
      },
    }
  }

  it('进房即订阅；切房先订新房再退旧房；退房退订', async () => {
    const { api, calls } = await setup(syncFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    // 进房即订阅；enter 返回 ok 即已连接
    expect(calls.qchatEntered).toEqual([{ serverId: 'srv-10001', channelId: 'ch-10001' }])
    expect(api.chatStatus.value).toBe('ready')
    expect(api.qchatStatus.value).toBe('connected')

    await api.selectRoom(10002)
    await vi.advanceTimersByTimeAsync(0)
    // 先订新房再退旧房：旧频道若是最后一条订阅，先退会整条连接销毁
    expect(calls.qchatEntered).toEqual([
      { serverId: 'srv-10001', channelId: 'ch-10001' },
      { serverId: 'srv-10002', channelId: 'ch-10002' },
    ])
    expect(calls.qchatLeft).toEqual([{ serverId: 'srv-10001', channelId: 'ch-10001' }])

    await api.selectRoom(null)
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.qchatLeft).toEqual([
      { serverId: 'srv-10001', channelId: 'ch-10001' },
      { serverId: 'srv-10002', channelId: 'ch-10002' },
    ])
  })

  it('切房订阅超时后释放旧窗口引用，重试成功不重复退订', async () => {
    const { api, calls } = await setup(syncFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    const enter = vi.mocked(window.mainAPI.pocketRoomQChatEnter)
    enter.mockResolvedValueOnce({ ok: false, message: '请求超时' }).mockResolvedValueOnce({ ok: false, message: '请求超时' })
    await api.selectRoom(10002)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.qchatStatus.value).toBe('disconnected')
    expect(calls.qchatLeft).toEqual([{ serverId: 'srv-10001', channelId: 'ch-10001' }])
    await expect(api.retryQChatConnection()).resolves.toBe(true)
    expect(calls.qchatLeft).toHaveLength(1)
    expect(enter.mock.calls.every(call => !call[2])).toBe(true)
  })

  it('作用域销毁：退订最后一个频道', async () => {
    const { api, calls, scope } = await setup(syncFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    scope.stop()
    await vi.advanceTimersByTimeAsync(0)

    expect(calls.qchatLeft).toEqual([{ serverId: 'srv-10001', channelId: 'ch-10001' }])
  })

  it('订阅失败：原因进 qchatHint、连接态置 disconnected，消息链路不受影响', async () => {
    const { api } = await setup(syncFixture())
    await api.load()
    vi.mocked(window.mainAPI.pocketRoomQChatEnter).mockResolvedValue({ ok: false, message: '连接超时' })
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    expect(api.qchatStatus.value).toBe('disconnected')
    expect(api.qchatHint.value).toBe('连接超时')
    // 超时类失败会自动重试一次频道订阅（仍失败才置 disconnected）
    expect(window.mainAPI.pocketRoomQChatEnter).toHaveBeenCalledTimes(2)
    expect(vi.mocked(window.mainAPI.pocketRoomQChatEnter).mock.calls.at(-1)?.[2]).toBe(false)
    // 实时链路失败只禁发送；HTTP 轮询仍是消息链路兜底
    expect(api.chatStatus.value).toBe('ready')
    expect(api.messages.value).toHaveLength(1)
  })

  it('订阅超时自动重试频道后成功，不再等用户点重试', async () => {
    const { api } = await setup(syncFixture())
    await api.load()
    vi.mocked(window.mainAPI.pocketRoomQChatEnter)
      .mockImplementationOnce(async () => ({ ok: false, message: '订阅房间频道失败：请求超时' }))
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    expect(api.qchatStatus.value).toBe('connected')
    expect(api.qchatHint.value).toBe('')
    expect(window.mainAPI.pocketRoomQChatEnter).toHaveBeenCalledTimes(2)
    expect(vi.mocked(window.mainAPI.pocketRoomQChatEnter).mock.calls.at(-1)?.[2]).toBe(false)
  })

  it('旧频道退订挂起时不阻塞下一次切房', async () => {
    const { api, calls } = await setup(syncFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.qchatStatus.value).toBe('connected')

    // 10001 → 10002：退订 10001 的 IPC 永远不返回（模拟服务端不回应退订）
    vi.mocked(window.mainAPI.pocketRoomQChatLeave).mockImplementationOnce(() => new Promise(() => {}))
    await api.selectRoom(10002)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.qchatStatus.value).toBe('connected')

    // 再切回 10001：不能被上一次挂起的退订卡住
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.qchatStatus.value).toBe('connected')
    expect(calls.qchatEntered).toEqual([
      { serverId: 'srv-10001', channelId: 'ch-10001' },
      { serverId: 'srv-10002', channelId: 'ch-10002' },
      { serverId: 'srv-10001', channelId: 'ch-10001' },
    ])
  })

  it('订阅身份：口袋关注（含 both）走成员优先，本地关注走访客优先', async () => {
    const { api } = await setup({
      pocketIds: [10001],
      localFlags: [
        { userId: 10001, realName: '甲', teamColor: '' },
        { userId: 10002, realName: '乙', teamColor: '' },
      ],
    })
    await api.load()

    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.mocked(window.mainAPI.pocketRoomQChatEnter).mock.calls.at(-1))
      .toEqual(['srv-10001', 'ch-10001', false, false, false])

    await api.selectRoom(10002)
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.mocked(window.mainAPI.pocketRoomQChatEnter).mock.calls.at(-1))
      .toEqual(['srv-10002', 'ch-10002', false, true, false])
  })

  it('订阅身份：临时房间走访客优先，自动重试时保持该身份', async () => {
    const { api } = await setup({
      pocketIds: [10001],
      roomPages: {
        'ch-10002': { 0: { nextTime: 0, messages: [roomMsg('t', 100, '临时房间')] } },
      },
    })
    await api.load()
    vi.mocked(window.mainAPI.pocketRoomQChatEnter)
      .mockImplementationOnce(async () => ({ ok: false, message: '订阅房间频道失败：请求超时' }))

    await api.openTemporaryRoom(10002)
    await vi.advanceTimersByTimeAsync(0)

    const calls = vi.mocked(window.mainAPI.pocketRoomQChatEnter).mock.calls
    expect(calls).toHaveLength(2)
    expect(calls[0]).toEqual(['srv-10002', 'ch-10002', false, true, false])
    expect(calls[1]).toEqual(['srv-10002', 'ch-10002', false, true, false])
    expect(api.qchatStatus.value).toBe('connected')
  })

  it('连接失败后同房重选自动重连，不必切走再回来', async () => {
    const { api } = await setup(syncFixture())
    await api.load()
    vi.mocked(window.mainAPI.pocketRoomQChatEnter).mockImplementationOnce(async () => ({ ok: false, message: '订阅房间频道被拒（403）' }))
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.qchatStatus.value).toBe('disconnected')

    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.qchatStatus.value).toBe('connected')
    expect(api.qchatHint.value).toBe('')
    expect(window.mainAPI.pocketRoomQChatEnter).toHaveBeenCalledTimes(2)
  })

  it('切房订阅未完成时不沿用旧房 connected，发送在本地被拦下', async () => {
    const { api } = await setup(syncFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.qchatStatus.value).toBe('connected')

    let releaseEnter!: (value: { ok: boolean }) => void
    vi.mocked(window.mainAPI.pocketRoomQChatEnter).mockImplementationOnce(() => new Promise((resolve) => {
      releaseEnter = resolve
    }))
    await api.selectRoom(10002)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.qchatStatus.value).toBe('connecting')

    expect(await api.sendMessage('提前发送')).toEqual({ ok: false, message: '房间正在连接，请稍候' })
    expect(window.mainAPI.pocketSendRoomMessage).not.toHaveBeenCalled()

    releaseEnter({ ok: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(api.qchatStatus.value).toBe('connected')
  })

  it('手动重连：卡在 connecting 时也能重新请求订阅，旧请求回包不覆盖新状态', async () => {
    const { api } = await setup(syncFixture())
    await api.load()
    let releaseStuck!: (value: { ok: boolean, message?: string }) => void
    vi.mocked(window.mainAPI.pocketRoomQChatEnter).mockImplementationOnce(() => new Promise((resolve) => {
      releaseStuck = resolve
    }))
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.qchatStatus.value).toBe('connecting')

    vi.mocked(window.mainAPI.pocketRoomQChatEnter).mockResolvedValue({ ok: true })
    await expect(api.retryQChatConnection()).resolves.toBe(true)
    expect(api.qchatStatus.value).toBe('connected')
    expect(vi.mocked(window.mainAPI.pocketRoomQChatEnter).mock.calls.at(-1))
      .toEqual(['srv-10001', 'ch-10001', false, false, false])

    // 旧的在途 enter 晚到失败：代数已变，不得把新连接状态改回 disconnected
    releaseStuck({ ok: false, message: '旧请求失败' })
    await vi.advanceTimersByTimeAsync(0)
    expect(api.qchatStatus.value).toBe('connected')
    expect(api.qchatHint.value).toBe('')
  })

  it('手动重连期间切房：旧房 enter 晚到成功时主动退订，避免幽灵订阅', async () => {
    const { api, calls } = await setup(syncFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    let releaseRetry!: (value: { ok: boolean }) => void
    vi.mocked(window.mainAPI.pocketRoomQChatEnter).mockImplementationOnce(() => new Promise((resolve) => {
      releaseRetry = resolve
    }))
    const pendingRetry = api.retryQChatConnection()
    await vi.advanceTimersByTimeAsync(0)

    await api.selectRoom(10002)
    await vi.advanceTimersByTimeAsync(0)
    const leftBefore = calls.qchatLeft.filter(item => item.channelId === 'ch-10001').length

    releaseRetry({ ok: true })
    await expect(pendingRetry).resolves.toBe(false)
    await vi.advanceTimersByTimeAsync(0)

    expect(calls.qchatLeft.filter(item => item.channelId === 'ch-10001')).toHaveLength(leftBefore + 1)
    expect(api.qchatStatus.value).toBe('connected')
  })

  it('手动重连期间切房再切回：旧重连成功不能退订当前频道', async () => {
    const { api, calls, emitRoomBatch } = await setup(syncFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    emitRoomBatch({ kind: 'status', status: 'disconnected' })

    let releaseRetry!: (value: { ok: boolean }) => void
    vi.mocked(window.mainAPI.pocketRoomQChatEnter).mockImplementationOnce(() => new Promise((resolve) => {
      releaseRetry = resolve
    }))
    const pendingRetry = api.retryQChatConnection()
    await vi.advanceTimersByTimeAsync(0)

    await api.selectRoom(10002)
    await vi.advanceTimersByTimeAsync(0)
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.qchatEntered.at(-1)?.channelId).toBe('ch-10001')
    expect(api.qchatStatus.value).toBe('connected')

    const leftBefore = calls.qchatLeft.length
    releaseRetry({ ok: true })
    await expect(pendingRetry).resolves.toBe(false)
    await vi.advanceTimersByTimeAsync(0)

    expect(calls.qchatLeft).toHaveLength(leftBefore)
    expect(api.qchatStatus.value).toBe('connected')
  })
})

/** 已关闭房间的 room/info：无留言板 */
const closedPermission: PocketRoomPermission = {
  sendText: false,
  cdTime: 30,
  roomRole: '0',
  followFlag: true,
  hasMsgBoard: false,
}
/** 正常房间的 room/info：有留言板、可发言 */
const openPermission: PocketRoomPermission = {
  sendText: true,
  cdTime: 10,
  roomRole: '0',
  followFlag: true,
  hasMsgBoard: true,
}
/** 关闭前的留言频道（主进程快照里的存档） */
const ARCHIVE = { serverId: 'srv-10001', channelId: 'ch-archive' }

describe('use-pocket-rooms / 关闭房间的判定与轮询', () => {
  it('进房回包无留言板：标记关闭，存档频道与预览取自快照', async () => {
    const { api, setClosedChannels, setPreviews } = await setup({
      pocketIds: [10001],
      roomPermissions: { 'ch-10001': closedPermission },
      lastMessages: [
        { channelId: 'ch-10001', serverId: 'srv-10001', msgContent: '' },
        { channelId: 'ch-archive', serverId: 'srv-10001', msgContent: '不说再见👋拜，后会有期！' },
      ],
    })
    // 快照先到：load 时即可按存档频道取预览
    setClosedChannels([{ ...ARCHIVE }])
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)

    expect(api.isRoomClosedOf(10001)).toBe(true)
    expect(api.roomClosed.value).toBe(true)
    expect(api.archiveChannelOf(10001)).toEqual(ARCHIVE)
    expect(api.rooms.value.find(room => room.userId === 10001)?.preview).toBe('不说再见👋拜，后会有期！')

    // 镜像预览广播不得用直播频道的回包把关闭前那条覆盖掉
    setPreviews([{ channelId: 'ch-10001', msgContent: '' }])
    await nextTick()
    expect(api.rooms.value.find(room => room.userId === 10001)?.preview).toBe('不说再见👋拜，后会有期！')
  })

  it('正常房间不标关闭', async () => {
    const { api } = await setup({
      pocketIds: [10001],
      roomPermissions: { 'ch-10001': openPermission },
      lastMessages: [{ channelId: 'ch-gone', serverId: 'srv-10001', msgContent: '旧频道' }],
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)

    expect(api.isRoomClosedOf(10001)).toBe(false)
    expect(api.roomClosed.value).toBe(false)
    expect(api.archiveChannelOf(10001)).toBeNull()
    expect(api.rooms.value.find(room => room.userId === 10001)?.preview).toBe('')
  })

  it('关闭形态是 room/info 直接回错：同样标记关闭', async () => {
    const { api } = await setup({
      pocketIds: [10001],
      roomPermissionErrors: { 'ch-10001': '房间已关闭，暂不可进入' },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)

    expect(api.roomClosed.value).toBe(true)
    expect(api.archiveChannelOf(10001)).toBeNull()
  })

  it('关闭但没解析到历史频道：仍标记关闭，历史入口回退当前频道', async () => {
    const { api } = await setup({
      pocketIds: [10001],
      roomPermissions: { 'ch-10001': closedPermission },
      lastMessages: [],
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)

    expect(api.isRoomClosedOf(10001)).toBe(true)
    expect(api.archiveChannelOf(10001)).toBeNull()
  })

  it('切房后关闭标记按 userId 归属，不串到别的成员', async () => {
    const { api } = await setup({
      pocketIds: [10001, 10002],
      roomPermissions: { 'ch-10001': closedPermission, 'ch-10002': openPermission },
      lastMessages: [],
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    await api.selectRoom(10002)
    await vi.advanceTimersByTimeAsync(50)

    expect(api.isRoomClosedOf(10001)).toBe(true)
    expect(api.isRoomClosedOf(10002)).toBe(false)
    expect(api.roomClosed.value).toBe(false)
  })

  it('关闭判定晚到也会刷新右侧空态（computed 依赖 closedRooms）', async () => {
    const { api } = await setup({
      pocketIds: [10001],
      roomPermissions: { 'ch-10001': closedPermission },
      lastMessages: [],
    })
    await api.load()
    vi.mocked(window.mainAPI.pocketInspectRoomChannel).mockImplementation(async (channelId: string) => {
      await new Promise(resolve => setTimeout(resolve, 20))
      return { status: 'ok', meta: { channelId, serverId: '', ownerId: 0, hasMsgBoard: false }, permission: { channelId, ...closedPermission }, closed: true }
    })

    await api.selectRoom(10001)
    // 权限还没回：右侧先按「未关闭」渲染，computed 已被求值并缓存
    expect(api.roomClosed.value).toBe(false)
    await vi.advanceTimersByTimeAsync(50)
    expect(api.roomClosed.value).toBe(true)
  })

  it('已关闭房间：判定后不再发 5s 消息轮询', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      roomPermissions: { 'ch-10001': closedPermission },
      lastMessages: [],
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)

    expect(api.roomClosed.value).toBe(true)
    const before = calls.messageFetched.length
    await vi.advanceTimersByTimeAsync(15_000)

    expect(calls.messageFetched).toHaveLength(before)
  })

  it('正常房间（QChat 未订阅）：5s 轮询照常发，不被关闭态早退误停', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      roomPermissions: { 'ch-10001': openPermission },
    })
    // 订阅失败 → QChat 不覆盖当前频道，轮询走原 5s 节奏
    vi.mocked(window.mainAPI.pocketRoomQChatEnter).mockResolvedValue({ ok: false, message: '订阅房间频道被拒（403）' })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)

    expect(api.roomClosed.value).toBe(false)
    const before = calls.messageFetched.length
    await vi.advanceTimersByTimeAsync(15_000)

    expect(calls.messageFetched.length).toBe(before + 3)
  })

  it('qChat 已订阅且连接正常：首屏补漏完成后不再定时请求消息', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      roomPermissions: { 'ch-10001': openPermission },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    expect(api.qchatStatus.value).toBe('connected')

    // 首个 tick（约 5s）会打一次兜底轮询，先吸收掉，再量稳态节奏
    await vi.advanceTimersByTimeAsync(6_000)
    const before = calls.messageFetched.length
    await vi.advanceTimersByTimeAsync(120_000)
    expect(calls.messageFetched.length).toBe(before)
  })

  it.each([false, true])('首订超过 5 秒，订阅前发起的轮询不抵消订阅后的补查（旧请求在途：%s）', async (inFlight) => {
    const { api } = await setup({ pocketIds: [10001] })
    const subscription = Promise.withResolvers<{ ok: true }>()
    vi.mocked(window.mainAPI.pocketRoomQChatEnter).mockReturnValueOnce(subscription.promise)
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    const get = vi.mocked(window.mainAPI.pocketGetRoomMessages)
    const before = get.mock.calls.length
    const early = Promise.withResolvers<{ messages: [], nextTime: number }>()
    if (inFlight)
      get.mockReturnValueOnce(early.promise)
    await vi.advanceTimersByTimeAsync(6900)
    expect(get).toHaveBeenCalledTimes(before + 1)

    subscription.resolve({ ok: true })
    await vi.advanceTimersByTimeAsync(0)
    early.resolve({ messages: [], nextTime: 0 })
    await vi.advanceTimersByTimeAsync(0)
    get.mockResolvedValueOnce({ messages: [roomMsg('gap', Date.now() - 500, '交接消息')], nextTime: 0 })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(get).toHaveBeenCalledTimes(before + 2)
    expect(api.messages.value.map(m => m.msgIdClient)).toContain('gap')
  })

  it('大房间补查被拒后清空缓存、退出订阅并暂停，重选时可重新读取', async () => {
    const { api } = await setup({ pocketIds: [10001], roomPages: { 'ch-10001': { 0: { messages: [roomMsg('a', 1000, '消息')], nextTime: 0 } } } })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(1)
    const get = vi.mocked(window.mainAPI.pocketGetRoomMessages).mockClear().mockRejectedValueOnce(new Error('暂无权限访问该频道'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(get).toHaveBeenCalledTimes(1)
    expect(api.chatStatus.value).toBe('error')
    expect(api.messages.value).toHaveLength(0)
    expect(window.mainAPI.pocketRoomQChatLeave).toHaveBeenCalledWith('srv-10001', 'ch-10001')
    await api.selectRoom(10001)
    expect(api.chatStatus.value).toBe('ready')
  })

  it('hTTP 429 后强制补查同样退避，一分钟只发两次', async () => {
    const { api } = await setup({ pocketIds: [10001] })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(1)
    const get = vi.mocked(window.mainAPI.pocketGetRoomMessages).mockClear().mockRejectedValue(new Error('接口异常（HTTP 429）'))
    await vi.advanceTimersByTimeAsync(6000)
    await api.pollRoomMessages(true)
    expect(get).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(54_000)
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('首屏在途切换范围仍会完成订阅，补查后退出轮询', async () => {
    const { api, calls } = await setup({ pocketIds: [10001] })
    await api.load()
    const pending = Promise.withResolvers<{ messages: [], nextTime: number }>()
    vi.mocked(window.mainAPI.pocketGetRoomMessages).mockReturnValueOnce(pending.promise)
    const opening = api.selectRoom(10001)
    await nextTick()
    api.messageScope.value = 'all'
    await vi.advanceTimersByTimeAsync(1)
    pending.resolve({ messages: [], nextTime: 0 })
    await opening
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls.qchatEntered).toHaveLength(1)
    expect(calls.messageFetched.length).toBeLessThanOrEqual(2)
  })

  it('兜底轮询连续失败按指数退避，成功后停止补查', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      roomPermissions: { 'ch-10001': openPermission },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    expect(api.qchatStatus.value).toBe('connected')

    const before = calls.messageFetched.length
    roomMock.messageFail.add('ch-10001')
    // 补漏失败首次等 5s，再次失败至少等 10s
    await vi.advanceTimersByTimeAsync(12_000)
    const failed = calls.messageFetched.length
    expect(failed).toBe(before + 2)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(calls.messageFetched.length).toBe(failed)

    // 恢复成功后停止轮询
    roomMock.messageFail.delete('ch-10001')
    await vi.advanceTimersByTimeAsync(10_000)
    const recovered = calls.messageFetched.length
    expect(recovered).toBe(failed + 1)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(calls.messageFetched.length).toBe(recovered)
  })

  it('qChat 断开：下一个 5s tick 立即恢复轮询，不等满 30s', async () => {
    const { api, calls, emitRoomBatch } = await setup({
      pocketIds: [10001],
      roomPermissions: { 'ch-10001': openPermission },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    const before = calls.messageFetched.length

    emitRoomBatch({ kind: 'status', status: 'disconnected' })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(calls.messageFetched.length).toBe(before + 1)
  })

  it.each(['自动', '手动'])('断线轮询还在途时，多次%s重连只追加一次补拉，并合并断线期间的新消息', async (mode) => {
    const { api, emitRoomBatch } = await setup({ pocketIds: [10001] })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    const get = vi.mocked(window.mainAPI.pocketGetRoomMessages)
    const before = get.mock.calls.length
    let finish!: () => void
    get.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ messages: [], nextTime: 0 })
    }))
    emitRoomBatch({ kind: 'status', status: 'disconnected' })
    await vi.advanceTimersByTimeAsync(5000)
    for (let i = 0; i < 2; i++) {
      if (mode === '手动') {
        await expect(api.retryQChatConnection()).resolves.toBe(true)
      }
      else {
        emitRoomBatch({ kind: 'status', status: 'reconnecting' })
        emitRoomBatch({ kind: 'status', status: 'connected' })
      }
    }
    expect(get).toHaveBeenCalledTimes(before + 1)
    get.mockResolvedValueOnce({ messages: [roomMsg('missed', Date.now(), '断线期间')], nextTime: 0 })
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(get).toHaveBeenCalledTimes(before + 2)
    expect(api.messages.value.map(item => item.msgIdClient)).toContain('missed')
    await vi.advanceTimersByTimeAsync(25_000)
    expect(get).toHaveBeenCalledTimes(before + 2)
  })

  it.each(['切房', '隐藏窗口'])('重连补拉排队时%s，旧频道的补拉请求作废', async (action) => {
    const { api, emitRoomBatch } = await setup({ pocketIds: [10001, 10002] })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    const get = vi.mocked(window.mainAPI.pocketGetRoomMessages)
    let finish!: () => void
    get.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ messages: [], nextTime: 0 })
    }))
    emitRoomBatch({ kind: 'status', status: 'disconnected' })
    await vi.advanceTimersByTimeAsync(5000)
    emitRoomBatch({ kind: 'status', status: 'connected' })
    if (action === '切房')
      await api.selectRoom(10002)
    else
      visibilityMock.current!.value = 'hidden'
    await vi.advanceTimersByTimeAsync(0)
    const before = get.mock.calls.length
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(get).toHaveBeenCalledTimes(before)
  })

  it.each([
    { scenario: '断线重连', statuses: ['disconnected'] },
    { scenario: '另一窗口重建共享连接', statuses: ['disconnected', 'reconnecting', 'connecting'] },
  ] as const)('$scenario 后已订阅窗口恢复并立即补拉', async ({ statuses }) => {
    const { api, calls, emitRoomBatch } = await setup({
      pocketIds: [10001],
      roomPermissions: { 'ch-10001': openPermission },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    expect(api.qchatStatus.value).toBe('connected')
    const before = calls.messageFetched.length

    for (const status of statuses)
      emitRoomBatch({ kind: 'status', status })
    emitRoomBatch({ kind: 'status', status: 'connected' })
    await vi.advanceTimersByTimeAsync(0)
    expect(api.qchatStatus.value).toBe('connected')
    expect(calls.messageFetched.length).toBe(before + 1)
  })

  it('推送中断只影响当前频道：先复核权限，补拉成功后停止轮询', async () => {
    const channelId = 'ch-10001'
    const { api, calls, emitRoomBatch } = await setup({
      pocketIds: [10001],
      roomPermissions: { [channelId]: openPermission },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(6000)
    const before = calls.messageFetched.length
    const gap = { kind: 'sync-needed', serverId: 'srv-10001', channelId } as const

    emitRoomBatch({ ...gap, channelId: 'other' })
    await vi.advanceTimersByTimeAsync(5000)
    expect(calls.messageFetched).toHaveLength(before)

    vi.mocked(window.mainAPI.pocketInspectRoomChannel).mockRejectedValueOnce(new Error('请求超时'))
    emitRoomBatch(gap)
    emitRoomBatch(gap)
    await vi.advanceTimersByTimeAsync(5000)
    expect(calls.messageFetched).toHaveLength(before)
    expect(api.roomSyncPending.value).toBe(true)

    await vi.advanceTimersByTimeAsync(5000)
    expect(calls.messageFetched).toHaveLength(before + 1)
    expect(api.roomSyncPending.value).toBe(false)

    await vi.advanceTimersByTimeAsync(10000)
    expect(calls.messageFetched).toHaveLength(before + 1)
  })

  it('窗口隐藏暂停轮询，恢复可见立即补拉一次', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      roomPermissions: { 'ch-10001': openPermission },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    const before = calls.messageFetched.length

    visibilityMock.current!.value = 'hidden'
    await nextTick()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(calls.messageFetched.length).toBe(before)

    visibilityMock.current!.value = 'visible'
    await nextTick()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.messageFetched.length).toBe(before + 1)
  })

  it('房间重新开放：关闭态清除后轮询自动恢复', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      roomPermissions: { 'ch-10001': closedPermission },
      lastMessages: [],
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    expect(api.roomClosed.value).toBe(true)

    vi.mocked(window.mainAPI.pocketInspectRoomChannel).mockImplementation(async (channelId: string) => ({ status: 'ok', meta: { channelId, serverId: '', ownerId: 0, hasMsgBoard: true }, permission: { channelId, ...openPermission }, closed: false }))
    await api.selectRoom(null)
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    expect(api.roomClosed.value).toBe(false)

    const before = calls.messageFetched.length
    await vi.advanceTimersByTimeAsync(5_000)
    expect(calls.messageFetched.length).toBe(before + 1)
  })

  it('load 重建列表后，已关闭房间的预览仍从存档频道回填', async () => {
    const { api, setClosedChannels } = await setup({
      pocketIds: [10001],
      roomPermissions: { 'ch-10001': closedPermission },
      lastMessages: [
        { channelId: 'ch-archive', serverId: 'srv-10001', msgContent: '不说再见👋拜，后会有期！' },
      ],
    })
    setClosedChannels([{ ...ARCHIVE }])
    await api.load()
    expect(api.rooms.value[0].preview).toBe('不说再见👋拜，后会有期！')

    await api.load()
    expect(api.isRoomClosedOf(10001)).toBe(true)
    expect(api.rooms.value[0].preview).toBe('不说再见👋拜，后会有期！')
  })

  it('正常房间 load 仍按 jump 频道取预览，不误读同 server 的其它频道', async () => {
    const { api } = await setup({
      pocketIds: [10001],
      roomPermissions: { 'ch-10001': openPermission },
      lastMessages: [
        { channelId: 'ch-10001', serverId: 'srv-10001', msgContent: '当前频道最新' },
        { channelId: 'ch-other', serverId: 'srv-10001', msgContent: '别的频道' },
      ],
    })
    await api.load()
    expect(api.rooms.value[0].preview).toBe('当前频道最新')
  })

  it('关闭但没解析到历史频道：预览不被同 server 的其它频道误填', async () => {
    const { api } = await setup({
      pocketIds: [10001],
      roomPermissions: { 'ch-10001': closedPermission },
      lastMessages: [
        { channelId: 'ch-other', serverId: 'srv-10001', msgContent: '别的频道' },
      ],
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    expect(api.archiveChannelOf(10001)).toBeNull()
    expect(api.rooms.value[0].preview).toBe('')

    await api.load()
    expect(api.rooms.value[0].preview).toBe('')
  })
})

describe('use-pocket-rooms / 关闭频道快照（首屏）', () => {
  it('不点房间：快照到达即写入关闭标记、存档频道与告别语预览', async () => {
    const { api, setClosedChannels, setPreviews } = await setup({
      pocketIds: [10001],
      lastMessages: [{ channelId: 'ch-archive', serverId: 'srv-10001', msgContent: '不说再见👋拜，后会有期！' }],
    })
    await api.load()
    expect(api.isRoomClosedOf(10001)).toBe(false)

    setPreviews([{ channelId: 'ch-archive', msgContent: '不说再见👋拜，后会有期！' }])
    setClosedChannels([{ ...ARCHIVE }])
    await nextTick()
    await vi.advanceTimersByTimeAsync(0)

    expect(api.isRoomClosedOf(10001)).toBe(true)
    expect(api.archiveChannelOf(10001)).toEqual(ARCHIVE)
    expect(api.rooms.value[0].preview).toBe('不说再见👋拜，后会有期！')
  })

  it('进房先判关闭、快照后到：存档频道随快照补齐', async () => {
    const { api, setClosedChannels } = await setup({
      pocketIds: [10001],
      roomPermissions: { 'ch-10001': closedPermission },
      lastMessages: [{ channelId: 'ch-archive', serverId: 'srv-10001', msgContent: '告别' }],
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    expect(api.roomClosed.value).toBe(true)
    expect(api.archiveChannelOf(10001)).toBeNull()

    setClosedChannels([{ ...ARCHIVE }])
    await nextTick()
    expect(api.archiveChannelOf(10001)).toEqual(ARCHIVE)
  })

  it('快照不再列出该 server 的关闭频道：标记随即消失', async () => {
    const { api, setClosedChannels } = await setup({ pocketIds: [10001] })
    await api.load()
    setClosedChannels([{ ...ARCHIVE }])
    await nextTick()
    expect(api.isRoomClosedOf(10001)).toBe(true)

    // 房间重开后主进程复核会删掉该条目，标记不能留在渲染层
    setClosedChannels([])
    await nextTick()
    expect(api.isRoomClosedOf(10001)).toBe(false)
    expect(api.archiveChannelOf(10001)).toBeNull()
  })

  it('快照早于列表到达：load 末尾补同步', async () => {
    const { api, setClosedChannels } = await setup({
      pocketIds: [10001],
      lastMessages: [{ channelId: 'ch-archive', serverId: 'srv-10001', msgContent: '告别' }],
    })
    setClosedChannels([{ ...ARCHIVE }])
    await api.load()

    expect(api.isRoomClosedOf(10001)).toBe(true)
    expect(api.rooms.value[0].preview).toBe('告别')
  })

  it('别的 server 或当前 jump 频道都不算关闭历史频道', async () => {
    const { api, setClosedChannels } = await setup({ pocketIds: [10001] })
    await api.load()
    setClosedChannels([
      { serverId: 'srv-99999', channelId: 'ch-archive' },
      { serverId: 'srv-10001', channelId: 'ch-10001' },
    ])
    await nextTick()

    expect(api.isRoomClosedOf(10001)).toBe(false)
  })

  it('进房只为当前频道打一次 room/info，不逐个试同 server 的候选频道', async () => {
    const { api, setClosedChannels } = await setup({
      pocketIds: [10001],
      roomPermissions: { 'ch-10001': closedPermission },
      lastMessages: [
        { channelId: 'ch-archive', serverId: 'srv-10001', msgContent: '告别' },
        { channelId: 'ch-other', serverId: 'srv-10001', msgContent: '别的频道' },
      ],
    })
    await api.load()
    setClosedChannels([{ ...ARCHIVE }])
    await nextTick()

    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)

    expect(vi.mocked(window.mainAPI.pocketInspectRoomChannel).mock.calls.map(([cid]) => cid))
      .toEqual(['ch-10001'])
  })

  it('进房判为未关闭后，快照回填不再把标记带回来', async () => {
    const { api, setClosedChannels } = await setup({
      pocketIds: [10001],
      roomPermissions: { 'ch-10001': openPermission },
      lastMessages: [{ channelId: 'ch-archive', serverId: 'srv-10001', msgContent: '告别' }],
    })
    await api.load()
    setClosedChannels([{ ...ARCHIVE }])
    await nextTick()
    expect(api.isRoomClosedOf(10001)).toBe(true)

    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    expect(api.isRoomClosedOf(10001)).toBe(false)

    setClosedChannels([{ ...ARCHIVE }])
    await nextTick()
    expect(api.isRoomClosedOf(10001)).toBe(false)
  })

  it('同一 server 有多个已关闭频道：取快照首个（最新大房间），不被后一条覆盖', async () => {
    const { api, setClosedChannels, setPreviews } = await setup({
      pocketIds: [10001],
      lastMessages: [
        { channelId: 'ch-new', serverId: 'srv-10001', msgContent: '我好啦！' },
        { channelId: 'ch-old', serverId: 'srv-10001', msgContent: '[图片消息]' },
      ],
    })
    await api.load()
    // 主进程快照按 lastMsgList 顺序（最新在前）排好；旧频道排在后面
    setPreviews([{ channelId: 'ch-new', msgContent: '我好啦！' }, { channelId: 'ch-old', msgContent: '[图片消息]' }])
    setClosedChannels([
      { serverId: 'srv-10001', channelId: 'ch-new' },
      { serverId: 'srv-10001', channelId: 'ch-old' },
    ])
    await nextTick()
    await vi.advanceTimersByTimeAsync(0)

    expect(api.archiveChannelOf(10001)).toEqual({ serverId: 'srv-10001', channelId: 'ch-new' })
    expect(api.rooms.value[0].preview).toBe('我好啦！')
  })
})

describe('use-pocket-rooms / 预览镜像广播（替代 60s 轮询）', () => {
  it('广播更新非选中房间预览：不再发批量预览请求', async () => {
    const { api, setPreviews } = await setup({
      pocketIds: [10001, 10002],
      lastMessages: [
        { channelId: 'ch-10001', msgContent: '旧预览', msgTime: 100 },
        { channelId: 'ch-10002', msgContent: '旧预览', msgTime: 100 },
      ],
    })
    await api.load()

    setPreviews([
      { channelId: 'ch-10001', msgContent: '旧预览', msgTime: 100 },
      { channelId: 'ch-10002', msgContent: '广播来的新消息' },
    ])
    await nextTick()

    expect(api.rooms.value.find(room => room.userId === 10002)?.preview).toBe('广播来的新消息')
    // 首灌一次批量请求之后不再有第二次：预览更新全部来自镜像
    expect(window.mainAPI.pocketGetRoomLastMessages).toHaveBeenCalledTimes(1)
  })

  it('选中房间（大房间视图）不被镜像回写：预览归 5s 消息轮询', async () => {
    const { api, setPreviews } = await setup({
      pocketIds: [10001],
      roomPages: { 'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, 'first')] } } },
    })
    await api.load()
    await api.selectRoom(10001)

    setPreviews([{ channelId: 'ch-10001', msgContent: '滞后的快照' }])
    await nextTick()

    // 镜像不回写选中房间：预览保持广播前的值（进房 replace 不写预览），滞后的快照不得上左列
    expect(api.rooms.value[0].preview).toBe('')
  })

  it('关闭房间：镜像按存档频道回填告别语（closedChannels watch 不再打批量接口）', async () => {
    const { api, setClosedChannels, setPreviews } = await setup({ pocketIds: [10001] })
    await api.load()

    setPreviews([{ channelId: 'ch-archive', msgContent: '后会有期' }])
    setClosedChannels([{ serverId: 'srv-10001', channelId: 'ch-archive' }])
    await nextTick()

    expect(api.rooms.value[0].preview).toBe('后会有期')
    // closedChannels watch 不再打批量接口：全程只有 load 首灌那一次批量请求
    expect(window.mainAPI.pocketGetRoomLastMessages).toHaveBeenCalledTimes(1)
  })
})

describe('use-pocket-rooms / 首屏快照', () => {
  /** 快照行：只覆盖左列静态字段，口径与 utils/room-list-snapshot 一致 */
  function snapshotRow(userId: number, overrides: Partial<RoomSnapshotRow> = {}): RoomSnapshotRow {
    return {
      userId,
      nickname: `快照·${userId}`,
      avatar: '',
      teamName: '',
      teamColor: '',
      followSource: 'pocket',
      serverId: `srv-${userId}`,
      channelId: `ch-${userId}`,
      preview: '',
      ...overrides,
    }
  }

  function seedSnapshot(rows: RoomSnapshotRow[], ownerId = snapshotOwner()): void {
    storage.set(ROOM_LIST_SNAPSHOT_KEY, serializeRoomListSnapshot(ownerId, rows))
  }

  /** 卡住关注名单回包：用来观察「名单还没回来」那一刻的左列 */
  function holdFollows(ids: number[]) {
    let release!: () => void
    vi.mocked(window.mainAPI.pocketGetFollowedIds).mockImplementationOnce(
      () => new Promise<number[]>((resolve) => {
        release = () => resolve(ids)
      }),
    )
    return {
      release: () => release(),
    }
  }

  it('首帧水合：名单回来之前先摆上一轮的列表，随后被权威结果覆盖', async () => {
    seedSnapshot([snapshotRow(10002), snapshotRow(10001), snapshotRow(10005)])
    const { api } = await setup({ pocketIds: [10001, 10002] })

    // 直播与关注名单一起卡住：观察「什么都还没回来」那一刻的左列
    let releaseLive!: () => void
    apisMock.lives = () => new Promise((resolve) => {
      releaseLive = () => resolve({ next: '0', liveList: [] })
    })
    const follows = holdFollows([10001, 10002])
    const inflight = api.load()
    await vi.advanceTimersByTimeAsync(0)

    // 顺序照抄快照：直播还没回来（全体无开播标记），按当前判据重排会把在播条目压下去
    expect(api.rooms.value.map(room => room.nickname))
      .toEqual(['快照·10002', '快照·10001', '快照·10005'])

    releaseLive()
    follows.release()
    await inflight

    // 权威结果：取关的 10005 摘掉，昵称换成此刻名录里的口径
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001, 10002])
    expect(api.rooms.value[0].nickname).toBe('口袋用户 10001')
  })

  it('屏蔽优先：快照里的被屏蔽成员不水合', async () => {
    seedSnapshot([snapshotRow(10001), snapshotRow(10002)])
    const { api } = await setup({
      pocketIds: [10001, 10002],
      blockedFlags: [{ userId: 10002, realName: '乙', teamColor: '' }],
    })

    const follows = holdFollows([10001, 10002])
    const inflight = api.load()
    await vi.advanceTimersByTimeAsync(0)

    expect(api.rooms.value.map(room => room.userId)).toEqual([10001])

    follows.release()
    await inflight
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001])
  })

  it('换号：快照 owner 与当前口袋账号不符则不水合', async () => {
    seedSnapshot([snapshotRow(10001)], snapshotOwner('888'))
    const { api } = await setup({ pocketIds: [10001] })

    const follows = holdFollows([10001])
    const inflight = api.load()
    await vi.advanceTimersByTimeAsync(0)

    expect(api.rooms.value).toEqual([])

    follows.release()
    await inflight
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001])
  })

  it('userId / savedAt 不变但 accountId 变化：清空列表并按新账号重拉频道', async () => {
    const { api } = await setup({ pocketIds: [10001] })
    await api.load()
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001])

    const channelCalls = vi.mocked(window.mainAPI.pocketGetRoomChannels).mock.calls.length
    authMock.state.value = { ...authMock.state.value, accountId: 'acc-b' }
    await nextTick()
    await vi.waitFor(() => {
      expect(vi.mocked(window.mainAPI.pocketGetRoomChannels).mock.calls.length).toBeGreaterThan(channelCalls)
    })
  })

  it('预览后补：列表在批量预览回包之前就已就位', async () => {
    const { api } = await setup({ pocketIds: [10001] })
    let releasePreview!: () => void
    vi.mocked(window.mainAPI.pocketGetRoomLastMessages).mockImplementationOnce(
      () => new Promise((resolve) => {
        releasePreview = () => resolve([
          { channelId: 'ch-10001', starName: '甲', msgContent: '回包里的预览', msgTime: 0, unreadCount: null },
        ])
      }),
    )

    const inflight = api.load()
    await vi.advanceTimersByTimeAsync(0)

    // 列表已可用，预览还空着（它只是一行灰字，不压首屏）
    expect(api.rooms.value.map(room => room.userId)).toEqual([10001])
    expect(api.rooms.value[0].preview).toBe('')

    releasePreview()
    await inflight
    expect(api.rooms.value[0].preview).toBe('回包里的预览')
  })

  it('首灌成功后写快照（临时房间不落盘），退出登录即清空', async () => {
    const { api } = await setup({ pocketIds: [10001] })
    await api.load()
    await api.openTemporaryRoom(10002)
    await api.load()

    // 列表里有临时条目，快照里没有：它不属于关注名单，下次启动不该冒出来
    expect(api.rooms.value.map(room => [room.userId, !!room.temporary]))
      .toEqual([[10002, true], [10001, false]])
    const raw = storage.get(ROOM_LIST_SNAPSHOT_KEY) ?? ''
    expect((JSON.parse(raw) as { rooms: RoomSnapshotRow[] }).rooms.map(item => item.userId)).toEqual([10001])

    authMock.setLoggedIn(false)
    await vi.advanceTimersByTimeAsync(0)

    expect(storage.has(ROOM_LIST_SNAPSHOT_KEY)).toBe(false)
  })
})

describe('use-pocket-rooms / 切回页面的列表复用', () => {
  it('首灌完成后、窗口内：不需要重拉', async () => {
    const { api } = await setup({ pocketIds: [10001] })
    await api.load()
    expect(api.listNeedsReload()).toBe(false)
  })

  it('复用窗口（60s）到期后需要重拉', async () => {
    const { api } = await setup({ pocketIds: [10001] })
    await api.load()
    vi.advanceTimersByTime(60_001)
    expect(api.listNeedsReload()).toBe(true)
  })

  it('从未成功加载过（列表为空）需要重拉', async () => {
    const { api } = await setup({ pocketIds: [] })
    expect(api.listNeedsReload()).toBe(true)
  })

  it('屏蔽名单变化（在后台页面被屏蔽）：标脏，切回时重拉', async () => {
    const { api, setBlocked } = await setup({ pocketIds: [10001, 10002] })
    await api.load()
    expect(api.listNeedsReload()).toBe(false)
    setBlocked([10002])
    expect(api.listNeedsReload()).toBe(true)
  })

  it('账号关注镜像变化（notePocketFollow）：标脏，切回时重拉', async () => {
    const { api } = await setup({ pocketIds: [10001] })
    await api.load()
    const { usePocketFollowSync } = await import('@renderer/composables/use-pocket-follow')
    usePocketFollowSync().ids.value.add(10003)
    expect(api.listNeedsReload()).toBe(true)
  })

  it('登出：列表清空，切回时需要重拉（不沿用旧账号的列表）', async () => {
    const { api } = await setup({ pocketIds: [10001] })
    await api.load()
    expect(api.listNeedsReload()).toBe(false)
    authMock.setLoggedIn(false)
    await api.load()
    expect(api.rooms.value).toEqual([])
    expect(api.listNeedsReload()).toBe(true)
  })

  it('首灌进行中（loading）：切回不重复触发重拉', async () => {
    const { api } = await setup({ pocketIds: [10001] })
    await api.load()
    vi.advanceTimersByTime(61_000)
    expect(api.listNeedsReload()).toBe(true)

    // 快速来回切页：在途加载未完成时不再叠一次（否则新的会作废旧的，首灌永远完不成）
    const pending = api.load()
    expect(api.listNeedsReload()).toBe(false)
    await pending
    expect(api.listNeedsReload()).toBe(false)
  })

  it('拉取期间成员集合变化：签名按构建列表时的输入截取，下次切回仍会重拉', async () => {
    const { api } = await setup({ pocketIds: [10001] })
    const gate: { release?: () => void } = {}
    // 卡在 load 的末尾（预览批量），制造「列表已按旧输入构建、签名尚未截取」的窗口
    vi.mocked(window.mainAPI.pocketGetRoomLastMessages).mockImplementationOnce(() =>
      new Promise((resolve) => {
        gate.release = () => resolve([])
      }))

    const pending = api.load()
    await vi.advanceTimersByTimeAsync(0)
    // 此刻在成员页关注了另一个成员：当前输入已变，但列表不含它
    const { usePocketFollowSync } = await import('@renderer/composables/use-pocket-follow')
    usePocketFollowSync().ids.value.add(10003)
    expect(gate.release).toBeTypeOf('function')
    gate.release!()
    await pending

    // 签名记的是构建列表时的那份输入，与当前状态不符 → 下次激活仍会重拉
    expect(api.listNeedsReload()).toBe(true)
  })
})

describe('use-pocket-rooms / 精华缓存与排序键', () => {
  it('同一频道在 TTL 内再次进房：沿用缓存，不再拉精华', async () => {
    const { api, calls } = await setup({ pocketIds: [10001, 10002] })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    const first = calls.essenceFetched.length
    expect(first).toBeGreaterThan(0)

    await api.selectRoom(10002)
    await vi.advanceTimersByTimeAsync(50)
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)

    // 10002 是新频道，会拉一次；回到 10001 命中缓存，不再拉
    const afterSwitch = calls.essenceFetched.length
    expect(afterSwitch).toBe(first + 1)
    expect(calls.essenceFetched.filter(item => item.channelId === 'ch-10001')).toHaveLength(first)
  })

  it('精华缓存超过 TTL（5 分钟）：重新拉首屏', async () => {
    const { api, calls } = await setup({ pocketIds: [10001, 10002] })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    await api.selectRoom(10002)
    await vi.advanceTimersByTimeAsync(50)

    vi.advanceTimersByTime(5 * 60_000 + 1)
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)

    expect(calls.essenceFetched.filter(item => item.channelId === 'ch-10001').length).toBe(2)
  })

  it('登出清空精华缓存：重新登录后进同一频道必须重拉', async () => {
    const { api, calls } = await setup({ pocketIds: [10001] })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    const roomCalls = () => calls.essenceFetched.filter(item => item.channelId === 'ch-10001').length
    expect(roomCalls()).toBe(1)

    authMock.setLoggedIn(false)
    await api.load()
    authMock.setLoggedIn(true)
    await nextTick()
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)

    // 缓存已随账号清空：不能再靠它跳过请求
    expect(roomCalls()).toBe(2)
  })

  it('排序键化后结果与原判据一致：临时 > 置顶 > 已关闭沉底 > 直播 > 未读 > 昵称', async () => {
    const { api } = await setup({
      pocketIds: [10001, 10002, 10003],
      livePages: [{ next: '0', liveList: [live('L1', 10003)] }],
      directory: {
        10001: { realName: '甲', avatar: '', teamName: '', teamColor: '' },
        10002: { realName: '乙', avatar: '', teamName: '', teamColor: '' },
        10003: { realName: '丙', avatar: '', teamName: '', teamColor: '' },
      },
    })
    await api.load()
    // 直播的 10003 压过无直播的两位
    expect(api.rooms.value.map(room => room.userId)).toEqual([10003, 10001, 10002])
  })
})

describe('use-pocket-rooms / 同房重选的小房间校正门槛', () => {
  it('同房连续点击：60s 门槛内只首次强制校正，之后走缓存不打接口', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    const before = calls.smallChannelRefreshed.length

    await api.selectRoom(10001)
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    // 门槛内的重复点击不再发起任何枚举请求
    expect(calls.smallChannelRefreshed.length).toBe(before + 1)
    expect(calls.smallChannelRefreshed.at(-1)).toEqual({ userId: 10001, force: true })
  })

  it('快速重选不会用旧缓存取消进行中的频道校正', async () => {
    const serverId = 'srv-10001'
    const { api } = await setup({
      pocketIds: [10001],
      smallChannels: { 10001: { serverId, channelId: 'old' } },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    const next = Promise.withResolvers<PocketRoomChannel>()
    vi.mocked(window.mainAPI.pocketRefreshSmallChannel).mockReturnValueOnce(next.promise)
    await api.selectRoom(10001)
    await api.selectRoom(10001)
    next.resolve({ serverId, channelId: 'new' })
    await vi.advanceTimersByTimeAsync(0)
    expect(api.smallChannel.value?.channelId).toBe('new')
  })

  it('等待门禁时再次点选同一成员，普通进房只执行一次', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'small' } },
    })
    const pendingInspect = Promise.withResolvers<Awaited<ReturnType<typeof window.mainAPI.pocketInspectRoomChannel>>>()
    const baseInspect = vi.mocked(window.mainAPI.pocketInspectRoomChannel).getMockImplementation()!
    let heldSmall = false
    vi.mocked(window.mainAPI.pocketInspectRoomChannel).mockImplementation((channelId, force) => {
      if (channelId === 'small' && !heldSmall) {
        heldSmall = true
        return pendingInspect.promise
      }
      return baseInspect(channelId, force)
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    const entering = api.setViewMode('small')
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    pendingInspect.resolve({ status: 'ok', meta: { channelId: 'small', serverId: '', ownerId: 0, hasMsgBoard: true }, permission: { channelId: 'small', sendText: true, cdTime: 0, roomRole: '0', followFlag: true, hasMsgBoard: true }, closed: false })
    await entering
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.messageFetched.map(item => item.channelId)).toEqual(['ch-10001', 'small'])
  })

  it('同房重选超过 60s：再次强制校正（能拿到房主新换的小房间）', async () => {
    const smallChannels = { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } }
    const { api, calls } = await setup({ pocketIds: [10001], smallChannels })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    smallChannels[10001] = { serverId: 'srv-10001', channelId: 'ch-10001-small-new' }
    vi.advanceTimersByTime(60_001)
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    expect(calls.smallChannelRefreshed.at(-1)).toEqual({ userId: 10001, force: true })
    expect(api.smallChannel.value?.channelId).toBe('ch-10001-small-new')
  })

  it('同房重选强制校正成功后，server 频道资料缓存也作废重取', async () => {
    const serverChannels = {
      'srv-10001': [{ channelId: 'ch-10001-small', channelName: '旧小房间名' }],
    }
    const { api, calls } = await setup({
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } },
      serverChannels,
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.smallChannelName.value).toBe('旧小房间名')

    serverChannels['srv-10001'] = [{ channelId: 'ch-10001-small', channelName: '新小房间名' }]
    vi.advanceTimersByTime(60_001)
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(0)

    expect(api.smallChannelName.value).toBe('新小房间名')
    expect(calls.serverDetailFetched.filter(item => item.serverId === 'srv-10001')).toHaveLength(2)
  })
})

describe('use-pocket-rooms / 开发调试：小房间 QChat 只读预览', () => {
  function smallQChatMessage(id: string, timeMs: number, text: string, userId: number, nick: string): PocketRoomQChatMessage {
    return {
      serverId: 'srv-10001',
      channelId: 'ch-10001-small',
      fromAccount: `acc-${userId}`,
      fromClientType: 0,
      fromNick: nick,
      time: timeMs,
      type: 0,
      body: text,
      attachment: '',
      ext: JSON.stringify({ user: { userId: String(userId), nickName: nick, level: 5 } }),
      msgIdClient: id,
      msgIdServer: `srv-${id}`,
    }
  }

  function previewFixture() {
    return {
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } },
      roomQuestions: { 'ch-10001-small': { questionId: 'q1', question: '暗号是什么？' } },
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a', 100, '大房间留言')] } },
        'ch-10001-small': { 0: { nextTime: 0, messages: [roomMsg('s', 300, 'HTTP 小房间')] } },
      },
      qchatHistory: () => ({
        messages: [
          smallQChatMessage('h1', 1728000009000, '成员甲的小房间留言', 10001, '成员甲'),
          smallQChatMessage('f1', 1728000008000, '粉丝留言', 1, '粉丝甲'),
        ],
        hasMore: false,
        nextTime: 0,
      }),
    } satisfies SetupOptions
  }

  it('默认关闭：不影响普通用户，小房间仍被暗号门禁拦下，不触发 QChat 预览', async () => {
    const { api, calls } = await setup(previewFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)

    await api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(50)

    expect(api.smallLocked.value).toBe(true)
    expect(api.smallRequiresAnswer.value).toBe(true)
    expect(api.smallPreviewMode.value).toBe(false)
    expect(calls.qchatHistoryFetched).toHaveLength(0)
    expect(calls.messageFetched.some(item => item.channelId === 'ch-10001-small')).toBe(false)
  })

  it('开启后：保持暗号门禁锁定，只读预览 QChat 历史，不订阅频道/不走 HTTP/不可写', async () => {
    setDevSmallRoomQChatPreview(true)
    const { api, calls, emitRoomBatch } = await setup(previewFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)

    await api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(50)

    expect(api.smallLocked.value).toBe(true)
    expect(api.smallRequiresAnswer.value).toBe(true)
    expect(api.smallPreviewMode.value).toBe(true)
    expect(api.smallAlertsAvailable.value).toBe(false)
    expect(api.chatStatus.value).toBe('ready')
    expect(calls.messageFetched.some(item => item.channelId === 'ch-10001-small')).toBe(false)
    expect(calls.qchatReadOnlyEntered).toContainEqual({ serverId: 'srv-10001', channelId: 'ch-10001-small' })
    expect(calls.qchatHistoryFetched[0]).toMatchObject({
      serverId: 'srv-10001',
      channelId: 'ch-10001-small',
      beginTime: 0,
      endTime: 0,
      limit: 100,
    })
    // 只看成员：仅房主本人发言，粉丝留言被过滤（与实时推送 visibleInScope 同口径）
    expect(api.messages.value.map(item => item.text)).toEqual(['成员甲的小房间留言'])

    // 只读：回复 / 删除 / 发言全部禁止，实时推送丢弃
    const message = api.messages.value[0]
    expect(api.canReplyMessage(message)).toBe(false)
    expect(api.canDeleteMessage(message)).toBe(false)
    expect(await api.sendMessage('未验证不应发出')).toEqual({
      ok: false,
      message: '通过小房间入房验证后才能发言',
    })
    expect(await api.deleteOwnMessage(message)).toEqual({
      ok: false,
      message: '通过小房间入房验证后才能删除消息',
    })
    emitRoomBatch({
      kind: 'message',
      message: smallQChatMessage('live', 1728000010000, '实时推送', 10001, '成员甲'),
    })
    await nextTick()
    expect(api.messages.value.map(item => item.text)).toEqual(['成员甲的小房间留言'])

    // 切换全部消息：同一 QChat 只读预览通道，粉丝留言也进来
    api.messageScope.value = 'all'
    await vi.advanceTimersByTimeAsync(50)
    expect(api.messages.value.map(item => item.text)).toEqual(['粉丝留言', '成员甲的小房间留言'])
  })

  it('小房间锁定期间打开开关：保持上锁并进入只读预览', async () => {
    const { api, calls } = await setup(previewFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    await api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(50)
    expect(api.smallLocked.value).toBe(true)
    expect(api.smallPreviewMode.value).toBe(false)

    setDevSmallRoomQChatPreview(true)
    await vi.advanceTimersByTimeAsync(50)

    expect(api.smallLocked.value).toBe(true)
    expect(api.smallRequiresAnswer.value).toBe(true)
    expect(api.smallPreviewMode.value).toBe(true)
    expect(calls.qchatHistoryFetched.length).toBeGreaterThan(0)
    expect(api.messages.value.map(item => item.text)).toEqual(['成员甲的小房间留言'])
  })

  it('关闭开关：清空预览并通知主进程解除写保护，恢复原门禁界面', async () => {
    setDevSmallRoomQChatPreview(true)
    const { api, calls } = await setup(previewFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    await api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(50)
    expect(api.smallPreviewMode.value).toBe(true)
    expect(api.messages.value.length).toBeGreaterThan(0)

    setDevSmallRoomQChatPreview(false)
    await vi.advanceTimersByTimeAsync(50)

    expect(api.smallLocked.value).toBe(true)
    expect(api.smallRequiresAnswer.value).toBe(true)
    expect(api.smallPreviewMode.value).toBe(false)
    expect(api.messages.value).toEqual([])
    expect(calls.qchatLeft).toContainEqual({ serverId: 'srv-10001', channelId: 'ch-10001-small' })
  })

  it('鸡腿等无输入框门禁同样进入只读预览，保留原门禁说明且不可写', async () => {
    setDevSmallRoomQChatPreview(true)
    const { api, calls } = await setup({
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } },
      roomGates: {
        'ch-10001-small': { kind: 'chicken-leg', status: 2002, message: '最近30天内赠送过鸡腿礼物可访问频道' },
      },
      qchatHistory: () => ({
        messages: [smallQChatMessage('h1', 1728000009000, '鸡腿门禁下的预览', 10001, '成员甲')],
        hasMore: false,
        nextTime: 0,
      }),
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    await api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(50)

    expect(api.smallLocked.value).toBe(true)
    expect(api.smallGateNotice.value?.kind).toBe('chicken-leg')
    expect(api.smallRequiresAnswer.value).toBe(false)
    expect(api.smallPreviewMode.value).toBe(true)
    expect(calls.qchatReadOnlyEntered).toContainEqual({ serverId: 'srv-10001', channelId: 'ch-10001-small' })
    expect(calls.qchatHistoryFetched.length).toBeGreaterThan(0)
    expect(calls.messageFetched.some(item => item.channelId === 'ch-10001-small')).toBe(false)
    expect(api.messages.value.map(item => item.text)).toEqual(['鸡腿门禁下的预览'])
    expect(api.canReplyMessage(api.messages.value[0])).toBe(false)
    expect(await api.sendMessage('未解锁不应发出')).toEqual({
      ok: false,
      message: '通过小房间入房验证后才能发言',
    })
  })

  it('鸡腿门禁锁定期间打开开关：进入只读预览并保留门禁说明', async () => {
    const { api, calls } = await setup({
      pocketIds: [10001],
      smallChannels: { 10001: { serverId: 'srv-10001', channelId: 'ch-10001-small' } },
      roomGates: {
        'ch-10001-small': { kind: 'chicken-leg', status: 2002, message: '最近30天内赠送过鸡腿礼物可访问频道' },
      },
      qchatHistory: () => ({
        messages: [smallQChatMessage('h1', 1728000009000, '锁定期间开启开关后的预览', 10001, '成员甲')],
        hasMore: false,
        nextTime: 0,
      }),
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    await api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(50)
    expect(api.smallGateNotice.value?.kind).toBe('chicken-leg')
    expect(api.smallPreviewMode.value).toBe(false)

    setDevSmallRoomQChatPreview(true)
    await vi.advanceTimersByTimeAsync(50)

    expect(api.smallGateNotice.value?.kind).toBe('chicken-leg')
    expect(api.smallPreviewMode.value).toBe(true)
    expect(calls.qchatReadOnlyEntered).toContainEqual({ serverId: 'srv-10001', channelId: 'ch-10001-small' })
    expect(api.messages.value.map(item => item.text)).toEqual(['锁定期间开启开关后的预览'])
  })

  it('服务端答题通过：退出预览、解除写保护并恢复 HTTP 首屏与普通订阅', async () => {
    setDevSmallRoomQChatPreview(true)
    const { api, calls } = await setup({
      ...previewFixture(),
      roomAnswers: { 'ch-10001-small': 'open-sesame' },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    await api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(50)
    expect(api.smallPreviewMode.value).toBe(true)
    expect(api.messages.value.map(item => item.text)).toEqual(['成员甲的小房间留言'])

    expect((await api.unlockSmall('open-sesame')).ok).toBe(true)
    await vi.advanceTimersByTimeAsync(100)

    expect(calls.answerChecks.map(item => item.answer)).toEqual(['open-sesame'])
    expect(api.smallLocked.value).toBe(false)
    expect(api.smallPreviewMode.value).toBe(false)
    expect(calls.qchatReadOnlyEntered).toContainEqual({ serverId: 'srv-10001', channelId: 'ch-10001-small' })
    expect(calls.messageFetched.some(item => item.channelId === 'ch-10001-small')).toBe(true)
    const enter = vi.mocked(window.mainAPI.pocketRoomQChatEnter)
    expect(enter.mock.calls.at(-1)?.[1]).toBe('ch-10001-small')
    expect(enter.mock.calls.at(-1)?.[4]).toBe(false)
    expect(api.messages.value.map(item => item.text)).toContain('HTTP 小房间')
  })

  it('历史分页：上翻按游标拉更早一页并 prepend，到底后标记 exhausted', async () => {
    setDevSmallRoomQChatPreview(true)
    const { api, calls } = await setup({
      ...previewFixture(),
      qchatHistory: (query) => {
        if (query.endTime === 0) {
          return {
            messages: [smallQChatMessage('h1', 1728000002000, '新一页', 10001, '成员甲')],
            hasMore: true,
            nextTime: 1728000002000,
          }
        }
        if (query.endTime === 1728000002000) {
          return {
            messages: [smallQChatMessage('h2', 1728000000000, '更早一页', 10001, '成员甲')],
            hasMore: false,
            nextTime: 0,
          }
        }
        return { messages: [], hasMore: false, nextTime: 0 }
      },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    // 全部消息档一次只翻一页，便于验证手动上翻游标
    api.messageScope.value = 'all'
    await vi.advanceTimersByTimeAsync(50)
    await api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(50)
    expect(api.smallPreviewMode.value).toBe(true)
    expect(api.messages.value.map(item => item.text)).toEqual(['新一页'])
    expect(api.historyExhausted.value).toBe(false)

    await api.loadMoreHistory()
    await vi.advanceTimersByTimeAsync(50)

    expect(calls.qchatHistoryFetched.map(item => item.endTime)).toEqual([0, 1728000002000])
    expect(api.messages.value.map(item => item.text)).toEqual(['更早一页', '新一页'])
    expect(api.historyExhausted.value).toBe(true)
  })

  it('预览加载失败：如实落到错误态，仍保持门禁锁定与只读，不回落 HTTP', async () => {
    setDevSmallRoomQChatPreview(true)
    const { api, calls } = await setup({
      ...previewFixture(),
      qchatHistory: () => {
        throw new Error('云信拒绝访问该频道')
      },
    })
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    await api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(50)

    expect(api.smallLocked.value).toBe(true)
    expect(api.smallPreviewMode.value).toBe(true)
    expect(api.messages.value).toEqual([])
    expect(api.chatStatus.value).toBe('error')
    expect(api.chatStatusText.value).toBe('云信拒绝访问该频道')
    await api.retryRoomMessages()
    expect(api.smallLocked.value).toBe(true)
    expect(api.smallPreviewMode.value).toBe(true)
    expect(api.chatStatus.value).toBe('error')
    expect(calls.messageFetched.some(item => item.channelId === 'ch-10001-small')).toBe(false)
  })

  it('切回大房间：退出预览并清空预览消息', async () => {
    setDevSmallRoomQChatPreview(true)
    const { api, calls } = await setup(previewFixture())
    await api.load()
    await api.selectRoom(10001)
    await vi.advanceTimersByTimeAsync(50)
    await api.setViewMode('small')
    await vi.advanceTimersByTimeAsync(50)
    expect(api.smallPreviewMode.value).toBe(true)

    await api.setViewMode('room')
    await vi.advanceTimersByTimeAsync(50)

    expect(api.smallPreviewMode.value).toBe(false)
    expect(calls.qchatLeft).toContainEqual({ serverId: 'srv-10001', channelId: 'ch-10001-small' })
    expect(api.messages.value.map(item => item.text)).toEqual(['大房间留言'])
  })
})

describe('use-pocket-rooms / 房间消息内存缓存', () => {
  it('切回已访问房间：请求在途时先立即展示缓存消息，回包后无缝替换为最新消息', async () => {
    const { api } = await setup({
      pocketIds: [10001, 10002],
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a1', 1000, '成员甲旧消息', '成员甲')] } },
        'ch-10002': { 0: { nextTime: 0, messages: [roomMsg('b1', 1000, '成员乙消息', '成员乙')] } },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    expect(api.messages.value.map(item => item.text)).toEqual(['成员甲旧消息'])

    await api.selectRoom(10002)
    expect(api.messages.value.map(item => item.text)).toEqual(['成员乙消息'])

    // 切回成员甲时挂起首屏请求：此时应已同步恢复缓存消息，避免出现「正在加载房间消息…」占位。
    let resolveFresh!: (value: { messages: ReturnType<typeof roomMsg>[], nextTime: number }) => void
    const pending = new Promise<{ messages: ReturnType<typeof roomMsg>[], nextTime: number }>((resolve) => {
      resolveFresh = resolve
    })
    vi.mocked(window.mainAPI.pocketGetRoomMessages).mockImplementationOnce(() => pending)

    const switching = api.selectRoom(10001)
    expect(api.chatStatus.value).toBe('loading')
    expect(api.messages.value.map(item => item.text)).toEqual(['成员甲旧消息'])

    resolveFresh({
      messages: [
        roomMsg('a2', 2000, '成员甲新消息', '成员甲'),
        roomMsg('a1', 1000, '成员甲旧消息', '成员甲'),
      ],
      nextTime: 0,
    })
    await switching

    expect(api.chatStatus.value).toBe('ready')
    expect(api.messages.value.map(item => item.text)).toEqual(['成员甲旧消息', '成员甲新消息'])
  })

  it('登出清空房间消息缓存：重新登录后不展示旧会话缓存', async () => {
    const { api } = await setup({
      pocketIds: [10001, 10002],
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a1', 1000, '旧会话消息', '成员甲')] } },
        'ch-10002': { 0: { nextTime: 0, messages: [roomMsg('b1', 1000, '成员乙消息', '成员乙')] } },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    await api.selectRoom(10002)

    authMock.setLoggedIn(false)
    await api.load()
    authMock.setLoggedIn(true)
    await nextTick()
    await api.load()

    let resolveFresh!: (value: { messages: ReturnType<typeof roomMsg>[], nextTime: number }) => void
    const pending = new Promise<{ messages: ReturnType<typeof roomMsg>[], nextTime: number }>((resolve) => {
      resolveFresh = resolve
    })
    vi.mocked(window.mainAPI.pocketGetRoomMessages).mockImplementationOnce(() => pending)

    const switching = api.selectRoom(10001)
    expect(api.messages.value).toEqual([])

    resolveFresh({ messages: [roomMsg('a3', 3000, '新会话消息', '成员甲')], nextTime: 0 })
    await switching
    expect(api.messages.value.map(item => item.text)).toEqual(['新会话消息'])
  })

  it('普通切房时首屏消息最先发出，先于权限、精华、小房间发现与频道资料', async () => {
    const { api } = await setup({
      pocketIds: [10001],
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a1', 1000, '成员甲消息', '成员甲')] } },
      },
    })
    await api.load()

    const order: string[] = []
    const wrapOrder = <T extends (...args: never[]) => unknown>(fn: T, label: string) => {
      const mock = vi.mocked(fn)
      const prev = mock.getMockImplementation()
      mock.mockImplementation(((...args: never[]) => {
        order.push(label)
        return prev?.(...args)
      }) as T)
    }
    wrapOrder(window.mainAPI.pocketGetRoomMessages, 'messages')
    wrapOrder(window.mainAPI.pocketInspectRoomChannel, 'inspect')
    wrapOrder(window.mainAPI.pocketGetRoomEssenceMessages, 'essence')
    wrapOrder(window.mainAPI.pocketRefreshSmallChannel, 'small')
    wrapOrder(window.mainAPI.pocketGetServerDetail, 'detail')

    await api.selectRoom(10001)
    expect(order).toEqual(['messages', 'inspect', 'essence', 'small', 'detail'])
  })

  it('缓存恢复后首屏 loading 期间禁止上翻历史，避免与首屏 replace 竞态', async () => {
    const { api } = await setup({
      pocketIds: [10001, 10002],
      roomPages: {
        'ch-10001': {
          0: { nextTime: 1000, messages: [roomMsg('a1', 1000, '成员甲首屏旧消息', '成员甲')] },
          1000: { nextTime: 0, messages: [roomMsg('a0', 500, '更早历史消息', '成员甲')] },
        },
        'ch-10002': { 0: { nextTime: 0, messages: [roomMsg('b1', 1000, '成员乙消息', '成员乙')] } },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    await api.selectRoom(10002)

    let resolveFresh!: (value: { messages: ReturnType<typeof roomMsg>[], nextTime: number }) => void
    const pending = new Promise<{ messages: ReturnType<typeof roomMsg>[], nextTime: number }>((resolve) => {
      resolveFresh = resolve
    })
    vi.mocked(window.mainAPI.pocketGetRoomMessages).mockClear()
    vi.mocked(window.mainAPI.pocketGetRoomMessages).mockImplementationOnce(() => pending)

    const switching = api.selectRoom(10001)
    expect(api.chatStatus.value).toBe('loading')
    expect(api.messages.value.map(item => item.text)).toEqual(['成员甲首屏旧消息'])

    // 首屏在途期间调用 loadMoreHistory 必须被拦截，不能发出 prepend 请求。
    await api.loadMoreHistory()
    expect(window.mainAPI.pocketGetRoomMessages).toHaveBeenCalledTimes(1)

    resolveFresh({
      messages: [
        roomMsg('a2', 2000, '成员甲新消息', '成员甲'),
        roomMsg('a1', 1000, '成员甲首屏旧消息', '成员甲'),
      ],
      nextTime: 1000,
    })
    await switching

    // 首屏就绪后才允许正常上翻历史。
    expect(api.chatStatus.value).toBe('ready')
    await api.loadMoreHistory()
    expect(window.mainAPI.pocketGetRoomMessages).toHaveBeenCalledTimes(2)
    expect(api.messages.value.map(item => item.text)).toEqual(['更早历史消息', '成员甲首屏旧消息', '成员甲新消息'])
  })

  it('视口控制器在 chatStatus 为 loading（缓存恢复）期间不触发自动已读，就绪后才标已读', async () => {
    const { computed } = await import('vue')
    const { useRoomViewportScroll } = await import('../src/renderer/src/composables/rooms/use-room-viewport-scroll')
    const { api } = await setup({
      pocketIds: [10001, 10002],
      roomPages: {
        'ch-10001': { 0: { nextTime: 0, messages: [roomMsg('a1', 1000, '成员甲旧消息', '成员甲')] } },
        'ch-10002': { 0: { nextTime: 0, messages: [roomMsg('b1', 1000, '成员乙消息', '成员乙')] } },
      },
    })
    await api.load()
    await api.selectRoom(10001)
    await api.selectRoom(10002)

    const markRead = vi.fn(async () => {})
    const scrollScope = effectScope()
    scrollScope.run(() => {
      useRoomViewportScroll({
        messages: api.messages,
        messageTrimAllowed: api.messageTrimAllowed,
        selectedUserId: api.selectedUserId,
        viewMode: api.viewMode,
        chatStatus: api.chatStatus,
        pageVisible: computed(() => true),
        loadingMore: api.loadingMore,
        historyExhausted: api.historyExhausted,
        historyError: api.historyError,
        loadMoreHistory: api.loadMoreHistory,
        markRead,
        isEntryBusy: () => false,
        onUserScrollUp: () => {},
        onMeasureNewMessages: () => {},
        onResetCardState: () => {},
      })
    })
    try {
      let resolveFresh!: (value: { messages: ReturnType<typeof roomMsg>[], nextTime: number }) => void
      const pending = new Promise<{ messages: ReturnType<typeof roomMsg>[], nextTime: number }>((resolve) => {
        resolveFresh = resolve
      })
      vi.mocked(window.mainAPI.pocketGetRoomMessages).mockImplementationOnce(() => pending)

      const switching = api.selectRoom(10001)
      await nextTick()
      // 缓存已预填但首屏仍在 loading：即使 isEntryBusy() 为 false 也不能提前标已读。
      expect(api.chatStatus.value).toBe('loading')
      expect(api.messages.value.map(item => item.text)).toEqual(['成员甲旧消息'])
      expect(markRead).not.toHaveBeenCalled()

      resolveFresh({
        messages: [
          roomMsg('a2', 2000, '成员甲新消息', '成员甲'),
          roomMsg('a1', 1000, '成员甲旧消息', '成员甲'),
        ],
        nextTime: 0,
      })
      await switching
      await nextTick()

      expect(api.chatStatus.value).toBe('ready')
      expect(markRead).toHaveBeenCalledExactlyOnceWith(10001, 'room')
    }
    finally {
      scrollScope.stop()
    }
  })
})
