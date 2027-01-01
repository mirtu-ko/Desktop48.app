import type { FavoriteTrack } from '@common/album-favorites'
import type { AppConfig, ConfigKey, DanmakuDisplayKey, DanmakuDisplayToggle, FloatTopmost, RoomMessageDisplayKey, RoomMessageDisplayToggle, ThemeMode } from '@common/app-config'
import type { FeedbackInput } from '@common/feedback'
import type { PocketAccountEntry } from '@common/pocket-accounts'
import type { PocketChatroomDevSession, PocketDanmakuCaptureDevState, PocketDanmakuDevInjectResult } from '@common/pocket-danmaku-dev'
import type { RemoteConfigSnapshot } from '@common/remote-config'
import type { RoomQChatHistoryPage, RoomQChatHistoryQuery } from '@common/room-qchat-history-dev'
import type { DanmakuBatch, FfmpegDownloadProgress, FloatPlayerKind, FloatPlayerPayload, IpcEventArgs, IpcEventChannel, IpcInvokeArgs, IpcInvokeChannel, IpcInvokeReturn, mainAPI, MemberDataContent, MemberFlagKind, MemberTeamPromotion, NetRequestOptions, PocketAuthState, PocketDanmakuBatch, PocketFanpaiCost, PocketFanpaiQuestionInput, PocketGiftEffectRequest, PocketLiveAlert, PocketRoomAlerts, PocketRoomBatch, PocketRoomReplyTarget, PocketUnreadBatch, RoomAlbumDownloadProgress, RoomAlbumDownloadSource, TaskSnapshot, UpdaterState } from './ipc-contract'
import { describeUncloneableIpcArgs } from '@common/ipc-clone-guard'
import { contextBridge, ipcRenderer } from 'electron'

/** 类型化 invoke：通道与参数/返回值由 IpcInvokeMap 约束 */
function invokeIpc<Channel extends IpcInvokeChannel>(
  channel: Channel,
  ...args: IpcInvokeArgs<Channel>
): Promise<IpcInvokeReturn<Channel>> {
  // 开发期护栏：响应式 Proxy 会让结构化克隆抛 DataCloneError，Electron 的报错里没有通道名，
  // 只能凭现象猜功能。这里先试克隆一次把错误说清楚；生产构建 import.meta.env.DEV 恒为 false，整段被剪掉
  if (import.meta.env.DEV) {
    const problem = describeUncloneableIpcArgs(channel, args)
    if (problem)
      return Promise.reject(new Error(problem))
  }
  return ipcRenderer.invoke(channel, ...args)
}

/** 类型化事件订阅，返回取消函数 */
function onIpc<Channel extends IpcEventChannel>(
  channel: Channel,
  callback: (...args: IpcEventArgs<Channel>) => void,
): () => void {
  const listener = (_event: Electron.IpcRendererEvent, ...args: IpcEventArgs<Channel>) => callback(...args)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}
/**
 * 渲染进程 API —— **进程边界**：参数与返回值必须可序列化（结构化克隆）。
 * ⚠️ 对象 / 数组入参不能是 Vue 的响应式值：ref.value、reactive 的对象与数组都是 Proxy，
 * 克隆会抛 DataCloneError（Electron 只说「An object could not be cloned.」，看不出是哪个功能；
 * 房间回复曾因此 100% 发不出去）。要传状态先在调用方摊平成纯对象 / 数组，
 * 参考 use-pocket-rooms 的 replyPayloadOf、album-favorites 的 snapshot。
 * 分组顺序同 ipc-contract.d.ts，`satisfies mainAPI` 在编译期强制实现与契约一致。
 */
