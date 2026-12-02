/**
 * 口袋48账号 IPC 通道注册：只接线，登录/凭证逻辑归 main/pocket48/pocket-auth.ts。
 * 通道清单与 preload/index.ts 的 mainAPI 契约一一对应，两边改动请同步。
 */
import type { PocketRoomReplyTarget } from '@preload/ipc-contract'
import type { IpcMainInvokeEvent } from 'electron'
import { pocketAccountKey } from '../../common/pocket-accounts'
import * as pocketAuth from '../pocket48/pocket-auth'
import {
  handlePocketDanmakuSend,
  handlePocketDanmakuStart,
  handlePocketDanmakuStop,
  resetPocketDanmakuSessions,
} from '../pocket48/pocket-danmaku'
import {
  handleRoomQChatEnter,
  handleRoomQChatLeave,
  resetRoomQChatSessions,
  sendRoomMessage,
} from '../pocket48/pocket-room-qchat'
import * as pocketUnread from '../pocket48/pocket-unread'
import { broadcastIpc } from './send'
import { handleTraced } from './trace'

function checkFollowAccount(account: string): void {
  if (account !== pocketAccountKey(pocketAuth.getAuthState()))
    throw new Error('口袋账号已切换，请重试')
}

function resetAccountConnections(): void {
  resetPocketDanmakuSessions()
  resetRoomQChatSessions()
  pocketUnread.clearAccountUnread()
}

