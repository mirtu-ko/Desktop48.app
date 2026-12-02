import type { AppConfig, ConfigKey, FloatTopmost } from '@common/app-config'
import type { FeedbackInput } from '@common/feedback'
import type { DanmakuBatch, FfmpegDownloadProgress, FloatPlayerKind, FloatPlayerPayload, IpcEventArgs, IpcEventChannel, IpcInvokeArgs, IpcInvokeChannel, IpcInvokeReturn, mainAPI, MemberDataContent, MemberFlagKind, MemberTeamPromotion, NetRequestOptions, PocketAuthState, PocketDanmakuBatch, PocketFanpaiCost, PocketFanpaiQuestionInput, PocketRoomBatch, PocketRoomReplyTarget, PocketUnreadBatch, RoomAlbumDownloadProgress, RoomAlbumDownloadSource, TaskSnapshot, UpdaterState } from './ipc-contract'
import { contextBridge, ipcRenderer } from 'electron'

/**
 * 类型化 invoke：通道、参数与返回值全部由 ipc-contract 的 IpcInvokeMap 约束。
 * 通道名拼错、参数数量/类型不符或返回类型漂移都会在 typecheck 阶段失败。
 */
function invokeIpc<Channel extends IpcInvokeChannel>(
  channel: Channel,
  ...args: IpcInvokeArgs<Channel>
): Promise<IpcInvokeReturn<Channel>> {
  return ipcRenderer.invoke(channel, ...args)
}

/** 类型化事件订阅；返回取消订阅函数，通道与回调参数由 IpcEventMap 约束。 */
function onIpc<Channel extends IpcEventChannel>(
  channel: Channel,
  callback: (...args: IpcEventArgs<Channel>) => void,
): () => void {
  const listener = (_event: Electron.IpcRendererEvent, ...args: IpcEventArgs<Channel>) => callback(...args)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}
/**
 * 渲染进程的自定义 API —— 这里是**进程边界**。
 *
 * 渲染层写 `window.mainAPI.foo(x)`，实际发生的是：
 *   参数结构化克隆 → IPC 通道 → 主进程 ipcMain.handle('foo') → 返回值克隆回来
 * 因此参数和返回值都必须可序列化（不能传函数、DOM 节点、类实例）。
 *
 * 分组顺序与 ipc-contract.d.ts 保持一致，便于按域对照阅读。
 * satisfies mainAPI：实现与契约在编译期强制一致，新增/改名通道漏改任何一侧都会 typecheck 报错。
 */