const api = {
  // ===== 网络请求 =====
  // 对端：main/ipc/register-system-ipc.ts（Electron net + 域名白名单）
  netRequest: (options: NetRequestOptions) => invokeIpc('netRequest', options),
  imageDataUrl: (url: string) => invokeIpc('imageDataUrl', url),
  netDiagnose: () => invokeIpc('netDiagnose'),
  feedbackMeta: () => invokeIpc('feedbackMeta'),
  submitFeedback: (input: FeedbackInput) => invokeIpc('submitFeedback', input),
  getRemoteConfig: () => invokeIpc('getRemoteConfig'),
  remoteConfigChanged: (callback: (_snapshot: RemoteConfigSnapshot) => void) =>
    onIpc('remoteConfigChanged', callback),

  // ===== 成员与屏蔽名单 =====
  // 对端：main/ipc/register-database-ipc.ts
  saveMemberData: (data: Partial<MemberDataContent>) => invokeIpc('saveMemberData', data),
  getAllMembers: () => invokeIpc('getAllMembers'),
  hasMembers: () => invokeIpc('hasMembers'),
  getMemberInfo: (userId: number) => invokeIpc('getMemberInfo', userId),
  getMemberTree: () => invokeIpc('getMemberTree'),
  getMemberFlags: (kind: MemberFlagKind) => invokeIpc('getMemberFlags', kind),
  setMemberFlags: (kind: MemberFlagKind, ids: Array<number | string>) => invokeIpc('setMemberFlags', kind, ids),
  addMemberFlag: (kind: MemberFlagKind, userId: number) => invokeIpc('addMemberFlag', kind, userId),
  addMemberFlags: (kind: MemberFlagKind, userIds: number[]) => invokeIpc('addMemberFlags', kind, userIds),
  removeMemberFlag: (kind: MemberFlagKind, userId: number) => invokeIpc('removeMemberFlag', kind, userId),
  getMemberTeamPromotions: () => invokeIpc('getMemberTeamPromotions'),
  setMemberTeamPromotion: (promotion: MemberTeamPromotion) => invokeIpc('setMemberTeamPromotion', promotion),
  removeMemberTeamPromotion: (userId: number) => invokeIpc('removeMemberTeamPromotion', userId),

  // ===== 曲目收藏 =====
  // 对端：main/ipc/register-album-favorites-ipc.ts（收藏存 userData/album-favorites.json）
  getAlbumFavorites: () => invokeIpc('getAlbumFavorites'),
  setAlbumFavorites: (items: FavoriteTrack[]) => invokeIpc('setAlbumFavorites', items),

  // ===== 应用配置 =====
  // 对端：main/ipc/register-config-ipc.ts（配置存 userData/app-config.json）
  // 线上返回 string；键值关联在此断言
  getConfig: <K extends ConfigKey>(key: K) => invokeIpc('getConfig', key) as Promise<AppConfig[K]>,
  setConfig: <K extends ConfigKey>(key: K, value: AppConfig[K]) => invokeIpc('setConfig', key, value),
  danmakuRetainedCountChanged: (callback: (count: number) => void) => onIpc('danmakuRetainedCountChanged', callback),
  danmakuDisplayChanged: (callback: (payload: { key: DanmakuDisplayKey, value: DanmakuDisplayToggle }) => void) => onIpc('danmakuDisplayChanged', callback),
  roomMessageDisplayChanged: (callback: (payload: { key: RoomMessageDisplayKey, value: RoomMessageDisplayToggle }) => void) => onIpc('roomMessageDisplayChanged', callback),
  themeModeChanged: (callback: (mode: ThemeMode) => void) => onIpc('themeModeChanged', callback),

  // ===== 文件系统与目录 =====
  // 对端：main/ipc/register-system-ipc.ts（相册下载在 main/pocket48/room-album-download.ts）
  openPath: (filePath: string) => invokeIpc('openPath', filePath),
  openShareWeb: (url: string) => invokeIpc('openShareWeb', url),
  selectDirectory: () => invokeIpc('selectDirectory'),
  pathJoin: (...paths: string[]) => invokeIpc('pathJoin', ...paths),
  copyImageToClipboard: (dataUrl: string) => invokeIpc('copyImageToClipboard', dataUrl),
  saveImageFile: (dataUrl: string, suggestedName: string) => invokeIpc('saveImageFile', dataUrl, suggestedName),
  roomAlbumDownload: (sources: RoomAlbumDownloadSource[], filterSmall: boolean) =>
    invokeIpc('roomAlbumDownload', sources, filterSmall),
  roomAlbumDownloadProgress: (callback: (_progress: RoomAlbumDownloadProgress) => void) =>
    onIpc('roomAlbumDownloadProgress', callback),

  // ===== 存储与缓存 =====
  // 对端：main/cache-storage.ts
  getStorageUsage: () => invokeIpc('getStorageUsage'),
  clearCache: () => invokeIpc('clearCache'),

  // ===== FFmpeg 环境 =====
  // 对端：main/ipc/register-system-ipc.ts（判定口径见 main/ffmpeg/ffmpeg-process.ts）
  getFfmpegStatus: (dir?: string) => invokeIpc('getFfmpegStatus', dir),
  // 对端：main/ffmpeg/ffmpeg-download.ts（进度走 ffmpegDownloadProgress）
  downloadFfmpeg: () => invokeIpc('downloadFfmpeg'),
  onFfmpegDownloadProgress: (callback: (_progress: FfmpegDownloadProgress) => void) =>
    onIpc('ffmpegDownloadProgress', callback),

  // ===== 直播播放 =====
  // 对端：main/ipc/register-stream-ipc.ts（业务在 stream.ts）
  createLiveStream: (rtmpUrl: string, liveId: string) => invokeIpc('createLiveStream', rtmpUrl, liveId),
  createBilibiliLiveStream: (roomId: number, liveId: string, forceRefresh?: boolean, qn?: number) => invokeIpc('createBilibiliLiveStream', roomId, liveId, forceRefresh, qn),
  stopLiveStream: (liveId: string) => invokeIpc('stopLiveStream', liveId),
  getBilibiliCookieStatus: () => invokeIpc('getBilibiliCookieStatus'),
  openBilibiliCookieLogin: () => invokeIpc('openBilibiliCookieLogin'),
  validateBilibiliCookie: () => invokeIpc('validateBilibiliCookie'),
  saveBilibiliCookie: (cookie: string) => invokeIpc('saveBilibiliCookie', cookie),
  clearBilibiliCookie: () => invokeIpc('clearBilibiliCookie'),

  // ===== B 站直播弹幕 =====
  // 对端：main/ipc/register-danmaku-ipc.ts（连接在 danmaku-session.ts）
  danmakuStart: (roomId: number) => invokeIpc('danmakuStart', roomId),
  danmakuStop: (roomId: number) => invokeIpc('danmakuStop', roomId),
  danmakuBatch: (callback: (_batch: DanmakuBatch) => void) =>
    onIpc('danmakuBatch', callback),

  // ===== 下载任务 =====
  // 对端：main/ipc/register-task-ipc.ts（通用机制在 register-ffmpeg-task.ts）
  downloadTaskStart: (url: string, filename: string, liveId: string) => invokeIpc('downloadTaskStart', url, filename, liveId),
  downloadTaskStarted: (callback: (_snapshot: TaskSnapshot) => void) =>
    onIpc('downloadTaskStarted', callback),
  downloadTaskProgress: (callback: (_liveId: string, _time: string) => void) =>
    onIpc('downloadTaskProgress', callback),
  downloadTaskEnd: (callback: (_liveId: string, _filePath: string) => void) =>
    onIpc('downloadTaskEnd', callback),
  downloadTaskError: (callback: (_liveId: string, _error: string) => void) =>
    onIpc('downloadTaskError', callback),
  downloadTaskStop: (liveId: string) => ipcRenderer.send(`downloadTaskStop:${liveId}`),
  downloadTaskList: () => invokeIpc('downloadTaskList'),
  downloadTaskRemove: (liveId: string) => invokeIpc('downloadTaskRemove', liveId),
  downloadTaskNeedUrl: (callback: (_liveId: string) => void) => onIpc('downloadTaskNeedUrl', callback),
  downloadTaskSupplyUrl: (liveId: string, url: string) => invokeIpc('downloadTaskSupplyUrl', liveId, url),

  // ===== 录制任务 =====
  // 对端：main/ipc/register-task-ipc.ts，通用任务机制在 main/ffmpeg/register-ffmpeg-task.ts
  recordTaskStart: (url: string, filename: string, liveId: string) => invokeIpc('recordTaskStart', url, filename, liveId),
  // 任务已在主进程登记（广播给全部窗口）：其它窗口据此把它补进自己的任务列表
  recordTaskStarted: (callback: (_snapshot: TaskSnapshot) => void) =>
    onIpc('recordTaskStarted', callback),
  recordTaskProgress: (callback: (_liveId: string, _time: string) => void) =>
    onIpc('recordTaskProgress', callback),
  recordTaskEnd: (callback: (_liveId: string, _filePath: string) => void) =>
    onIpc('recordTaskEnd', callback),
  recordTaskError: (callback: (_liveId: string, _error: string) => void) =>
    onIpc('recordTaskError', callback),
  recordTaskStop: (liveId: string) => ipcRenderer.send(`recordTaskStop:${liveId}`),
  recordTaskList: () => invokeIpc('recordTaskList'),
  recordTaskRemove: (liveId: string) => invokeIpc('recordTaskRemove', liveId),
  // 续录前主进程索要最新源地址（广播）；本窗口持有该直播会话时回填
  recordTaskNeedUrl: (callback: (_liveId: string) => void) => onIpc('recordTaskNeedUrl', callback),
  recordTaskSupplyUrl: (liveId: string, url: string) => invokeIpc('recordTaskSupplyUrl', liveId, url),

  // ===== 独立播放窗口 =====
  // 对端：main/ipc/register-float-window-ipc.ts，窗口生命周期在 main/window/float-window.ts
  openFloatWindow: (kind: FloatPlayerKind, payload: FloatPlayerPayload) => invokeIpc('openFloatWindow', kind, payload),
  floatPlayerGetPayload: (kind: FloatPlayerKind, liveId: string) => invokeIpc('floatPlayerGetPayload', kind, liveId),
  floatWindowFitAspect: (aspect: number) => invokeIpc('floatWindowFitAspect', aspect),
  floatWindowSetPlaying: (playing: boolean) => invokeIpc('floatWindowSetPlaying', playing),
  // 置顶：get/set 作用于发起窗口，SetTopmostPreference 写全局偏好并波及所有窗
  floatWindowGetTopmost: () => invokeIpc('floatWindowGetTopmost'),
  floatWindowSetTopmost: (topmost: FloatTopmost) => invokeIpc('floatWindowSetTopmost', topmost),
  floatWindowSetTopmostPreference: (topmost: FloatTopmost) => invokeIpc('floatWindowSetTopmostPreference', topmost),
  notifyLiveUnavailable: (liveId: string) => invokeIpc('notifyLiveUnavailable', liveId),
  // liveUnavailable 由 IpcEventMap 自动派生，此处必须实现以满足 satisfies mainAPI
  liveUnavailable: (callback: (_liveId: string) => void) =>
    onIpc('liveUnavailable', callback),

  // ===== 窗口与电源 =====
  // 对端：main/ipc/register-window-ipc.ts，窗口引用与休眠状态归 main/app.ts 管理
  windowMinimize: () => invokeIpc('windowMinimize'),
  windowToggleMaximize: () => invokeIpc('windowToggleMaximize'),
  windowClose: () => invokeIpc('windowClose'),
  windowIsMaximized: () => invokeIpc('windowIsMaximized'),
  windowTopmostSupported: () => invokeIpc('windowTopmostSupported'),
  windowOnMaximizeChange: (callback: (_isMaximized: boolean) => void) =>
    onIpc('windowOnMaximizeChange', callback),
  // windowOnTopmostChange 由 IpcEventMap 派生：主进程写入置顶偏好后广播
  windowOnTopmostChange: (callback: (_preference: FloatTopmost) => void) =>
    onIpc('windowOnTopmostChange', callback),
  preventSleep: () => invokeIpc('preventSleep'),
  allowSleep: (id: number) => invokeIpc('allowSleep', id),

  // ===== 应用更新 =====
  // 对端：main/ipc/register-updater-ipc.ts，状态机在 main/updater/engine.ts
  getAppVersion: () => invokeIpc('getAppVersion'),
  updaterGetState: () => invokeIpc('updaterGetState'),
  updaterCheck: () => invokeIpc('updaterCheck'),
  updaterDownload: () => invokeIpc('updaterDownload'),
  updaterInstall: () => invokeIpc('updaterInstall'),
  updaterDismiss: () => invokeIpc('updaterDismiss'),
  // updaterState 由 IpcEventMap 自动派生，此处必须实现以满足 satisfies mainAPI
  updaterState: (callback: (_state: UpdaterState) => void) =>
    onIpc('updaterState', callback),

  // ===== 口袋48账号 =====
  // 对端：main/ipc/register-pocket-ipc.ts；登录与凭证存储在 main/pocket48/pocket-auth.ts。
  // IM 凭据（accid + imToken）不在此暴露：渲染层零调用方，token 只留在主进程
  pocketSendSms: (mobile: string, area?: string, answer?: string) =>
    invokeIpc('pocketSendSms', mobile, area, answer),
  pocketLoginByCode: (mobile: string, code: string, area?: string) =>
    invokeIpc('pocketLoginByCode', mobile, code, area),
  pocketLoginByPassword: (mobile: string, password: string) =>
    invokeIpc('pocketLoginByPassword', mobile, password),
  pocketLoginBySigua: () => invokeIpc('pocketLoginBySigua'),
  pocketLoginByToken: (token: string, mobile?: string) =>
    invokeIpc('pocketLoginByToken', token, mobile),
  pocketGetAuthState: () => invokeIpc('pocketGetAuthState'),
  pocketGetLinkedAccounts: () => invokeIpc('pocketGetLinkedAccounts'),
  pocketSwitchLinkedAccount: (userId: string) => invokeIpc('pocketSwitchLinkedAccount', userId),
  pocketListAccounts: () => invokeIpc('pocketListAccounts'),
  pocketSwitchAccount: (accountId: string) => invokeIpc('pocketSwitchAccount', accountId),
  pocketSwitchToGuest: () => invokeIpc('pocketSwitchToGuest'),
  pocketRemoveAccount: (accountId: string) => invokeIpc('pocketRemoveAccount', accountId),
  pocketLogout: () => invokeIpc('pocketLogout'),
  pocketGetLiveGifts: (liveId: string) => invokeIpc('pocketGetLiveGifts', liveId),
  pocketGetLiveGiftBalance: (account: string) => invokeIpc('pocketGetLiveGiftBalance', account),
  pocketGetLiveGiftQuantities: (giftId: string) => invokeIpc('pocketGetLiveGiftQuantities', giftId),
  pocketSendLiveGift: order => invokeIpc('pocketSendLiveGift', order),
  pocketGetRoomGifts: (channelId: string) => invokeIpc('pocketGetRoomGifts', channelId),
  pocketGetRoomGiftQuantities: (giftId: string) => invokeIpc('pocketGetRoomGiftQuantities', giftId),
  pocketSendRoomGift: order => invokeIpc('pocketSendRoomGift', order),
  pocketCheckGiftConsumeReminder: (account: string) => invokeIpc('pocketCheckGiftConsumeReminder', account),
  pocketRememberGiftConsumeReminder: (account: string) => invokeIpc('pocketRememberGiftConsumeReminder', account),
  pocketGetLiveGiftReview: (account: string) => invokeIpc('pocketGetLiveGiftReview', account),
  pocketClearLiveGiftReview: (account: string, reviewId: string) => invokeIpc('pocketClearLiveGiftReview', account, reviewId),
  pocketGetLiveRoom: (liveId: string) => invokeIpc('pocketGetLiveRoom', liveId),
  pocketGetLiveResult: (liveId: string) => invokeIpc('pocketGetLiveResult', liveId),
  pocketVerifyLogin: () => invokeIpc('pocketVerifyLogin'),
  pocketCheckIn: () => invokeIpc('pocketCheckIn'),
  pocketGetFollowedIds: (account: string, fresh?: boolean) => invokeIpc('pocketGetFollowedIds', account, fresh),
  pocketGetConversations: (lastTime?: number) => invokeIpc('pocketGetConversations', lastTime),
  pocketGetConversationMessages: (targetUserId: string, lastTime?: number) => invokeIpc('pocketGetConversationMessages', targetUserId, lastTime),
  pocketGetFanpaiCosts: (memberId: string) => invokeIpc('pocketGetFanpaiCosts', memberId),
  pocketSubmitFanpaiQuestion: (input: PocketFanpaiQuestionInput, costs?: PocketFanpaiCost[]) =>
    invokeIpc('pocketSubmitFanpaiQuestion', input, costs),
  pocketGetSpeakPermission: (fresh?: boolean) => invokeIpc('pocketGetSpeakPermission', fresh),
  pocketFollowMember: (userId: number, account: string) => invokeIpc('pocketFollowMember', userId, account),
  pocketUnfollowMember: (userId: number, account: string) => invokeIpc('pocketUnfollowMember', userId, account),
  pocketGetRoomChannel: (userId: number) => invokeIpc('pocketGetRoomChannel', userId),
  pocketGetRoomChannels: (userIds: number[]) => invokeIpc('pocketGetRoomChannels', userIds),
  pocketInspectRoomChannel: (channelId: string, force = false) => invokeIpc('pocketInspectRoomChannel', channelId, force),
  pocketRoomHistory: (serverId: string, channelId: string, endTime: number, excludeMsgId: string) =>
    invokeIpc('pocketRoomHistory', serverId, channelId, endTime, excludeMsgId),
  pocketGetRoomMessages: (channelId: string, serverId: string, nextTime?: number, scope?: 'member' | 'all') =>
    invokeIpc('pocketGetRoomMessages', channelId, serverId, nextTime, scope),
  pocketGetRoomEssenceMessages: (channelId: string, serverId: string, nextTime?: number) =>
    invokeIpc('pocketGetRoomEssenceMessages', channelId, serverId, nextTime),
  pocketGetRoomLastMessages: (serverIds: string[]) => invokeIpc('pocketGetRoomLastMessages', serverIds),
  pocketGetServerDetail: (serverId: string, force = false) => invokeIpc('pocketGetServerDetail', serverId, force),
  pocketGetRoomServerIcons: (serverIds: string[]) => invokeIpc('pocketGetRoomServerIcons', serverIds),
  pocketDanmakuStart: (chatroomId: string, liveId: string) => invokeIpc('pocketDanmakuStart', chatroomId, liveId),
  pocketDanmakuStop: (chatroomId: string) => invokeIpc('pocketDanmakuStop', chatroomId),
  pocketDanmakuSend: (chatroomId: string, liveId: string, text: string) =>
    invokeIpc('pocketDanmakuSend', chatroomId, liveId, text),
  pocketBubbleSkin: (url: string) => invokeIpc('pocketBubbleSkin', url),
  pocketRoomBubbleSkin: (bubbleId: string) => invokeIpc('pocketRoomBubbleSkin', bubbleId),
  pocketGiftEffect: (request: PocketGiftEffectRequest) => invokeIpc('pocketGiftEffect', request),
  pocketEntryEffect: (url: string) => invokeIpc('pocketEntryEffect', url),
  // pocketDanmakuBatch 由 IpcEventMap 自动派生，此处必须实现以满足 satisfies mainAPI
  pocketDanmakuBatch: (callback: (_batch: PocketDanmakuBatch) => void) =>
    onIpc('pocketDanmakuBatch', callback),
  // pocketAuthExpired 由 IpcEventMap 派生：主进程清失效凭证时广播
  pocketAuthExpired: (callback: () => void) =>
    onIpc('pocketAuthExpired', callback),
  pocketAuthChanged: (callback: (_state: PocketAuthState) => void) =>
    onIpc('pocketAuthChanged', callback),
  pocketAccountsChanged: (callback: (_accounts: PocketAccountEntry[]) => void) =>
    onIpc('pocketAccountsChanged', callback),

  // 房间消息发送（QChat 圈组长连接）：对端 main/pocket48/pocket-room-qchat.ts
  pocketRoomQChatEnter: (serverId: string, channelId: string, forceReconnect = false, preferVisitor = false, readOnly = false) =>
    invokeIpc('pocketRoomQChatEnter', serverId, channelId, forceReconnect, preferVisitor, readOnly),
  pocketRoomQChatLeave: (serverId: string, channelId: string) => invokeIpc('pocketRoomQChatLeave', serverId, channelId),
  pocketSendRoomMessage: (serverId: string, channelId: string, text: string, reply?: PocketRoomReplyTarget) =>
    invokeIpc('pocketSendRoomMessage', serverId, channelId, text, reply),
  pocketDeleteRoomMessage: (channelId: string, msgIdClient: string, msgTime: number) =>
    invokeIpc('pocketDeleteRoomMessage', channelId, msgIdClient, msgTime),
  // pocketRoomBatch 由 IpcEventMap 自动派生，此处必须实现以满足 satisfies mainAPI
  pocketRoomBatch: (callback: (_batch: PocketRoomBatch) => void) =>
    onIpc('pocketRoomBatch', callback),

  // ===== 房间未读 =====
  // 对端：main/pocket48/pocket-unread.ts（主进程唯一真相，检测不受窗口失焦节流）
  pocketRoomAlertMembers: () => invokeIpc('pocketRoomAlertMembers'),
  pocketSetRoomAlerts: (account: string, userId: number, alerts: PocketRoomAlerts) => invokeIpc('pocketSetRoomAlerts', account, userId, alerts),
  pocketAlertView: (userId: number | null, kind?: 'room' | 'small') => invokeIpc('pocketAlertView', userId, kind),
  pocketConfirmLive: (account: string, live: PocketLiveAlert) => invokeIpc('pocketConfirmLive', account, live),
  pocketUnreadState: () => invokeIpc('pocketUnreadState'),
  pocketInvalidateSmallChannel: (userId: number) => invokeIpc('pocketInvalidateSmallChannel', userId),
  pocketRefreshSmallChannel: (userId: number, force = false) => invokeIpc('pocketRefreshSmallChannel', userId, force),
  pocketCheckRoomAnswer: (channelId: string, questionId: string, answer: string) =>
    invokeIpc('pocketCheckRoomAnswer', channelId, questionId, answer),
  pocketMarkRead: (userId: number, target?: 'room' | 'small', entering?: boolean) => invokeIpc('pocketMarkRead', userId, target, entering),
  pocketMarkAllRead: () => invokeIpc('pocketMarkAllRead'),
  // pocketUnreadBatch / openRoomFromTray 由 IpcEventMap 自动派生，此处必须实现以满足 satisfies mainAPI
  pocketUnreadBatch: (callback: (_state: PocketUnreadBatch) => void) =>
    onIpc('pocketUnreadBatch', callback),
  pocketLiveHint: (callback: (account: string, userId: number, liveId: string) => void) => onIpc('pocketLiveHint', callback),
  openAlertLive: (callback: (live: PocketLiveAlert, name: string) => void) => onIpc('openAlertLive', callback),
  openRoomFromTray: (callback: (userId: number, smallChannelId?: string) => void) =>
    onIpc('openRoomFromTray', callback),

  // ===== B 站直播间信息 =====
  // 对端：main/bilibili/room-info.ts
  bilibiliRoomInfos: (force?: boolean) => invokeIpc('bilibiliRoomInfos', force),
  getBilibiliFollowedLiveRooms: (force?: boolean) => invokeIpc('getBilibiliFollowedLiveRooms', force),
} satisfies mainAPI

