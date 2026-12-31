import type { PocketGiftEffectRequest, PocketLiveAlert, PocketRoomReplyTarget } from '@preload/ipc-contract'
import type { IpcMainInvokeEvent } from 'electron'
/**
 * 口袋48账号 IPC 通道注册：只接线，登录/凭证逻辑归 main/pocket48/pocket-auth.ts。
 */
import { isRoomAccessDeniedError } from '@common/pocket-room-access'
import { BrowserWindow, ipcMain } from 'electron'
import { pocketAccountKey } from '../../common/pocket-accounts'
import { isDev } from '../electron-platform'
import * as pocketAuth from '../pocket48/pocket-auth'
import { getPocketBubbleSkin } from '../pocket48/pocket-bubble-skin'
import {
  handlePocketDanmakuSend,
  handlePocketDanmakuStart,
  handlePocketDanmakuStop,
  resetPocketDanmakuSessions,
} from '../pocket48/pocket-danmaku'
import { getPocketEntryEffect } from '../pocket48/pocket-entry-effect'
import { getPocketGiftEffect } from '../pocket48/pocket-gift-effect'
import { getRoomBubbleSkin } from '../pocket48/pocket-room-bubble-skin'
import {
  assertRoomWriteAllowed,
  handleRoomQChatEnter,
  handleRoomQChatLeave,
  readSubscribedRoomHistory,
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

function resetAccountConnections(accountId: string | null, identity?: pocketUnread.AccountIdentityChange): void {
  resetPocketDanmakuSessions()
  resetRoomQChatSessions()
  pocketUnread.setActiveAccount(accountId, true, !!identity, identity)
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
  const sameGeneration = previous.generation === pocketAuth.getSessionGeneration()
  const changed = !sameGeneration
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
    resetAccountConnections(next.accountId || null, identityChanged
      ? { previousUserId: previousState.userId, sameSession: sameGeneration && previousState.loggedIn && next.loggedIn }
      : undefined)
    broadcastIpc('pocketAuthChanged', next)
  }
  broadcastAccounts()
  return next
}

type TestAlert = { kind: 'room' | 'small', userId?: number } | { kind: 'live', live: PocketLiveAlert }