const api = {
  // ===== 网络请求 =====
  // 对端：main/ipc/register-system-ipc.ts，走 Electron net 模块 + 域名白名单
  netRequest: (options: NetRequestOptions) => invokeIpc('netRequest', options),
  imageDataUrl: (url: string) => invokeIpc('imageDataUrl', url),
  netDiagnose: () => invokeIpc('netDiagnose'),
  feedbackMeta: () => invokeIpc('feedbackMeta'),
  submitFeedback: (input: FeedbackInput) => invokeIpc('submitFeedback', input),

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

  // ===== 应用配置 =====
  // 对端：main/ipc/register-config-ipc.ts（配置独立存 userData/app-config.json）
  // getConfig 的线上返回值是 string（InvokeSpec 只能表达一种线格式），
  // 键值关联的收窄在契约层完成：此处断言为 AppConfig[K]，渲染层拿到的即是该键的精确类型。
  getConfig: <K extends ConfigKey>(key: K) => invokeIpc('getConfig', key) as Promise<AppConfig[K]>,
  setConfig: <K extends ConfigKey>(key: K, value: AppConfig[K]) => invokeIpc('setConfig', key, value),

  // ===== 文件系统与目录 =====
  // 对端：main/ipc/register-system-ipc.ts
  openPath: (filePath: string) => invokeIpc('openPath', filePath),
  selectDirectory: () => invokeIpc('selectDirectory'),
  pathJoin: (...paths: string[]) => invokeIpc('pathJoin', ...paths),
  copyImageToClipboard: (dataUrl: string) => invokeIpc('copyImageToClipboard', dataUrl),
  saveImageFile: (dataUrl: string, suggestedName: string) => invokeIpc('saveImageFile', dataUrl, suggestedName),
  roomAlbumDownload: (sources: RoomAlbumDownloadSource[], filterSmall: boolean) =>
    invokeIpc('roomAlbumDownload', sources, filterSmall),
  roomAlbumDownloadProgress: (callback: (_progress: RoomAlbumDownloadProgress) => void) =>
    onIpc('roomAlbumDownloadProgress', callback),

  // ===== 存储与缓存 =====
  // 对端：main/cache-storage.ts（渲染层只展示与触发）
  getStorageUsage: () => invokeIpc('getStorageUsage'),
  clearCache: () => invokeIpc('clearCache'),

  // ===== FFmpeg 环境 =====
  // 对端：main/ipc/register-system-ipc.ts（判定口径在 main/ffmpeg/ffmpeg-process.ts 的 inspectFfmpegDir）
  getFfmpegStatus: (dir?: string) => invokeIpc('getFfmpegStatus', dir),
  // 对端：main/ffmpeg/ffmpeg-download.ts，下载进度经 ffmpegDownloadProgress 回推
  downloadFfmpeg: () => invokeIpc('downloadFfmpeg'),
  onFfmpegDownloadProgress: (callback: (_progress: FfmpegDownloadProgress) => void) =>
    onIpc('ffmpegDownloadProgress', callback),

  // ===== 直播播放 =====
  // 对端：main/ipc/register-stream-ipc.ts；业务实现在 main/stream.ts
  createLiveStream: (rtmpUrl: string, liveId: string) => invokeIpc('createLiveStream', rtmpUrl, liveId),
  stopLiveStream: (liveId: string) => invokeIpc('stopLiveStream', liveId),

  // ===== B 站直播弹幕 =====
  // 对端：main/ipc/register-danmaku-ipc.ts；连接与订阅状态在 main/bilibili/danmaku-session.ts
  danmakuStart: (roomId: number) => invokeIpc('danmakuStart', roomId),
  danmakuStop: (roomId: number) => invokeIpc('danmakuStop', roomId),
  // danmakuBatch 由 IpcEventMap 自动派生，此处必须实现以满足 satisfies mainAPI
  danmakuBatch: (callback: (_batch: DanmakuBatch) => void) =>
    onIpc('danmakuBatch', callback),

  // ===== 下载任务 =====
  // 对端：main/ipc/register-task-ipc.ts，通用任务机制在 main/ffmpeg/register-ffmpeg-task.ts
  downloadTaskStart: (url: string, filename: string, liveId: string) => invokeIpc('downloadTaskStart', url, filename, liveId),
  // 任务已在主进程登记（广播给全部窗口）：其它窗口据此把它补进自己的任务列表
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
  pocketLoginByToken: (token: string, mobile?: string) =>
    invokeIpc('pocketLoginByToken', token, mobile),
  pocketGetAuthState: () => invokeIpc('pocketGetAuthState'),
  pocketGetLinkedAccounts: () => invokeIpc('pocketGetLinkedAccounts'),
  pocketSwitchLinkedAccount: (userId: string) => invokeIpc('pocketSwitchLinkedAccount', userId),
  pocketLogout: () => invokeIpc('pocketLogout'),
  pocketGetChatroomId: (liveId: string) => invokeIpc('pocketGetChatroomId', liveId),
  pocketGetLiveResult: (liveId: string) => invokeIpc('pocketGetLiveResult', liveId),
  pocketVerifyLogin: () => invokeIpc('pocketVerifyLogin'),
  pocketCheckIn: () => invokeIpc('pocketCheckIn'),
  pocketGetFollowedIds: (account: string) => invokeIpc('pocketGetFollowedIds', account),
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
  pocketGetRoomPermissions: (channelId: string) => invokeIpc('pocketGetRoomPermissions', channelId),
  pocketGetRoomMessages: (channelId: string, serverId: string, nextTime?: number, scope?: 'member' | 'all') =>
    invokeIpc('pocketGetRoomMessages', channelId, serverId, nextTime, scope),
  pocketGetRoomEssenceMessages: (channelId: string, serverId: string, nextTime?: number) =>
    invokeIpc('pocketGetRoomEssenceMessages', channelId, serverId, nextTime),
  pocketGetRoomLastMessages: (serverIds: string[]) => invokeIpc('pocketGetRoomLastMessages', serverIds),
  pocketGetServerChannels: (serverId: string) => invokeIpc('pocketGetServerChannels', serverId),
  pocketDanmakuStart: (chatroomId: string, liveId: string) => invokeIpc('pocketDanmakuStart', chatroomId, liveId),
  pocketDanmakuStop: (chatroomId: string) => invokeIpc('pocketDanmakuStop', chatroomId),
  pocketDanmakuSend: (chatroomId: string, liveId: string, text: string) =>
    invokeIpc('pocketDanmakuSend', chatroomId, liveId, text),
  // pocketDanmakuBatch 由 IpcEventMap 自动派生，此处必须实现以满足 satisfies mainAPI
  pocketDanmakuBatch: (callback: (_batch: PocketDanmakuBatch) => void) =>
    onIpc('pocketDanmakuBatch', callback),
  // pocketAuthExpired 由 IpcEventMap 派生：主进程清失效凭证时广播
  pocketAuthExpired: (callback: () => void) =>
    onIpc('pocketAuthExpired', callback),
  pocketAuthChanged: (callback: (_state: PocketAuthState) => void) =>
    onIpc('pocketAuthChanged', callback),

  // 房间消息发送（QChat 圈组长连接）：对端 main/pocket48/pocket-room-qchat.ts
  pocketRoomQChatEnter: (serverId: string, channelId: string) => invokeIpc('pocketRoomQChatEnter', serverId, channelId),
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
  pocketUnreadState: () => invokeIpc('pocketUnreadState'),
  pocketInvalidateSmallChannel: (userId: number) => invokeIpc('pocketInvalidateSmallChannel', userId),
  pocketRefreshSmallChannel: (userId: number, force = false) => invokeIpc('pocketRefreshSmallChannel', userId, force),
  pocketGetRoomQuestion: (channelId: string) => invokeIpc('pocketGetRoomQuestion', channelId),
  pocketGetRoomGate: (channelId: string) => invokeIpc('pocketGetRoomGate', channelId),
  pocketCheckRoomAnswer: (channelId: string, questionId: string, answer: string) =>
    invokeIpc('pocketCheckRoomAnswer', channelId, questionId, answer),
  pocketMarkRead: (userId: number, target?: 'room' | 'small') => invokeIpc('pocketMarkRead', userId, target),
  // pocketUnreadBatch / openRoomFromTray 由 IpcEventMap 自动派生，此处必须实现以满足 satisfies mainAPI
  pocketUnreadBatch: (callback: (_state: PocketUnreadBatch) => void) =>
    onIpc('pocketUnreadBatch', callback),
  openRoomFromTray: (callback: (userId: number) => void) =>
    onIpc('openRoomFromTray', callback),

  // ===== B 站直播间信息 =====
  // 对端：main/bilibili/room-info.ts
  bilibiliRoomInfos: () => invokeIpc('bilibiliRoomInfos'),
} satisfies mainAPI

// 经 contextBridge 暴露给渲染进程（上下文隔离已启用）
contextBridge.exposeInMainWorld('mainAPI', api)