export function registerPocketIPC(): void {
  // token 失效清凭证时广播各窗口：渲染层 pocket-auth 镜像同步复位，
  // 免得房间页已报「登录过期」而设置页仍显示已登录（对端：stores/pocket-auth.ts）。
  // 未读即刻归零广播走同一钩子（setAuthExpiredNotifier 是单回调，只能注册一次）：
  // 轮询对 token 失效走「整轮冻结、未读不丢」，那是给瞬时网络故障的，真失效不适用
  pocketAuth.setAuthExpiredNotifier(() => {
    pocketUnread.clearAccountUnread()
    // 房间 QChat / 聊天室长连接用的是已作废 token，一并断掉
    resetRoomQChatSessions()
    broadcastIpc('pocketAuthExpired')
  })
  handleTraced('pocketSendSms', (
    _event: IpcMainInvokeEvent,
    mobile: string,
    area?: string,
    answer?: string,
  ) => pocketAuth.sendSms(mobile, area, answer))
  handleTraced('pocketLoginByCode', (
    _event: IpcMainInvokeEvent,
    mobile: string,
    code: string,
    area?: string,
  ) => pocketAuth.loginByCode(mobile, code, area))
  handleTraced('pocketLoginByToken', (
    _event: IpcMainInvokeEvent,
    token: string,
    mobile?: string,
  ) => pocketAuth.loginByToken(token, mobile))
  handleTraced('pocketGetAuthState', () => pocketAuth.getAuthState())
  handleTraced('pocketGetLinkedAccounts', () => pocketAuth.getLinkedAccounts())
  handleTraced('pocketSwitchLinkedAccount', async (_event, userId) => {
    const previous = pocketAuth.getAuthState()
    const state = await pocketAuth.switchLinkedAccount(userId)
    if (previous.userId !== state.userId || previous.savedAt !== state.savedAt) {
      resetAccountConnections()
      broadcastIpc('pocketAuthChanged', state)
    }
    return state
  })
  handleTraced('pocketLogout', () => {
    // 凭证既然要删，按该凭证建立的聊天室长连接（含进房身份）也一并断掉
    resetAccountConnections()
    return pocketAuth.logout()
  })
  // IM 凭据（accid + imToken）不设 IPC 通道：渲染层零调用方，token 不应出主进程
  // （pocket-danmaku 与 verifyLogin 均在主进程内部直取 getImCredentials）
  handleTraced('pocketGetChatroomId', (_event: IpcMainInvokeEvent, liveId: string) =>
    pocketAuth.getChatroomId(liveId))
  // 直播结束复盘（下播后浮窗结束卡的数据）：需登录 token，失败 reject 由调用方降级简版卡
  handleTraced('pocketGetLiveResult', (_event: IpcMainInvokeEvent, liveId: string) =>
    pocketAuth.getLiveResult(liveId))
  handleTraced('pocketVerifyLogin', () => pocketAuth.verifyLogin())
  handleTraced('pocketCheckIn', () => pocketAuth.checkIn())
  // 账号身份在读取凭证前校验，避免排队的旧 IPC 请求作用到新账号。
  handleTraced('pocketGetFollowedIds', (_event, account) => {
    checkFollowAccount(account)
    return pocketAuth.getFollowedIds()
  })
  handleTraced('pocketGetConversations', (_event, lastTime) => pocketAuth.getConversations(lastTime))
  handleTraced('pocketGetConversationMessages', (_event, targetUserId, lastTime) => pocketAuth.getConversationMessages(targetUserId, lastTime))
  // 翻牌（问答）：价格表读取 + 粉丝提问提交。校验在主进程，渲染层只需展示 reject 文案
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
  // 成员房间（口袋 App「房间」频道留言流，非直播间弹幕）：频道解析 + 历史消息拉取
  // 渲染层进房必走这里，顺手用实时解析结果校正未读缓存：成员换房后旧频道的未读不会一直挂着
  handleTraced('pocketGetRoomChannel', async (_event: IpcMainInvokeEvent, userId: number) => {
    const channel = await pocketAuth.getRoomChannel(userId)
    pocketUnread.reconcileRoomChannel(userId, channel)
    return channel
  })
  // 批量频道解析（房间页首灌）：走未读服务的持久化频道缓存，缺失才补解析；
  // 取关清理仍只归检测轮（子集调用不删名单外成员）
  handleTraced('pocketGetRoomChannels', (_event: IpcMainInvokeEvent, userIds: number[]) =>
    pocketUnread.getRoomChannelsBatch(userIds))
  // 房间发言权限（room/info 的 userFunction）：房主开房间级禁言时 sendText=false，渲染层据此在输入框直接显示禁言态
  handleTraced('pocketGetRoomPermissions', (_event: IpcMainInvokeEvent, channelId: string) =>
    pocketAuth.getRoomPermissions(channelId))
  handleTraced('pocketGetRoomMessages', (
    _event: IpcMainInvokeEvent,
    channelId: string,
    serverId: string,
    nextTime?: number,
    scope?: 'member' | 'all',
  ) => pocketAuth.getRoomMessages(channelId, serverId, nextTime, scope))
  // 房间精华消息（顶部置顶条与精华列表）：与消息范围无关，只在进房时拉一次
  handleTraced('pocketGetRoomEssenceMessages', (
    _event: IpcMainInvokeEvent,
    channelId: string,
    serverId: string,
    nextTime?: number,
  ) => pocketAuth.getRoomEssenceMessages(channelId, serverId, nextTime))
  // 批量最新消息（左侧列表预览）
  handleTraced('pocketGetRoomLastMessages', (_event: IpcMainInvokeEvent, serverIds: string[]) =>
    pocketAuth.getRoomLastMessages(serverIds))
  // 频道名（seine 频道详情）：房间 / 小房间 tab 显示真实频道名
  handleTraced('pocketGetServerChannels', (_event: IpcMainInvokeEvent, serverId: string) =>
    pocketAuth.getServerChannels(serverId))
  handleTraced('pocketDanmakuStart', (event, chatroomId: string, liveId: string) =>
    handlePocketDanmakuStart(chatroomId, liveId, event.sender))
  handleTraced('pocketDanmakuStop', (event, chatroomId: string) =>
    handlePocketDanmakuStop(chatroomId, event.sender))
  // 发弹幕：复用进房时建立的会话（13/6），不新建连接；未连接时 reject 由渲染层提示
  handleTraced('pocketDanmakuSend', (_event, chatroomId: string, liveId: string, text: string) =>
    handlePocketDanmakuSend(chatroomId, liveId, text))
  // 房间未读（主进程 60s 轮询检测，见 main/pocket48/pocket-unread.ts）：
  // 快照回取 + 小房间频道查询 + 标记已读（target 区分大/小房间）
  handleTraced('pocketUnreadState', () => pocketUnread.getState())
  // 小房间失效（房主更新后旧频道被删）：渲染层打开失败时立刻作废归属，不等下一轮检测
  handleTraced('pocketInvalidateSmallChannel', (_event: IpcMainInvokeEvent, userId: number) =>
    pocketUnread.invalidateSmallChannel(userId))
  // 重新发现小房间：选中成员时本地还没发现，或旧频道刚失效（force 绕过发现间隔）
  handleTraced('pocketRefreshSmallChannel', (_event: IpcMainInvokeEvent, userId: number, force = false) =>
    pocketUnread.refreshSmallChannel(userId, force))
  // 小房间门禁：问题拉取（room/info 拦截信封）+ 作答校验（万能密码客户端直通）
  handleTraced('pocketGetRoomQuestion', (_event: IpcMainInvokeEvent, channelId: string) =>
    pocketAuth.getRoomQuestion(channelId))
  // 门禁定性（含非暗号门禁：赠送鸡腿 / 贡献 / 守护）：锁态与提示文案都读这一份
  handleTraced('pocketGetRoomGate', (_event: IpcMainInvokeEvent, channelId: string) =>
    pocketAuth.getRoomGate(channelId))
  handleTraced('pocketCheckRoomAnswer', (_event: IpcMainInvokeEvent, channelId: string, questionId: string, answer: string) =>
    pocketAuth.checkRoomAnswer(channelId, questionId, answer))
  // 房间消息发送（QChat 圈组长连接，见 pocket-room-qchat.ts）：进房订阅 / 离房退订 /
  // 发言 / 删自己消息。删除走 HTTP（服务端按 accId 校验），其余走 QChat 24/10
  handleTraced('pocketRoomQChatEnter', (event: IpcMainInvokeEvent, serverId: string, channelId: string) =>
    handleRoomQChatEnter(serverId, channelId, event.sender))
  handleTraced('pocketRoomQChatLeave', (event: IpcMainInvokeEvent, serverId: string, channelId: string) =>
    handleRoomQChatLeave(serverId, channelId, event.sender))
  handleTraced('pocketSendRoomMessage', (
    _event: IpcMainInvokeEvent,
    serverId: string,
    channelId: string,
    text: string,
    reply?: PocketRoomReplyTarget,
  ) => sendRoomMessage(serverId, channelId, text, reply))
  handleTraced('pocketDeleteRoomMessage', (
    _event: IpcMainInvokeEvent,
    channelId: string,
    msgIdClient: string,
    msgTime: number,
  ) => pocketAuth.deleteRoomMessage(channelId, msgIdClient, msgTime))
  // 标记已读并带回清零前的水位（分割线锚点，见 pocket-unread.markRead）
  handleTraced('pocketMarkRead', (_event: IpcMainInvokeEvent, userId: number, target?: 'room' | 'small') =>
    pocketUnread.markRead(userId, target))
}