// 经 contextBridge 暴露给渲染进程（上下文隔离已启用）
contextBridge.exposeInMainWorld('mainAPI', api)

// 仅开发模式暴露调试桥：生产构建中整段被剔除，不进入生产页面 API
if (import.meta.env.DEV) {
  contextBridge.exposeInMainWorld('__desktop48Dev', {
    pocketAlertTest: (userId?: number, kind?: 'room' | 'small') =>
      ipcRenderer.invoke('dev:pocket-room-alert-test', userId, kind) as Promise<boolean>,
    pocketLiveAlertTest: (live: PocketLiveAlert) =>
      ipcRenderer.invoke('dev:pocket-live-alert-test', live) as Promise<boolean>,
    pocketTokenShortcut: process.platform === 'darwin' ? '⌘⇧T' : 'Ctrl+Shift+T',
    copyPocketToken: () => ipcRenderer.invoke('dev:pocket-token:copy') as Promise<{ ok: boolean, reason?: string }>,
    // 会话表在主进程：设置页（主窗口）经此读取独立播放窗建立的聊天室会话，并注入伪造报文
    pocketDanmakuSessions: () =>
      ipcRenderer.invoke('dev:pocket-danmaku:sessions') as Promise<PocketChatroomDevSession[]>,
    injectPocketDanmakuRaw: (raw: Record<string, unknown>, chatroomId?: string) =>
      ipcRenderer.invoke('dev:pocket-danmaku:inject', raw, chatroomId) as Promise<PocketDanmakuDevInjectResult>,
    pocketDanmakuCapture: () =>
      ipcRenderer.invoke('dev:pocket-danmaku:capture') as Promise<PocketDanmakuCaptureDevState>,
    setPocketDanmakuCapture: (enabled: boolean) =>
      ipcRenderer.invoke('dev:pocket-danmaku:capture-set', enabled) as Promise<PocketDanmakuCaptureDevState>,
    roomTrace: (enabled?: boolean) => ipcRenderer.invoke('dev:room-trace', enabled) as Promise<boolean>,
    // 小房间 QChat 只读历史预览：仅开发模式注册对应主进程通道
    roomQChatHistory: (query: RoomQChatHistoryQuery) =>
      ipcRenderer.invoke('dev:pocket-room-qchat-history', query) as Promise<RoomQChatHistoryPage>,
  })
}
