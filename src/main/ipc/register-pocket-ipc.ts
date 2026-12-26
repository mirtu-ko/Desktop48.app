import type { PocketRoomReplyTarget } from '@preload/ipc-contract'
import type { IpcMainInvokeEvent } from 'electron'
/**
 * 口袋48账号 IPC 通道注册：只接线，登录/凭证逻辑归 main/pocket48/pocket-auth.ts。
 */
import { isRoomAccessDeniedError } from '@common/pocket-room-access'
import { BrowserWindow } from 'electron'
import { pocketAccountKey } from '../../common/pocket-accounts'
import * as pocketAuth from '../pocket48/pocket-auth'
import {
  handlePocketDanmakuSend,
  handlePocketDanmakuStart,
  handlePocketDanmakuStop,
  resetPocketDanmakuSessions,
} from '../pocket48/pocket-danmaku'
import {
  assertRoomWriteAllowed,
  handleRoomQChatEnter,
  handleRoomQChatLeave,
  resetRoomQChatSessions,
  sendRoomMessage,
} from '../pocket48/pocket-room-qchat'
import * as pocketUnread from '../pocket48/pocket-unread'
import { closeAllShareWebWindows } from '../window/share-web-window'
import { openSiguaLoginWindow } from '../window/sigua-login-window'
import { broadcastIpc } from './send'
import { handleTraced } from './trace'

function checkFollowAccount(account: string): void {
  if (account !== pocketAccountKey(pocketAuth.getAuthState()))
    throw new Error('口袋账号已切换，请重试')
}

function resetAccountConnections(accountId: string | null, force = false, clearUnread = false): void {
  resetPocketDanmakuSessions()
  resetRoomQChatSessions()
  pocketUnread.setActiveAccount(accountId, force, clearUnread)
}

function broadcastAccounts(): void {
  broadcastIpc('pocketAccountsChanged', pocketAuth.listAccounts())
}

type AuthState = ReturnType<typeof pocketAuth.getAuthState>
interface AuthSnapshot {
  state: AuthState
  generation: number
}

function captureAuth(): AuthSnapshot {
  return { state: pocketAuth.getAuthState(), generation: pocketAuth.getSessionGeneration() }
}

/**
 * 账号激活态变化后的统一收尾：重置长连接会话、切换未读文件、广播登录态与账号列表。
 * 以 sessionGeneration 为权威判据（token 更换、同账号重登也会变化）；状态字段比较作为兜底。
 * 没有实际变化（如刷新、移除未激活账号）时只同步账号列表，不打断连接。
 */
function afterActiveAccountChanged(previous: AuthSnapshot, next: AuthState): AuthState {
  const previousState = previous.state
  const changed = previous.generation !== pocketAuth.getSessionGeneration()
    || previousState.accountId !== next.accountId
    || previousState.userId !== next.userId
    || previousState.savedAt !== next.savedAt
    || previousState.loggedIn !== next.loggedIn
  if (changed) {
    // 账号切换 / 登出后关掉旧身份的网页分享窗，避免页面里残留上一个账号的 token
    closeAllShareWebWindows()
    // 同一条目内大/小号原地切换（userId 变、accountId 不变）沿用同一未读文件会把旧身份水位带过去，
    // 必须清未读但保留频道缓存；同账号重登（userId 不变）则保留未读。
    const identityChanged = previousState.accountId === next.accountId && previousState.userId !== next.userId
    resetAccountConnections(next.accountId || null, true, identityChanged)
    broadcastIpc('pocketAuthChanged', next)
  }
  broadcastAccounts()
  return next
}

