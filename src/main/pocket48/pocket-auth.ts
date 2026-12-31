/**
 * 口袋48主进程能力对外入口（barrel）。按职责拆成 5 个模块：`pocket-auth-core`（凭证 / 身份头 /
 * 请求 / 登录态，底座）、`pocket-auth-session`（登录退出 / 有效性校验 / 签到）、
 * `pocket-social-api`（关注 / 聊天室 id / 复盘）、`pocket-room-api`（频道解析 / 发言权限 /
 * 小房间暗号 / 消息流）、`pocket-im`（IM 凭据 / 发言者资料 / 删消息）。依赖单向：业务模块 → core，
 * 会话缓存清理经 core 的 `onSessionReset` 钩子。
 *
 * **消费方一律从这里 import**：测试的 `vi.mock('.../pocket-auth')` 依赖这个路径，改成直接引用新文件
 * 会让 mock 静默失效。新模块导出后在这里补一行 re-export。
 * 只导出业务侧用得到的能力：`credentials`、`postPocket`、`onSessionReset`、`throwAuthExpired` 属模块
 * 间协作细节，由各业务模块直接引 core，不经此外泄（避免从外部改到共享状态）。
 */

// ===== 底座：凭证状态 / 身份头 / 请求 / 登录态 =====
export {
  ensureAuthLoaded,
  expireStoredAuth,
  getAuthState,
  getPocketImKey,
  getSessionGeneration,
  getToken,
  listAccounts,
  logout,
  pocketAppHeaders,
  removeAccount,
  setAuthExpiredNotifier,
  switchAccount,
  switchToGuest,
} from './pocket-auth-core'
export type {
  PocketAuthState,
  PocketSmsResult,
  PocketUserInfo,
} from './pocket-auth-core'

// ===== 登录会话 =====
export {
  checkIn,
  getLinkedAccounts,
  loginByCode,
  loginByPassword,
  loginBySiguaCode,
  loginByToken,
  sendSms,
  switchLinkedAccount,
  verifyLogin,
} from './pocket-auth-session'
export type {
  PocketCheckInResult,
  PocketVerifyResult,
} from './pocket-auth-session'

// ===== 翻牌（问答） =====
export { getFanpaiCosts, getSpeakPermission, minCostFor, submitFanpaiQuestion } from './pocket-fanpai-api'

// ===== 送礼理性消费提醒 =====
export {
  getGiftConsumeReminder,
  rememberGiftConsumeReminder,
} from './pocket-gift-consume'

// ===== 网易云信 IM =====
export {
  deleteRoomMessage,
  getImCredentials,
  getRoomEffectiveDressUp,
  getRoomSenderProfile,
  IM_APP_KEY,
  resetRoomSenderProfile,
} from './pocket-im'
export type {
  PocketImCredentials,
  PocketRoomEffectiveDressUp,
  PocketRoomSenderProfile,
} from './pocket-im'

// ===== 直播 / 房间送礼（共用账号级待核对锁与钱包） =====
export {
  clearLiveGiftReview,
  getLiveGiftBalance,
  getLiveGiftQuantities,
  getLiveGiftReview,
  getLiveGifts,
  getRoomGiftQuantities,
  getRoomGifts,
  sendLiveGift,
  sendRoomGift,
} from './pocket-live-gift'

// ===== 消息盒子 =====
export { getConversationMessages, getConversations } from './pocket-message-api'

// ===== 房间 =====
export {
  cachedRoomChannelName,
  checkRoomAnswer,
  classifyChannelGate,
  detachPendingRoomPages,
  getRoomChannel,
  getRoomEssenceMessages,
  getRoomLastMessages,
  getRoomMessages,
  getRoomServerIcons,
  getServerChannels,
  getServerDetail,
  getStarServerMap,
  hasRecentRoomAccess,
  hasSessionRoomAccess,
  hasUnlockedRoomGate,
  inspectRoomChannel,
  invalidateRoomAccess,
  invalidateRoomInfoCache,
  readChannelNumber,
  setRoomChannelInspectListener,
} from './pocket-room-api'

export type {
  ChannelAccessGate,
  ChannelAccessGateKind,
  PocketRoomAnswerResult,
  PocketRoomChannel,
  PocketRoomChannelMeta,
  PocketRoomChannelState,
  PocketRoomLastMessage,
  PocketRoomMessage,
  PocketRoomMessages,
  PocketRoomPermission,
  PocketRoomQuestion,
  PocketRoomServerIcon,
  PocketServerChannel,
  PocketServerChannelCustom,
  PocketServerDetail,
  RoomMessageScope,
} from './pocket-room-api'

// ===== 关注 / 直播 =====
export {
  followMember,
  getFollowedIds,
  getLiveResult,
  getLiveRoom,
  unfollowMember,
} from './pocket-social-api'