export function registerPocketIPC(testAlert: (request: TestAlert) => Promise<boolean>): void {
  // token 失效：广播各窗口复位 pocket-auth 镜像（对端 stores/pocket-auth.ts），免得房间页已报
  // 「登录过期」而设置页仍显示已登录；未读归零复用同一钩子（setAuthExpiredNotifier 只能注册一次）。
  // 轮询对真失效不适用：它走「整轮冻结、未读不丢」，那是给瞬时网络故障的。
  pocketAuth.setAuthExpiredNotifier(() => {
    resetAccountConnections(null)
    broadcastIpc('pocketAuthExpired')
    broadcastAccounts()
  })
  // room/info 单一出口同步小房间门禁真相源（权限 / 门禁 / 题面 / 房主反查共用同一监听）
  pocketAuth.setRoomChannelInspectListener((channelId, state) => {
    if (state.status === 'ok') {
      pocketUnread.rememberBigRoomNames({ channelId })
      pocketUnread.syncSmallChannelGate(channelId, null)
    }
    else if (state.status === 'gated') {
      pocketUnread.syncSmallChannelGate(channelId, state.gate.kind)
    }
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
  handleTraced('pocketGetFollowedIds', (_event, account, fresh) => {
    checkFollowAccount(account)
    return pocketAuth.getFollowedIds(fresh)
  })
  handleTraced('pocketGetConversations', (_event, lastTime) => pocketAuth.getConversations(lastTime))
  handleTraced('pocketGetConversationMessages', (_event, targetUserId, lastTime) => pocketAuth.getConversationMessages(targetUserId, lastTime))
  // 翻牌（问答）：价格表 + 提问提交；校验在主进程，渲染层只展示 reject 文案
  handleTraced('pocketGetFanpaiCosts', (_event, memberId: string) => pocketAuth.getFanpaiCosts(memberId))
  handleTraced('pocketSubmitFanpaiQuestion', (_event, input, costs) => pocketAuth.submitFanpaiQuestion(input, costs))
  handleTraced('pocketGetSpeakPermission', (_event, fresh) => pocketAuth.getSpeakPermission({ fresh }))
  handleTraced('pocketFollowMember', (_event, userId, account) => {
    checkFollowAccount(account)
    return pocketAuth.followMember(userId).then(() => {
      if (account === pocketAccountKey(pocketAuth.getAuthState()))
        pocketUnread.roomFollowsChanged()
    })
  })
  handleTraced('pocketUnfollowMember', (_event, userId, account) => {
    checkFollowAccount(account)
    return pocketAuth.unfollowMember(userId).then(() => {
      if (account === pocketAccountKey(pocketAuth.getAuthState()))
        pocketUnread.removeAlertFollow(userId)
    })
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
  // 房间频道统一查询（room/info）：权限 / 门禁 / 暗号题面 / 关闭态单入口
  handleTraced('pocketInspectRoomChannel', (_event: IpcMainInvokeEvent, channelId: string, force = false) =>
    pocketAuth.inspectRoomChannel(channelId, { force }))
  handleTraced('pocketRoomHistory', async (event, serverId, channelId, endTime, excludeMsgId) => {
    const allowed = () => pocketAuth.hasRecentRoomAccess(serverId, channelId) && pocketUnread.isKnownBigRoom(serverId, channelId)
    if (!allowed())
      return null
    const generation = pocketAuth.getSessionGeneration()
    try {
      const page = await readSubscribedRoomHistory(serverId, channelId, endTime, excludeMsgId, event.sender)
      if (generation !== pocketAuth.getSessionGeneration())
        throw new Error('登录状态已变更，请重试')
      return allowed() ? page : null
    }
    catch (error) {
      if (generation !== pocketAuth.getSessionGeneration())
        throw new Error('登录状态已变更，请重试')
      if (isRoomAccessDeniedError(error) || (error as { code?: number })?.code === 403 || /\b403\b/.test(String(error))) {
        // 旧 HTTP 首页可能还在途，撤销这次拒绝之前的确认和共享请求。
        pocketAuth.invalidateRoomAccess(serverId, channelId)
        pocketUnread.markSmallChannelAccessDenied(channelId)
        throw new Error('暂无权限访问该频道')
      }
      throw error
    }
  })

  handleTraced('pocketGetRoomMessages', async (
    event: IpcMainInvokeEvent,
    channelId: string,
    serverId: string,
    nextTime?: number,
    scope?: 'member' | 'all',
  ) => {
    const generation = pocketAuth.getSessionGeneration()
    try {
      const page = nextTime
        ? await pocketAuth.getRoomMessages(channelId, serverId, nextTime, scope)
        : await pocketUnread.getWindowRoomPage(event.sender, channelId, serverId, scope)
      if (generation !== pocketAuth.getSessionGeneration())
        throw new Error('登录状态已变更，请重试')
      return page
    }
    catch (error) {
      if (generation !== pocketAuth.getSessionGeneration())
        throw new Error('登录状态已变更，请重试')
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
  // 频道与 server 资料（频道图标 / 房间资料卡）
  handleTraced('pocketGetServerDetail', async (_event: IpcMainInvokeEvent, serverId: string, force = false) => {
    const generation = pocketAuth.getSessionGeneration()
    const detail = await pocketAuth.getServerDetail(serverId, force)
    if (generation === pocketAuth.getSessionGeneration())
      pocketUnread.rememberBigRoomNames({ serverId })
    return detail
  })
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
  // 弹幕聊天气泡皮肤（liveBubbleIosUrl）：主进程下载解包 + 按 URL 缓存，渲染层消费九宫格切片参数
  handleTraced('pocketBubbleSkin', (_event, url: string) => getPocketBubbleSkin(url))
  handleTraced('pocketRoomBubbleSkin', (_event, bubbleId: string) => getRoomBubbleSkin(bubbleId))
  // 全屏礼物特效（zipPath → giftpag.pag）：下载 + zipMd5 校验 + 解包 + 按 URL 缓存，渲染层用 libpag 播放
  handleTraced('pocketGiftEffect', (_event, request: PocketGiftEffectRequest) => getPocketGiftEffect(request))
  // 进场特效（liveIntoPromptIosUrl → giftpag.pag）：独立缓存表下载解包，渲染层叠加进场横幅播放
  handleTraced('pocketEntryEffect', (_event, url: string) => getPocketEntryEffect(url))
  // 房间未读（主进程 60s 轮询，见 pocket-unread.ts）：快照 + 小房间频道查询 + 标记已读
  handleTraced('pocketRoomAlertMembers', () => pocketUnread.getRoomAlertMembers())
  handleTraced('pocketSetRoomAlerts', (_event, account, userId, prefs) => {
    checkFollowAccount(account)
    return pocketUnread.setRoomAlerts(userId, prefs)
  })
  handleTraced('pocketAlertView', (_event, userId, kind) => pocketUnread.setAlertView(userId, kind))
  handleTraced('pocketConfirmLive', (_event, account, live) => {
    checkFollowAccount(account)
    pocketUnread.confirmAlertLive(live)
  })
  if (isDev) {
    ipcMain.handle('dev:pocket-room-alert-test', (_event, userId?: number, kind?: 'small' | 'room') =>
      testAlert({ kind: kind === 'small' ? 'small' : 'room', userId }))
    ipcMain.handle('dev:pocket-live-alert-test', (_event, live: PocketLiveAlert) =>
      testAlert({ kind: 'live', live }))
  }
  handleTraced('pocketUnreadState', () => pocketUnread.getState())
  // 小房间失效（房主更新后旧频道被删）：打开失败即作废归属，不等下轮检测
  handleTraced('pocketInvalidateSmallChannel', (_event: IpcMainInvokeEvent, userId: number) =>
    pocketUnread.invalidateSmallChannel(userId))
  // 重新发现小房间：本地未发现或旧频道刚失效（force 绕过发现间隔）
  handleTraced('pocketRefreshSmallChannel', (_event: IpcMainInvokeEvent, userId: number, force = false) =>
    pocketUnread.refreshSmallChannel(userId, force))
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
  ) => sendRoomMessage(serverId, channelId, event.sender, text, reply))
  handleTraced('pocketDeleteRoomMessage', async (
    event: IpcMainInvokeEvent,
    channelId: string,
    msgIdClient: string,
    msgTime: number,
  ) => {
    assertRoomWriteAllowed(event.sender, channelId)
    const generation = pocketAuth.getSessionGeneration()
    const state = await pocketAuth.inspectRoomChannel(channelId, { force: true })
    if (state.status !== 'ok' || state.permission.channelId !== channelId || generation !== pocketAuth.getSessionGeneration())
      throw new Error('房间访问权限已变更')
    assertRoomWriteAllowed(event.sender, channelId)
    return pocketAuth.deleteRoomMessage(channelId, msgIdClient, msgTime)
  })
  // 标记已读并带回清零前的水位（分割线锚点，见 pocket-unread.markRead）
  handleTraced('pocketMarkRead', (event: IpcMainInvokeEvent, userId: number, target?: 'room' | 'small', entering?: boolean) =>
    pocketUnread.markRead(userId, target, entering === true ? event.sender : undefined))
  // 一键已读：主进程批量清全部未读频道，只广播一次（见 pocket-unread.markAllRead）
  handleTraced('pocketMarkAllRead', () => pocketUnread.markAllRead())
}