export function registerPocketIPC(): void {
  // token 失效：广播各窗口复位 pocket-auth 镜像（对端 stores/pocket-auth.ts），免得房间页已报
  // 「登录过期」而设置页仍显示已登录；未读归零复用同一钩子（setAuthExpiredNotifier 只能注册一次）。
  // 轮询对真失效不适用：它走「整轮冻结、未读不丢」，那是给瞬时网络故障的。
  pocketAuth.setAuthExpiredNotifier(() => {
    resetAccountConnections(null, true)
    broadcastIpc('pocketAuthExpired')
    broadcastAccounts()
  })
  handleTraced('pocketSendSms', (
    _event: IpcMainInvokeEvent,
    mobile: string,
    area?: string,
    answer?: string,
  ) => pocketAuth.sendSms(mobile, area, answer))
  handleTraced('pocketLoginByCode', async (
    _event: IpcMainInvokeEvent,
    mobile: string,
    code: string,
    area?: string,
  ) => {
    const previous = captureAuth()
    const state = await pocketAuth.loginByCode(mobile, code, area)
    return afterActiveAccountChanged(previous, state)
  })
  handleTraced('pocketLoginByPassword', async (
    _event: IpcMainInvokeEvent,
    mobile: string,
    password: string,
  ) => {
    const previous = captureAuth()
    const state = await pocketAuth.loginByPassword(mobile, password)
    return afterActiveAccountChanged(previous, state)
  })
  handleTraced('pocketLoginBySigua', async (event) => {
    const previous = captureAuth()
    const parent = BrowserWindow.fromWebContents(event.sender)
    const code = await openSiguaLoginWindow(parent)
    const state = await pocketAuth.loginBySiguaCode(code)
    return afterActiveAccountChanged(previous, state)
  })
  handleTraced('pocketLoginByToken', async (
    _event: IpcMainInvokeEvent,
    token: string,
    mobile?: string,
  ) => {
    const previous = captureAuth()
    const state = await pocketAuth.loginByToken(token, mobile)
    return afterActiveAccountChanged(previous, state)
  })
  handleTraced('pocketGetAuthState', () => pocketAuth.getAuthState())
  handleTraced('pocketGetLinkedAccounts', () => pocketAuth.getLinkedAccounts())
  handleTraced('pocketSwitchLinkedAccount', async (_event, userId) => {
    const previous = captureAuth()
    const state = await pocketAuth.switchLinkedAccount(userId)
    return afterActiveAccountChanged(previous, state)
  })
  handleTraced('pocketListAccounts', () => pocketAuth.listAccounts())
  handleTraced('pocketSwitchAccount', async (_event, accountId: string) => {
    const previous = captureAuth()
    const state = await pocketAuth.switchAccount(accountId)
    return afterActiveAccountChanged(previous, state)
  })
  handleTraced('pocketSwitchToGuest', () => {
    const previous = captureAuth()
    const state = pocketAuth.switchToGuest()
    return afterActiveAccountChanged(previous, state)
  })
  handleTraced('pocketRemoveAccount', (_event, accountId: string) => {
    const previous = captureAuth()
    const state = pocketAuth.removeAccount(accountId)
    const next = afterActiveAccountChanged(previous, state)
    pocketUnread.removeAccountUnread(accountId)
    return next
  })
  handleTraced('pocketLogout', () => {
    // 凭证要删，按它建立的聊天室长连接（含进房身份）一并断掉
    const previous = captureAuth()
    const removedAccountId = previous.state.accountId
    pocketAuth.logout()
    afterActiveAccountChanged(previous, pocketAuth.getAuthState())
    pocketUnread.removeAccountUnread(removedAccountId)
  })
  // IM 凭据（accid + imToken）不设通道：渲染层零调用方，token 不出主进程（内部直取 getImCredentials）
  handleTraced('pocketGetLiveGifts', (_event, liveId) => pocketAuth.getLiveGifts(liveId))
  handleTraced('pocketGetLiveGiftBalance', (_event, account) => pocketAuth.getLiveGiftBalance(account))
  handleTraced('pocketGetLiveGiftQuantities', (_event, giftId) => pocketAuth.getLiveGiftQuantities(giftId))
  handleTraced('pocketSendLiveGift', (_event, order) => pocketAuth.sendLiveGift(order))
  handleTraced('pocketGetRoomGifts', (_event, channelId) => pocketAuth.getRoomGifts(channelId))
  handleTraced('pocketGetRoomGiftQuantities', (_event, giftId) => pocketAuth.getRoomGiftQuantities(giftId))
  handleTraced('pocketSendRoomGift', (event, order) => {
    // order 来自渲染层：只读守卫先安全取 channelId，避免非法入参在解引用处抛 TypeError
    const channelId = order !== null && typeof order === 'object'
      ? (order as { channelId?: unknown }).channelId
      : undefined
    assertRoomWriteAllowed(event.sender, channelId)
    return pocketAuth.sendRoomGift(order)
  })
  handleTraced('pocketCheckGiftConsumeReminder', (_event, account) => pocketAuth.getGiftConsumeReminder(account))
  handleTraced('pocketRememberGiftConsumeReminder', (_event, account) => pocketAuth.rememberGiftConsumeReminder(account))
  handleTraced('pocketGetLiveGiftReview', (_event, account) => pocketAuth.getLiveGiftReview(account))
  handleTraced('pocketClearLiveGiftReview', (_event, account, reviewId) => pocketAuth.clearLiveGiftReview(account, reviewId))
  handleTraced('pocketGetLiveRoom', (_event: IpcMainInvokeEvent, liveId: string) =>
    pocketAuth.getLiveRoom(liveId))
  // 直播结束复盘（浮窗结束卡）：需登录 token，失败 reject 由调用方降级简版卡
  handleTraced('pocketGetLiveResult', (_event: IpcMainInvokeEvent, liveId: string) =>
    pocketAuth.getLiveResult(liveId))
  handleTraced('pocketVerifyLogin', async () => {
    const previous = captureAuth()
    const result = await pocketAuth.verifyLogin()
    // verifyLogin 会通过资料回写更新 userId；同样要按新身份收尾，不能只在账号切换 IPC 里处理
    if (result.valid)
      afterActiveAccountChanged(previous, pocketAuth.getAuthState())
    return result
  })
  handleTraced('pocketCheckIn', () => pocketAuth.checkIn())
  // 账号身份在读取凭证前校验，避免排队的旧 IPC 请求作用到新账号。
  handleTraced('pocketGetFollowedIds', (_event, account) => {
    checkFollowAccount(account)
    return pocketAuth.getFollowedIds()
  })
  handleTraced('pocketGetConversations', (_event, lastTime) => pocketAuth.getConversations(lastTime))
  handleTraced('pocketGetConversationMessages', (_event, targetUserId, lastTime) => pocketAuth.getConversationMessages(targetUserId, lastTime))
  // 翻牌（问答）：价格表 + 提问提交；校验在主进程，渲染层只展示 reject 文案
  handleTraced('pocketGetFanpaiCosts', (_event, memberId: string) => pocketAuth.getFanpaiCosts(memberId))
  handleTraced('pocketSubmitFanpaiQuestion', (_event, input, costs) => pocketAuth.submitFanpaiQuestion(input, costs))
  handleTraced('pocketGetSpeakPermission', (_event, fresh) => pocketAuth.getSpeakPermission({ fresh }))
  handleTraced('pocketFollowMember', (_event, userId, account) => {
    checkFollowAccount(account)
    return pocketAuth.followMember(userId)
  })
  handleTraced('pocketUnfollowMember', (_event, userId, account) => {
    checkFollowAccount(account)
    return pocketAuth.unfollowMember(userId)
  })
  // 成员房间（口袋「房间」频道留言流，非直播间弹幕）：解析频道，并用实时结果校正未读缓存
  // （成员换房后旧频道的未读不会一直挂着）
  handleTraced('pocketGetRoomChannel', async (_event: IpcMainInvokeEvent, userId: number) => {
    const channel = await pocketAuth.getRoomChannel(userId)
    pocketUnread.reconcileRoomChannel(userId, channel)
    return channel
  })
  // 批量频道解析（房间页首灌）：走持久化频道缓存，缺失才补解析；取关清理只归检测轮
  handleTraced('pocketGetRoomChannels', (_event: IpcMainInvokeEvent, userIds: number[]) =>
    pocketUnread.getRoomChannelsBatch(userIds))
  // 房间发言权限（room/info 的 userFunction）：房间级禁言时 sendText=false，输入框直接显示禁言态
  handleTraced('pocketGetRoomPermissions', async (_event: IpcMainInvokeEvent, channelId: string) => {
    try {
      const permission = await pocketAuth.getRoomPermissions(channelId)
      if (permission)
        pocketUnread.syncSmallChannelGate(channelId, null)
      return permission
    }
    catch (error) {
      syncGateFromError(channelId, error)
      throw error
    }
  })
  handleTraced('pocketGetRoomMessages', async (
    _event: IpcMainInvokeEvent,
    channelId: string,
    serverId: string,
    nextTime?: number,
    scope?: 'member' | 'all',
  ) => {
    try {
      return await pocketAuth.getRoomMessages(channelId, serverId, nextTime, scope)
    }
    catch (error) {
      if (isRoomAccessDeniedError(error)) {
        // 403 = 服务端当前拒绝读取：作废 room/info 短缓存并同步未读探测冷却，渲染层与主进程同时失效
        pocketAuth.invalidateRoomInfoCache(channelId)
        pocketUnread.markSmallChannelAccessDenied(channelId)
      }
      throw error
    }
  })
  // 房间精华消息：与消息范围无关，进房时拉一次
  handleTraced('pocketGetRoomEssenceMessages', (
    _event: IpcMainInvokeEvent,
    channelId: string,
    serverId: string,
    nextTime?: number,
  ) => pocketAuth.getRoomEssenceMessages(channelId, serverId, nextTime))
  // 批量最新消息（左侧列表预览）
  handleTraced('pocketGetRoomLastMessages', (_event: IpcMainInvokeEvent, serverIds: string[]) =>
    pocketAuth.getRoomLastMessages(serverIds))
  // 频道名（seine 频道详情），供房间 / 小房间 tab
  handleTraced('pocketGetServerChannels', (_event: IpcMainInvokeEvent, serverId: string) =>
    pocketAuth.getServerChannels(serverId))
  // 频道与 server 资料（频道图标 / 房间资料卡）
  handleTraced('pocketGetServerDetail', (_event: IpcMainInvokeEvent, serverId: string, force = false) =>
    pocketAuth.getServerDetail(serverId, force))
  // 房间服务器图标（team/server/list 的 serverIcon），左列头像用
  handleTraced('pocketGetRoomServerIcons', (_event: IpcMainInvokeEvent, serverIds: string[]) =>
    pocketAuth.getRoomServerIcons(serverIds))
  handleTraced('pocketDanmakuStart', (event, chatroomId: string, liveId: string) =>
    handlePocketDanmakuStart(chatroomId, liveId, event.sender))
  handleTraced('pocketDanmakuStop', (event, chatroomId: string) =>
    handlePocketDanmakuStop(chatroomId, event.sender))
  // 发弹幕：复用进房会话（13/6），不新建连接；未连接 reject 由渲染层提示
  handleTraced('pocketDanmakuSend', (_event, chatroomId: string, liveId: string, text: string) =>
    handlePocketDanmakuSend(chatroomId, liveId, text))
  /** room/info 业务失败原因挂在 cause 上：把门禁种类同步进未读缓存的单一真相源 */
  function syncGateFromError(channelId: string, error: unknown): void {
    const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined
    if (!cause || typeof cause !== 'object')
      return
    const kind = (cause as { kind?: unknown }).kind
    if (kind === 'question' || kind === 'chicken-leg' || kind === 'contribution' || kind === 'unknown')
      pocketUnread.syncSmallChannelGate(channelId, kind)
  }

  // 房间未读（主进程 60s 轮询，见 pocket-unread.ts）：快照 + 小房间频道查询 + 标记已读
  handleTraced('pocketUnreadState', () => pocketUnread.getState())
  // 小房间失效（房主更新后旧频道被删）：打开失败即作废归属，不等下轮检测
  handleTraced('pocketInvalidateSmallChannel', (_event: IpcMainInvokeEvent, userId: number) =>
    pocketUnread.invalidateSmallChannel(userId))
  // 重新发现小房间：本地未发现或旧频道刚失效（force 绕过发现间隔）
  handleTraced('pocketRefreshSmallChannel', (_event: IpcMainInvokeEvent, userId: number, force = false) =>
    pocketUnread.refreshSmallChannel(userId, force))
  // 小房间门禁：问题拉取（room/info 拦截信封）+ 作答校验
  handleTraced('pocketGetRoomQuestion', async (_event: IpcMainInvokeEvent, channelId: string, force = false) => {
    try {
      const question = await pocketAuth.getRoomQuestion(channelId, force)
      pocketUnread.syncSmallChannelGate(channelId, question ? 'question' : null)
      return question
    }
    catch (error) {
      syncGateFromError(channelId, error)
      throw error
    }
  })
  // 门禁定性（含非暗号门禁：赠送鸡腿 / 贡献 / 守护）：锁态与提示文案都读这一份
  handleTraced('pocketGetRoomGate', async (_event: IpcMainInvokeEvent, channelId: string, force = false) => {
    try {
      const gate = await pocketAuth.getRoomGate(channelId, force)
      pocketUnread.syncSmallChannelGate(channelId, gate?.kind ?? null)
      return gate
    }
    catch (error) {
      syncGateFromError(channelId, error)
      throw error
    }
  })
  handleTraced('pocketCheckRoomAnswer', (_event: IpcMainInvokeEvent, channelId: string, questionId: string, answer: string) =>
    pocketAuth.checkRoomAnswer(channelId, questionId, answer))
  // 房间消息发送（QChat 长连接，见 pocket-room-qchat.ts）：进房订阅 / 离房退订 / 发言 /
  // 删自己消息；删除走 HTTP，其余走 QChat 24/10
  handleTraced('pocketRoomQChatEnter', (event: IpcMainInvokeEvent, serverId: string, channelId: string, forceReconnect = false, preferVisitor = false, readOnly = false) =>
    handleRoomQChatEnter(serverId, channelId, event.sender, forceReconnect, preferVisitor, readOnly))
  handleTraced('pocketRoomQChatLeave', (event: IpcMainInvokeEvent, serverId: string, channelId: string) =>
    handleRoomQChatLeave(serverId, channelId, event.sender))
  handleTraced('pocketSendRoomMessage', (
    event: IpcMainInvokeEvent,
    serverId: string,
    channelId: string,
    text: string,
    reply?: PocketRoomReplyTarget,
  ) => {
    assertRoomWriteAllowed(event.sender, channelId)
    return sendRoomMessage(serverId, channelId, text, reply)
  })
  handleTraced('pocketDeleteRoomMessage', (
    event: IpcMainInvokeEvent,
    channelId: string,
    msgIdClient: string,
    msgTime: number,
  ) => {
    assertRoomWriteAllowed(event.sender, channelId)
    return pocketAuth.deleteRoomMessage(channelId, msgIdClient, msgTime)
  })
  // 标记已读并带回清零前的水位（分割线锚点，见 pocket-unread.markRead）
  handleTraced('pocketMarkRead', (_event: IpcMainInvokeEvent, userId: number, target?: 'room' | 'small') =>
    pocketUnread.markRead(userId, target))
  // 一键已读：主进程批量清全部未读频道，只广播一次（见 pocket-unread.markAllRead）
  handleTraced('pocketMarkAllRead', () => pocketUnread.markAllRead())
}
