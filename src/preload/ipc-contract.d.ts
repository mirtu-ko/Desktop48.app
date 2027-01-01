/**
 * preload IPC 契约的单一来源：IpcInvokeMap 约束 invokeIpc() 与主进程 handleTraced()，IpcEventMap 约束渲染层订阅，
 * 漏改任一侧都会 typecheck 报错；返回值以主进程真实 handler 为准（成员树 main/domain/member-tree.ts）。
 */
import type { FavoriteTrack } from '@common/album-favorites'
import type { AppConfig, ConfigKey, DanmakuDisplayKey, DanmakuDisplayToggle, FloatTopmost, RoomMessageDisplayKey, RoomMessageDisplayToggle, ThemeMode } from '@common/app-config'
import type { BilibiliLiveErrorInfo } from '@common/bilibili-rooms'
import type { FeedbackInput, FeedbackMetaResponse } from '@common/feedback'
import type { LiveDanmaku } from '@common/live-danmaku'
import type { GiftPendingReview, LiveGiftCatalog, LiveGiftOrder, LiveGiftQuantities, LiveGiftResult, RoomGiftCatalog, RoomGiftOrder, RoomGiftQuantities, RoomGiftResult } from '@common/live-gift'
import type { MemberFlag, MemberFlagKind } from '@common/member-flags'
import type { MemberTeamPromotion } from '@common/member-team-promotion'
import type { PocketAccountEntry, PocketAccountList } from '@common/pocket-accounts'
import type { RemoteConfigSnapshot } from '@common/remote-config'
import type { AllMemberItem, MemberDataContent, OfficialInfoItem, StarAdjunctItem, StarInfoItem } from '../main/data'
import type { FfmpegProblem, FfmpegSource, FfmpegStatus } from '../main/ffmpeg/ffmpeg-process'
import type { TaskSnapshot } from '../main/ffmpeg/task-registry'
import type { NetDiagnoseItem } from '../main/net/net-diagnose'

// 网络请求参数（对端：main/ipc/register-system-ipc.ts；body 为序列化后的字符串）
export interface NetRequestOptions {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
}

/**
 * 网络请求回包：状态码与响应头原样回渲染层。非 2xx 不能抛 Error——跨 IPC 的 reject
 * 只保留 message，状态码会丢，渲染层就分不清「429 该停」与「502 该重试」。
 */
export interface NetResponse {
  status: number
  body: string
  headers: Record<string, string>
}

export interface PocketConversation {
  id: string
  targetUserId: string
  name: string
  avatar: string
  preview: string
  timestamp: number
  unreadCount: number
}

export interface PocketDirectMessage {
  id: string
  senderId: string
  senderName: string
  senderIsClub: boolean
  text: string
  image: string
  audio?: { url: string, duration: number }
  video?: { url: string, poster?: string }
  timestamp: number
}

export interface PocketMessagePage<T> {
  items: T[]
  lastTime: number
}

/** 翻牌价格表条目：一个回答形式一档，按公开范围取价 */
export interface PocketFanpaiCost {
  /** 1 文字 / 2 语音 / 3 视频 */
  answerType: number
  baseCost: number
  /** 公开 */
  normalCost: number
  /** 私密 */
  privateCost: number
  /** 匿名 */
  anonymityCost: number
  status: number
}

export interface PocketFanpaiQuestionInput {
  memberId: string
  content: string
  /** 1 文字 / 2 语音 / 3 视频 */
  answerType: number
  /** 1 公开 / 2 私密 / 3 匿名 */
  type: number
  /** 本次出价（鸡腿） */
  cost: number
}

export interface PocketFanpaiQuestionResult {
  /** 提问后的鸡腿余额（服务端回包 totalMoney；缺失为 0） */
  totalMoney: number
  cost: number
}

/**
 * 发言风控结论（Android 共用的发言闸门）：`commentStatus` 决定能否发言，`verification`
 * 只在 44 分支区分「已禁言 / 未实名」；翻牌入口另在 `fanpaiPermission` 先要求实名。
 */
export interface PocketSpeakPermission {
  allowed: boolean
  /** realname 未实名 / muted 已禁言 / teen 青少年模式 / profile 需先绑手机 / unknown 无法判定 */
  reason: '' | 'realname' | 'muted' | 'teen' | 'profile' | 'unknown'
  /** 可直接展示的中文提示；allowed 时为空串 */
  message: string
  /** 服务端原始 commentStatus（缺失为 -1，便于排查） */
  commentStatus: number
}

export type { NetDiagnoseItem }

// ===== 成员与屏蔽名单 =====

export type { AllMemberItem, MemberDataContent, OfficialInfoItem, StarAdjunctItem }

export type { MemberFlag, MemberFlagKind }
// 预备生的本地升格：ownerId 只留在主进程，跨进程只传升格内容
export type { MemberTeamPromotion }
export type MemberInfo = StarInfoItem & { teamColor: string }

/** getMemberTree 载荷（团体 → 队伍 → 成员叶子）；叶子是 starInfo 全量 spread，渲染端按需声明，故保留索引签名 */
export interface MemberTreeLeafNode {
  label: string
  value: string
  [key: string]: any
}

export interface MemberTreeTeamPayload {
  teamName: string
  label: string
  value: string
  /** 队伍徽章（可能是相对路径，展示前需归一化） */
  teamBadge: string
  /** 队伍色（teamInfo 派生）；旧快照缺字段时为空串 */
  teamColor?: string
  children: MemberTreeLeafNode[]
}

/** 团体节点（树的根层） */
export interface MemberTreeGroupPayload {
  groupName: string
  groupId: number | string | undefined
  label: string
  value: string
  children: MemberTreeTeamPayload[]
}

/** getAllMembers 返回：h5.48.cn 落库的 allmembers 名单 + 兼职成员档案 + 官方账号（见 main/data.ts） */
export interface AllMembersPayload {
  allmembers: AllMemberItem[]
  /** starAdjunctInfo 兼职成员档案（status===1 为有效兼任，渲染端据此归入兼任队伍） */
  adjuncts?: StarAdjunctItem[]
  /** officialInfo 官方账号（袋王 / 各团官方号）：字段同成员但不在 starInfo；房间左列按 userId 反查官方频道 */
  officials?: OfficialInfoItem[]
}

// ===== FFmpeg 下载 =====

/** ffmpegDownloadProgress 事件载荷（对端：main/ffmpeg/ffmpeg-download.ts）；定义在契约文件而非主进程模块，避免 process 声明冲突 */
export interface FfmpegDownloadProgress {
  /** 已接收（gzip 压缩）字节数 */
  received: number
  /** 总字节数；服务器未返回 Content-Length 时为 0（渲染端退化为按 MB 展示） */
  total: number
}

// ===== 房间相册批量下载 =====

/** 一张待下载图片；尺寸来自消息体，0 / 缺省表示未知（主进程下载后识别） */
export interface RoomAlbumDownloadSource {
  url: string
  width?: number
  height?: number
  /** 消息时间（ms），用于生成可读文件名 */
  msgTime?: number
  /** 发送者昵称，用于生成可读文件名 */
  nickname?: string
}

/** 逐张处理进度（对端：main/pocket48/room-album-download.ts） */
export interface RoomAlbumDownloadProgress {
  processed: number
  total: number
  downloaded: number
  skipped: number
  failed: number
}

/** 批量下载结果；canceled=true 表示用户在目录选择器里取消了保存 */
export interface RoomAlbumDownloadResult {
  canceled: boolean
  directory: string
  downloaded: number
  skipped: number
  failed: number
}

// ===== 存储与缓存 =====

/** userData 占用明细（字节）；仅 cacheBytes 可清，口径在 main/cache-storage.ts */
export interface StorageUsage {
  /** Chromium 浏览器缓存，可一键清理 */
  cacheBytes: number
  /** 成员库及其隔离文件，属用户数据，不清理 */
  databaseBytes: number
  /** FFmpeg 二进制，属一次性依赖，不清理 */
  ffmpegBytes: number
  /** 磁盘缓存硬上限，用于展示天花板 */
  cacheLimitBytes: number
}

/** 清理结果；freedBytes 是磁盘实测差值，可能小于逻辑释放量（清理异步落盘） */
export interface ClearCacheResult {
  freedBytes: number
  usage: StorageUsage
}

// ===== 播放 =====

/** createLiveStream 返回：本地 HTTP-FLV 播放地址（对端：main/stream.ts） */
export interface LiveStreamSession {
  url: string
  liveId: string
  /** B 站会话实际画质 qn（服务端 current_qn，可能低于请求值；48 源不返回） */
  qn?: number
  /** B 站当前可选画质档位（按 qn 降序；48 源不返回） */
  qualities?: import('../common/bilibili-rooms').BilibiliLiveQuality[]
}

/** B 站 Cookie 保存状态（只回传脱敏信息，Cookie 内容永不回渲染层） */
export interface BilibiliCookieValidation {
  state: 'valid' | 'invalid' | 'missing' | 'error'
  userId?: number
  userName?: string
  message: string
}

export interface BilibiliCookieStatus {
  configured: boolean
  encrypted: boolean
  updatedAt: number | null
}

/** 一批弹幕（对端：main/bilibili/danmaku-session.ts，攒批后按订阅者下发） */
export interface DanmakuBatch {
  /** 渲染层传入的房间号，多房间订阅时据此过滤 */
  roomId: number
  items: LiveDanmaku[]
}

// ===== 独立播放窗口 =====

/** 独立播放窗类型：live=直播，playback=回放，video=官方视频 MP4（对端：main/window/float-window.ts） */
export type FloatPlayerKind = 'live' | 'playback' | 'video'

/**
 * 独立播放窗载荷：渲染端组装（stores/float-players.ts），主进程窗口管理器持有，
 * 播放窗经 floatPlayerGetPayload 回取。必须可结构化克隆。
 */
export interface FloatPlayerPayload {
  liveId: string
  /** 主播名称：有值时标题栏展示为 nickname + title */
  nickname?: string
  title: string
  startTime: number
  /** 1=视频直播 2=电台 */
  liveType?: number
  /** 0=直播 1=录屏 */
  liveMode?: number
  /** 数据源：user=用户直播(getLiveOne)，open=开放公演(getOpenLiveOne)，bilibili=B 站关注直播间 */
  source?: import('../common/float-window').LiveSource
  /** open 模式下的顶部头像（公演封面，完整 URL） */
  avatar?: string
  /** 首帧加载态封面兜底（相对路径或完整 URL）：在详情接口返回前即可展示背景图 */
  cover?: string
  /** kind=video 时的可播放 MP4 地址（渲染端已把详情接口的相对 filePath 补成完整 URL） */
  videoUrl?: string
  /**
   * 该公演在 B 站直播间的匹配线索。只带线索不带房间号：房间该不该接，由播放窗按
   * 实时标题 + 开播态裁决（见 utils/bilibili-room.ts），个人直播缺省
   */
  bilibiliHint?: import('../common/bilibili-rooms').BilibiliRoomHint
  /** source=bilibili 时对应的 B 站房间号（弹幕与播放共用，跳过标题匹配） */
  bilibiliRoomId?: number
}

/** 打开独立播放窗的结果：已有同 kind:liveId 窗口时 ok=true 且 focused=true；达上限 ok=false，渲染层据此提示 */
export interface FloatWindowOpenResult {
  ok: boolean
  /** 命中去重表，本次只是聚焦已有窗口 */
  focused?: boolean
  /** 失败原因：仅 'limit'（同时打开的窗口数已达上限） */
  reason?: 'limit'
  /** 上限值，供提示文案使用 */
  limit?: number
}

// ===== 应用更新 =====

/** 更新流程所处的阶段；`available` 专指「只能手动获取」（macOS / 免安装版）。 */
export type UpdaterPhase
  = | 'idle'
    | 'checking'
    | 'up-to-date'
    | 'available'
    | 'downloading'
    | 'ready'
    | 'installing'
    | 'error'
    | 'unsupported'

/** 下载进度：百分比 + 速率 + 已传/总量。 */
export interface UpdaterProgress {
  percent: number
  bytesPerSecond: number
  transferred: number
  total: number
}

export interface UpdateCandidate {
  version: string
  /** 更新说明原文（可能含 markdown，渲染端自行裁剪） */
  releaseNotes: string
  /** in-app：应用内下载并安装；manual：只能引导到下载页 */
  delivery: 'in-app' | 'manual'
  /** 手动下载地址：manual 态的落地页，也是 in-app 下载失败时的逃生门 */
  url?: string
  source: 'mirror' | 'github'
}

/** 自动更新状态（对端：main/updater/）：不是可辨识联合，按 phase 拆会让渲染端到处写类型守卫；故与 FfmpegDownloadProgress 同理置于契约文件（同名类型见 main/updater/types.ts） */
export interface UpdaterState {
  phase: UpdaterPhase
  currentVersion: string
  /** 最近一次检查完成的时刻；null 表示本次会话还没查过 */
  checkedAt: number | null
  candidate: UpdateCandidate | null
  download: UpdaterProgress | null
  /** 已中文化的错误文案；只在 phase === 'error' 时非空 */
  error: string | null
  /** 不支持自动更新的原因（dev / 免安装版） */
  unsupported: { reason: string, url?: string } | null
  /** 主进程按「用户点过稍后」算好的提示；渲染端纯展示 */
  notice: { version: string, kind: 'ready' | 'available' } | null
}

// ===== 口袋48账号 =====

/** 口袋48登录态（不含 token 本体；token 只留在主进程） */
export interface PocketAuthState {
  /** 当前激活账号条目的稳定 id；未登录为空串 */
  accountId: string
  loggedIn: boolean
  nickname: string
  avatar: string
  /** 口袋 userId（登录时落盘）；房间页据此判定「自己发的消息」（只有自己的可删） */
  userId: string
  /** 脱敏手机号（139****1234）；空串表示未记住 */
  mobileMasked: string
  /** true = 平台无安全加密能力，token 以明文落盘（仅提示用） */
  plainFallback: boolean
  /** 凭证保存时间（ms 时间戳）；0 = 无记录，供设置页展示「已保存 N 天」 */
  savedAt: number
}

/** 发送验证码结果：needCaptcha=true 时携带反爬问答题 */
export interface PocketSmsResult {
  needCaptcha: boolean
  question: string
  options: string[]
  message: string
}

/** 登录有效性验证结果（只汇总展示用资料；IM 凭据由弹幕/房间各自按需获取） */
export interface PocketVerifyResult {
  valid: boolean
  nickname: string
  userId: string
  level: string
  /** 鸡腿余额；moneyOk=false 时三个余额无意义（接口失败不影响登录态判定） */
  moneyOk: boolean
  moneyPay: number
  moneyFree: number
  moneyTotal: number
  /** 鸡翅数量（成长值）；user/info/reload 的 support 字段 */
  support: string
  /** 社交资料：服务端不返回的字段为空串，UI 据此隐藏对应条目 */
  fans: string
  likes: string
  signature: string
  /** 是否已实名（user/info/reload 的 verification）；发言闸门依赖它 */
  verified: boolean
  /** 当前账号能否发言：commentStatus + verification 换算（reason/message 可直接展示） */
  speak: PocketSpeakPermission
  message: string
}

/** 领取每日签到奖励（POST /user/api/v1/checkin） */
export interface PocketCheckInResult {
  addExp: number
  addMoney: number
  addSupport: number
  days: number
}

/** 成员的房间频道（team server + channel）：口袋 App「房间」留言流的订阅目标 */
export interface PocketRoomChannel {
  serverId: string
  channelId: string
  /** room/info 的频道名（server/detail 未取到时的兜底） */
  channelName?: string
  /** room/info 的频道形态：0 主房间 / 1 小房间（仅小房间查询返回时可能带） */
  channelPocketType?: number
  /** room/info 的访问策略：0 默认开放 / 1 口令 / 2 最近赠送过礼物 */
  pocketAccessMode?: number
  /** room/info 的频道背景 / 当前用户聊天背景 / 气泡皮肤 */
  bgImg?: string
  userChatConfigBgImg?: string
  bubbleId?: string
  /** 小房间是否已关闭（hasMsgBoard=0）；来自发现缓存或 room/info 实时结果 */
  closed?: boolean
}

/** 房间发言权限（room/info 的 userFunction，服务端算好）；sendText=false = 禁发言（房间级或个人禁言） */
export interface PocketRoomPermission {
  sendText: boolean
  /** 能否在当前房间送礼（room/info 的 userFunction.sendGift）：只认明确的 true；缺省按不可送 */
  sendGift?: boolean
  /** 房间级发言冷却（秒）：禁言房间实测 30，常规房间 10 */
  cdTime: number
  /** 房间身份："0" = 普通成员 */
  roomRole: string
  /** 字段含义未确认：实测已关注成员的回包也可能为 false，勿用于关注/权限判断 */
  followFlag: boolean
  /**
   * 该频道是否有房间留言板；null = 回包没给。hasMsgBoard=0 = 已关闭/无留言板
   */
  hasMsgBoard: boolean | null
  /** 频道 ID / 名称 / 所属 server / 房主（room/info channelInfo，所有频道通用） */
  channelId?: string
  channelName?: string
  serverId?: string
  ownerId?: number
  ownerName?: string
  /** 频道背景 / 当前用户聊天背景 / 气泡皮肤（room/info 元数据，所有频道通用） */
  bgImg?: string
  userChatConfigBgImg?: string
  roomBgImg?: string
  bubbleId?: string
  /** 频道形态：0 主房间 / 1 小房间/额外频道 */
  channelPocketType?: number
  /** 访问策略：0 默认开放 / 1 口令 / 2 最近赠送过礼物 */
  pocketAccessMode?: number
  /** 频道功能类型：CHAT_CHANNEL / USER_LIVE / ... */
  functionType?: string
  /** server 类型：1 成员 server / 2 官方 server */
  serverType?: number
}

/** 频道自定义信息（seine 频道详情的 channelCustom） */
export interface PocketServerChannelCustom {
  channelPocketType?: string
  channelFunctionType?: string
  channelIcon?: string
  channelStatus?: string
  jumpPath?: string
  minaId?: string
  openType?: string
}

/** team server 资料 + 频道列表（seine server/detail 的 chatServerInfo 与 channelInfoList） */
export interface PocketServerDetail {
  serverId: string
  serverName?: string
  serverIcon?: string
  serverDefaultIcon?: string
  serverBgWallImg?: string
  serverOwner?: string
  serverOwnerName?: string
  /** 成员数（chatServerInfo.fansNum） */
  fansNum?: string
  /** 守护数（chatServerInfo.guardNum） */
  guardNum?: string
  guardIcon?: string
  guardName?: string
  /** 当前登录用户对该 server 的关注天数（visitorInfo.visitorFollowDays） */
  visitorFollowDays?: string
  /** 当前登录用户的连续守护天数（visitorInfo.visitorCardMonthDays） */
  visitorCardMonthDays?: string
  channels: PocketServerChannel[]
}

/** team server 下的频道：channelId + 服务端频道名 + 可用于过滤的元数据 */
export interface PocketServerChannel {
  channelId: string
  channelName: string
  /** 0 = 系统频道，1 = 自定义频道；缺失 = 回包没给 */
  type?: number
  /** 频道图标（seine GroupChannel.icon） */
  icon?: string
  /** 频道自定义元数据（类型 / 功能 / 图标） */
  channelCustom?: PocketServerChannelCustom
  /** 频道房主 userId（部分回包提供；缺失 = 无法据此归属） */
  ownerId?: number
}

/** 房间服务器图标（server/list 的 serverIcon；Android 左列房间头像即此图） */
export interface PocketRoomServerIcon {
  serverId: string
  avatar: string
}

/** 小房间（暗号频道）的暗号问题（room/info 拦截信封解析结果） */
export interface PocketRoomQuestion {
  questionId: string
  question: string
}

/** 小房间门禁种类（classifyChannelGate）：question 可作答，其余（含 unknown）不可作答 */
export type PocketRoomGateKind = 'question' | 'chicken-leg' | 'contribution' | 'unknown'

/** 小房间门禁（room/info 失败回包的定性结果）；null = 无门禁 */
export interface PocketRoomGate {
  kind: PocketRoomGateKind
  /** 服务端业务码（status）；回包没给时省略 */
  status?: number
  /** 服务端原文（question 类型为空串：它的 message 是 JSON 信封，题面另有 question 字段） */
  message: string
}

/** room/info channelInfo + userChatConfig 的通用频道元数据 */
export interface PocketRoomChannelMeta {
  channelId: string
  channelName?: string
  serverId?: string
  ownerId?: number
  ownerName?: string
  bgImg?: string
  channelPocketType?: number
  pocketAccessMode?: number
  hasMsgBoard: boolean | null
  functionType?: string
  serverType?: number
  userChatConfigBgImg?: string
  roomBgImg?: string
  bubbleId?: string
}

/** room/info 统一状态契约（权限 / 门禁 / 暗号题面 / 关闭态单出口） */
export type PocketRoomChannelState
  = | { status: 'ok', meta: PocketRoomChannelMeta, permission: PocketRoomPermission, closed: boolean }
    | { status: 'gated', gate: PocketRoomGate, question: PocketRoomQuestion | null }
    | { status: 'missing', message: string }

/** 暗号提交结果（主进程对端：pocket-auth.checkRoomAnswer） */
export interface PocketRoomAnswerResult {
  ok: boolean
  /** ok 时：通过来源（只可能是服务端校验） */
  via?: 'server'
  /** !ok 时：wrong = 服务端判错（含未取到题面），unverified = 接口不可达；均不放行，原因见 message */
  reason?: 'wrong' | 'unverified'
  message?: string
}

/** 单条房间消息（CustomMessageV2）：正文 bodys 多为 JSON 字符串，发送者资料在 extInfo.user */
export interface PocketRoomMessage {
  msgIdServer: string
  msgIdClient: string
  msgType: string
  msgTime: number
  bodys: string
  extInfo: string
}

export interface PocketRoomMessages {
  messages: PocketRoomMessage[]
  /** 更早历史的游标（接口返回；0 = 没有更多） */
  nextTime: number
}

/** 频道最后一条消息（左侧房间列表预览；msgContent 与房间消息 bodys 同构） */
export interface PocketRoomLastMessage {
  channelId: string
  starName: string
  msgContent: string
  msgTime: number
  /** 服务端真实未读数；null = pa 降级回包没给该字段 */
  unreadCount: number | null
}

// ===== 房间消息发送（QChat 圈组长连接） =====

// 对端：main/pocket48/pocket-room-qchat.ts + nim-qchat.ts；房间留言走云信圈组，与直播间弹幕是两套体系。

/** QChat 传输层房间消息（nim-qchat.ts 解码；业务归一在渲染层 utils/pocket-room-message.ts） */
export interface PocketRoomQChatMessage {
  serverId: string
  channelId: string
  fromAccount: string
  fromClientType: number
  fromNick: string
  time: number
  /** 0 = 文本，100 = 自定义（回复等，正文在 attachment） */
  type: number
  body: string
  attachment: string
  ext: string
  msgIdClient: string
  msgIdServer: string
}

export type PocketRoomQChatStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected'

/** 房间 QChat 事件批次（对端：pocket-room-qchat.ts，发给订阅了该账号房间会话的窗口） */
export type PocketRoomBatch
  = | { kind: 'status', status: PocketRoomQChatStatus, message?: string }
    | { kind: 'sync-needed', serverId: string, channelId: string }
    | { kind: 'message', message: PocketRoomQChatMessage }

/** 回复态入参：被回复消息的摘要（msgIdClient 必填，服务端据此关联原消息） */
export interface PocketRoomReplyTarget {
  msgIdClient: string
  senderName: string
  text: string
  giftInfo?: Record<string, unknown>
}

/** 进房连接结果：!ok 时 message 说明原因（未登录 / 凭据失效 / 连接失败） */
export interface PocketRoomQChatEnterResult {
  ok: boolean
  message?: string
}

/** 发送结果：ACK 的 msgIdServer / time（秒/毫秒未归一）与回显；渲染层与推送、HTTP 回包按 msgIdClient 三源去重 */
export interface PocketRoomSendResult {
  msgIdClient: string
  msgIdServer: string
  time: number
  message: PocketRoomQChatMessage
}

/** 口袋48聊天室原始消息（主进程协议客户端解码出的传输层形状；业务归一在渲染层 utils/pocket-chat-message.ts） */
export interface PocketRawChatMessage {
  uuid: string
  /** 传输层类型：text=文本，custom=自定义消息 */
  type: 'text' | 'custom'
  msgType: number
  /** 附件；文本消息即正文 */
  attach: string
  /** 业务扩展 JSON 字符串（messageType / user / giftInfo 等） */
  custom: string
  /** 缺失和空串含义不同：公告仅在明确空正文时撤销 */
  text?: string
  fromNick: string
  fromAvatar: string
  from: string
  time: number
}

export type PocketDanmakuStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected'

/**
 * 弹幕发送回执（主进程解析 13/6 响应的属性表）。
 * uuid 是服务端沿用的消息 ID；time 为服务端时刻，缺失时回落本地时刻。
 */
export interface PocketDanmakuSendResult {
  uuid: string
  time: number
}

/** 口袋聊天室事件批次（对端：main/pocket48/pocket-danmaku.ts，仅发给订阅了该聊天室的窗口） */
export interface PocketDanmakuBatch {
  /** 渲染层传入的聊天室 ID，多会话订阅时据此过滤 */
  chatroomId: string
  kind: 'status' | 'messages'
  status?: PocketDanmakuStatus
  message?: string
  items?: PocketRawChatMessage[]
}

/**
 * 直播弹幕聊天气泡皮肤（主进程解出 Android .9.png 或 iOS 皮肤包后的可渲染形状）。
 * `slice` 为底板图物理像素九宫格切片（Android 取 npTc 拉伸区间、iOS 取中心点切片）；
 * `insets` 为内容文字内边距（CSS px）；textColor/nickColor 覆写文字色。
 */
export interface PocketBubbleSkin {
  /** 气泡底板图 data URL（MIME 按内容嗅探：image/png 或 image/webp） */
  image: string
  /** 图片倍率（Android .9.png 按 xxhdpi=3；iOS 按 @2x=2 / @3x=3 / 缺省=1） */
  scale: number
  /** 正文文字色（原始色值，渲染层 normalizeDanmakuColor 校验） */
  textColor: string
  /** 昵称文字色 */
  nickColor: string
  /** 内容文字内边距（CSS px，top/left/bottom/right） */
  insets: { top: number, left: number, bottom: number, right: number }
  /** 九宫格切片（底板图物理像素，top/right/bottom/left；与内容内边距分离，保证边角图案不被拉伸） */
  slice?: { top: number, right: number, bottom: number, left: number }
  /** 底板图原始像素尺寸（用于九宫格切片安全上限校验，防止切片重叠导致中心区塌陷） */
  imageSize?: { width: number, height: number }
  /** 官方气泡最小尺寸（CSS px；缺省 0） */
  minSize: { width: number, height: number }
  /** 是否为官方默认灰底皮肤（渲染层跳过皮肤并回落本地默认气泡背景与用户名色） */
  isDefault?: boolean
}

/** 房间气泡一侧（左/右）的皮肤资源：底板九宫格、文字色、角标与 GIF 四角 */
export interface PocketRoomBubbleSide {
  /** 底板图 data URL（PNG/WebP/GIF） */
  image: string
  /** 图片倍率（Android 房间资源按 xxhdpi=3） */
  scale: number
  /** 正文文字色 */
  textColor: string
  /** 昵称文字色 */
  nickColor: string
  /** 内容文字内边距（CSS px，top/left/bottom/right） */
  insets: { top: number, left: number, bottom: number, right: number }
  /** 九宫格切片（底板图物理像素） */
  slice?: { top: number, right: number, bottom: number, left: number }
  /** 底板图原始像素尺寸 */
  imageSize?: { width: number, height: number }
  /** 官方气泡最小尺寸（CSS px；缺省 0） */
  minSize: { width: number, height: number }
  /** 角标图片（type 1 右上 / 2 左上 / 3 左下 / 4 右下） */
  corners?: PocketRoomBubbleCorner[]
  /** GIF 气泡四角图片 data URL */
  gifCorners?: { topLeft?: string, topRight?: string, bottomLeft?: string, bottomRight?: string }
  /** GIF 四角边距与可选物理像素尺寸（APK 6 元素数组 [left, top, right, bottom, width, height]，兼容 4 元素） */
  gifMargins?: {
    topLeft?: PocketRoomGifMargin
    topRight?: PocketRoomGifMargin
    bottomLeft?: PocketRoomGifMargin
    bottomRight?: PocketRoomGifMargin
  }
}

export type PocketRoomGifMargin = [number, number, number, number] | [number, number, number, number, number, number]

export interface PocketRoomBubbleCorner {
  type: number
  image: string
  width: number
  height: number
  marginTop: number
  marginBottom: number
  marginStart: number
  marginEnd: number
}

/** 房间 QChat 气泡皮肤（按消息 bubbleId 解析后的左右两侧资源） */
export interface PocketRoomBubbleSkin {
  bubbleId: string
  left?: PocketRoomBubbleSide
  right?: PocketRoomBubbleSide
  /** 官方默认气泡包：渲染层跳过皮肤并回落本地默认气泡 */
  isDefault?: boolean
}

/** 全屏礼物特效请求（PRESENT_FULLSCREEN_TWO → giftpag.pag） */
export interface PocketGiftEffectRequest {
  /** 特效包 zip 完整 URL（渲染层 Tools.sourceUrl 归一后传入；主进程再校验白名单） */
  zipPath: string
  /** 包 MD5（zipMd5；提供则校验，不匹配返回 null） */
  zipMd5?: string
  /** 播放时长秒（playTime，归一 1~30，缺省 5） */
  playTime?: number
  /** 礼物名（仅日志/调试标识） */
  giftName?: string
}

/** 解包后的全屏礼物 PAG 动画（渲染层用 libpag Web SDK 播放） */
export interface PocketGiftEffectAsset {
  /** giftpag.pag 二进制（Uint8Array，经 IPC 结构化克隆传输） */
  pag: Uint8Array
  /** 播放时长秒（已归一 1~30） */
  playTime: number
  /** 礼物名 */
  giftName: string
}

// ===== 房间未读 =====

// 对端：main/pocket48/pocket-unread.ts；未读状态归主进程（唯一真相），渲染层 stores/pocket-unread.ts 只做镜像。

/** 单个房间的未读快照（userId 为键；count>0 的房间才会出现） */
export interface PocketUnreadRoomState {
  /** 未读条数（大房间 + 小房间合计；单频道一页封顶 → 角标显示 50+） */
  count: number
  /** 大房间频道的未读贡献（频道切换 tab 的点点） */
  bigCount: number
  /** 小房间（暗号频道）的未读贡献（频道切换 tab 的点点） */
  smallCount: number
  /** 最新一条未读消息时刻（ms） */
  latestTime: number
}
/** 单频道已读水位；渲染层按 msgIdServer 定位分割线，找不到退回 msgTime，且不要拿列表里的 id 回写 */
export interface PocketRoomReadMark {
  msgTime: number
  msgIdServer: string
}
/** 一键已读回执：房间数给提示文案用（角标有封顶，不报条数），频道数供排查 / 测试 */
export interface PocketMarkAllReadResult {
  /** 清掉未读的房间数（同一成员的大 / 小房间合并计一次） */
  rooms: number
  /** 清掉未读的频道数（大 / 小房间各计一次） */
  channels: number
}
export interface PocketRoomAlerts {
  room: boolean
  small?: boolean
  live: boolean
}
export interface PocketRoomAlertMember {
  userId: number
  name: string
  smallUnlocked: boolean
}
export interface PocketLiveAlert {
  userId: number
  title?: string
  nickname?: string
  liveId: string
  startTime: number
  liveType: number
}

/** 未读全量快照 */
export interface PocketUnreadBatch {
  alerts?: Record<string, PocketRoomAlerts>
  rooms: Record<string, PocketUnreadRoomState>
  /** 全部房间未读总数（Dock tab / 任务栏角标用） */
  total: number
  /** 已判定「房间关闭中」的旧留言频道；渲染层据此标记左列 */
  closedChannels: PocketRoomChannel[]
  /** 检测轮最近一次 lastMsgList（含关闭房间存档频道）：房间页左列预览镜像，替代页面 60s 轮询；可选 = 旧快照为空 */
  previews?: PocketRoomLastMessage[]
}

// ===== 类型化 IPC 通道映射 =====

interface InvokeSpec<Args extends readonly unknown[], Return> {
  args: Args
  return: Return
}

/** 通用任务通道前缀；通道由 `${prefix}Start|List|Remove|Started|Progress|End|Error` 组成 */
export type TaskChannelPrefix = 'downloadTask' | 'recordTask'

// TaskSnapshot：preload 事件签名与渲染端 stores/tasks.ts 共用
export type { TaskSnapshot }
// FFmpeg 状态与原因枚举：启动门禁 / 设置页 / 下载前校验共用同一判定结果
export type { FfmpegProblem, FfmpegSource, FfmpegStatus }

interface StaticIpcInvokeMap {
  netRequest: InvokeSpec<[options: NetRequestOptions], NetResponse>
  /** 白名单内的图片转 data URL：跨域 <img> 画进 canvas 会污染画布，故由主进程取二进制；与 netRequest 共用出口闸门，重定向每跳都重过白名单 */
  imageDataUrl: InvokeSpec<[url: string], string>
  /** 网络诊断：对核心服务域名逐一发轻量 GET，返回状态码/耗时/失败原因（对端：main/net/net-diagnose.ts） */
  netDiagnose: InvokeSpec<[], NetDiagnoseItem[]>
  /** 反馈用环境摘要与通道可用性：版本/平台/身份档/登录态，不含账号与内容（对端：main/feedback.ts） */
  feedbackMeta: InvokeSpec<[], FeedbackMetaResponse>
  /** 提交问题反馈；校验失败或端点未配置时 reject，成功无返回（对端：main/feedback.ts） */
  submitFeedback: InvokeSpec<[input: FeedbackInput], void>
  /** 远程配置快照：入口 / tab 级紧急开关（对端：main/remote-config.ts） */
  getRemoteConfig: InvokeSpec<[], RemoteConfigSnapshot>
  saveMemberData: InvokeSpec<[content: Partial<MemberDataContent>], { ok: true }>
  getAllMembers: InvokeSpec<[], AllMembersPayload>
  hasMembers: InvokeSpec<[], boolean>
  getMemberInfo: InvokeSpec<[userId: number], MemberInfo | undefined>
  getMemberTree: InvokeSpec<[], MemberTreeGroupPayload[]>
  getMemberFlags: InvokeSpec<[kind: MemberFlagKind], MemberFlag[]>
  setMemberFlags: InvokeSpec<[kind: MemberFlagKind, ids: Array<number | string>], void>
  addMemberFlag: InvokeSpec<[kind: MemberFlagKind, userId: number], void>
  /** 批量幂等合并（口袋关注同步）：整批一次读改写 */
  addMemberFlags: InvokeSpec<[kind: MemberFlagKind, userIds: number[]], void>
  removeMemberFlag: InvokeSpec<[kind: MemberFlagKind, userId: number], void>
  /** 预备生的本地升格（归属当前登录账号）：读取只回本人，写入由主进程补身份 */
  getMemberTeamPromotions: InvokeSpec<[], MemberTeamPromotion[]>
  setMemberTeamPromotion: InvokeSpec<[promotion: MemberTeamPromotion], void>
  removeMemberTeamPromotion: InvokeSpec<[userId: number], void>

  // ===== 曲目收藏（对端：main/ipc/register-album-favorites-ipc.ts） =====
  /** 读整份收藏（按收藏时间倒序）；文件缺失或脏数据已在主进程清洗 */
  getAlbumFavorites: InvokeSpec<[], FavoriteTrack[]>
  /** 整份替换收藏：渲染层每次改动回传完整列表，主进程校验 + 清洗后 300 ms 防抖落盘 */
  setAlbumFavorites: InvokeSpec<[items: FavoriteTrack[]], void>
  getConfig: InvokeSpec<[key: ConfigKey], string>
  setConfig: InvokeSpec<[key: ConfigKey, value: string], void>
  openPath: InvokeSpec<[filePath: string], void>
  /** 打开网页分享：h5.48.cn 走带 dsbridge 注入的应用内分享窗（带当前账号 token），其他外链交系统浏览器 */
  openShareWeb: InvokeSpec<[url: string], void>
  selectDirectory: InvokeSpec<[], string | null>
  pathJoin: InvokeSpec<[...paths: string[]], string>
  copyImageToClipboard: InvokeSpec<[dataUrl: string], void>
  /** 打开无父窗口的保存对话框写入 PNG，返回保存路径；用户取消返回 null（模态对话框会让 frameless 窗白屏） */
  saveImageFile: InvokeSpec<[dataUrl: string, suggestedName: string], string | null>
  /** 打开一次目录选择器，随后把相册图片逐张写入所选目录（对端：main/pocket48/room-album-download.ts） */
  roomAlbumDownload: InvokeSpec<[sources: RoomAlbumDownloadSource[], filterSmall: boolean], RoomAlbumDownloadResult>
  getStorageUsage: InvokeSpec<[], StorageUsage>
  /** 清理浏览器缓存；不动 localStorage / IndexedDB / Cookies 与登录凭证 */
  clearCache: InvokeSpec<[], ClearCacheResult>
  /** FFmpeg 环境状态：省略 dir 时校验当前生效配置，传入时校验指定目录（选择/下载后的即时校验） */
  getFfmpegStatus: InvokeSpec<[dir?: string], FfmpegStatus>
  downloadFfmpeg: InvokeSpec<[], string>
  createLiveStream: InvokeSpec<[rtmpUrl: string, liveId: string], LiveStreamSession>
  /** B 站直播间会话：主进程解析 playurl 并返回本地 HTTP-FLV 地址；forceRefresh 跳过成功缓存，qn 指定画质 */
  createBilibiliLiveStream: InvokeSpec<[roomId: number, liveId: string, forceRefresh?: boolean, qn?: number], { ok: true, session: LiveStreamSession } | { ok: false, error: BilibiliLiveErrorInfo }>
  openBilibiliCookieLogin: InvokeSpec<[], BilibiliCookieStatus | null>
  validateBilibiliCookie: InvokeSpec<[], BilibiliCookieValidation>
  stopLiveStream: InvokeSpec<[liveId: string], void>
  getBilibiliCookieStatus: InvokeSpec<[], BilibiliCookieStatus>
  saveBilibiliCookie: InvokeSpec<[cookie: string], BilibiliCookieStatus>
  clearBilibiliCookie: InvokeSpec<[], BilibiliCookieStatus>
  /** 返回 false 表示握手失败（房间号取不到 / WBI 被拒 / 网络异常），渲染层据此提示一次 */
  danmakuStart: InvokeSpec<[roomId: number], boolean>
  danmakuStop: InvokeSpec<[roomId: number], void>
  openFloatWindow: InvokeSpec<[kind: FloatPlayerKind, payload: FloatPlayerPayload], FloatWindowOpenResult>
  floatPlayerGetPayload: InvokeSpec<[kind: FloatPlayerKind, liveId: string], FloatPlayerPayload | null>
  floatWindowFitAspect: InvokeSpec<[aspect: number], void>
  floatWindowSetPlaying: InvokeSpec<[playing: boolean], void>
  /** 本窗置顶策略（图钉初值）；窗口记录不存在时返回 null */
  floatWindowGetTopmost: InvokeSpec<[], FloatTopmost | null>
  /** 图钉切换：只改本窗、不落盘（对端：main/ipc/register-float-window-ipc.ts） */
  floatWindowSetTopmost: InvokeSpec<[topmost: FloatTopmost], void>
  /** 写全局置顶偏好并作用到所有已开窗（设置页用） */
  floatWindowSetTopmostPreference: InvokeSpec<[topmost: FloatTopmost], void>
  notifyLiveUnavailable: InvokeSpec<[liveId: string], void>
  windowMinimize: InvokeSpec<[], void>
  windowToggleMaximize: InvokeSpec<[], void>
  windowClose: InvokeSpec<[], void>
  windowIsMaximized: InvokeSpec<[], boolean>
  /** 本平台窗口管理器是否采信置顶；ChromeOS 的 Crostini 返回 false，渲染端据此降级图钉与设置项 */
  windowTopmostSupported: InvokeSpec<[], boolean>
  preventSleep: InvokeSpec<[], number>
  allowSleep: InvokeSpec<[id: number], void>
  /** 当前应用版本号（如 "0.1.9"） */
  getAppVersion: InvokeSpec<[], string>
  /** 取当前更新状态（首次使用时回取一次快照；后续走 updaterState 事件） */
  updaterGetState: InvokeSpec<[], UpdaterState>
  /** 手动检查更新；返回检查后的状态（失败已折进状态，调用方无需 try/catch） */
  updaterCheck: InvokeSpec<[], UpdaterState>
  /** 重新下载（自动下载失败后的「重试」）；返回开始下载时的状态 */
  updaterDownload: InvokeSpec<[], UpdaterState>
  /** 退出并安装已下载的更新 */
  updaterInstall: InvokeSpec<[], void>
  /** 「稍后」：同一版本不再提示；返回清掉提示后的状态 */
  updaterDismiss: InvokeSpec<[], UpdaterState>

  // ===== 口袋48账号 =====
  // 对端：main/ipc/register-pocket-ipc.ts；登录与凭证存储在 main/pocket48/pocket-auth.ts
  /** 发送登录验证码；命中反爬问答题时返回 needCaptcha=true 与题目选项 */
  pocketSendSms: InvokeSpec<[mobile: string, area?: string, answer?: string], PocketSmsResult>
  /** 验证码登录；失败以 reject 报错 */
  pocketLoginByCode: InvokeSpec<[mobile: string, code: string, area?: string], PocketAuthState>
  /** 密码登录（仅大陆 11 位手机号）：主进程按官方 AES 加密后提交；失败以 reject 报错 */
  pocketLoginByPassword: InvokeSpec<[mobile: string, password: string], PocketAuthState>
  /** 丝瓜账号登录：打开官方 OAuth 窗口拿 code，再换口袋 token；用户关闭窗口会 reject */
  pocketLoginBySigua: InvokeSpec<[], PocketAuthState>
  /** 粘贴 token 登录：主进程校验有效后落盘；无效以 reject 报错 */
  pocketLoginByToken: InvokeSpec<[token: string, mobile?: string], PocketAuthState>
  /** 当前登录态（读本地凭证，不做网络校验） */
  pocketGetAuthState: InvokeSpec<[], PocketAuthState>
  /** 当前登录账号绑定的主号和小号；只返回展示资料 */
  pocketGetLinkedAccounts: InvokeSpec<[], PocketAccountList>
  pocketSwitchLinkedAccount: InvokeSpec<[userId: string], PocketAuthState>
  /** 列出本地已保存的口袋48账号（用于多账号切换） */
  pocketListAccounts: InvokeSpec<[], PocketAccountEntry[]>
  /** 切换到指定已保存账号；失效账号 reject */
  pocketSwitchAccount: InvokeSpec<[accountId: string], PocketAuthState>
  pocketSwitchToGuest: InvokeSpec<[], PocketAuthState>
  /** 移除指定已保存账号；移除当前账号等同退出登录 */
  pocketRemoveAccount: InvokeSpec<[accountId: string], PocketAuthState>
  pocketLogout: InvokeSpec<[], void>
  /** 登录后补取聊天室和公告，未登录返回 null */
  pocketGetLiveRoom: InvokeSpec<[liveId: string], { chatroomId: string, announcement?: string } | null>
  pocketGetLiveGifts: InvokeSpec<[liveId: string], LiveGiftCatalog>
  /** 独立读取钱包余额；暂时无法确认时返回 undefined，不阻断目录和背包送礼 */
  pocketGetLiveGiftBalance: InvokeSpec<[account: string], number | undefined>
  pocketGetLiveGiftQuantities: InvokeSpec<[giftId: string], LiveGiftQuantities>
  pocketSendLiveGift: InvokeSpec<[order: LiveGiftOrder], LiveGiftResult>
  /** 房间礼物目录：重新读取 room/info，以房主为收礼人；businessCode 固定 5，仅返回可展示的普通/背包礼物 */
  pocketGetRoomGifts: InvokeSpec<[channelId: string], RoomGiftCatalog>
  /** 房间可选数量：APK 的固定档位 + 自定义（上限 100），不发网络请求 */
  pocketGetRoomGiftQuantities: InvokeSpec<[giftId: string], RoomGiftQuantities>
  /** 房间送礼：主进程重新校验账号、账号级待核对锁、房主/权限/关闭态、实名、余额、礼物价格与数量后再发送 */
  pocketSendRoomGift: InvokeSpec<[order: RoomGiftOrder], RoomGiftResult>
  /** 送礼前检查理性消费提醒：返回提醒文案表示已达今日阈值需用户确认；null 表示可直接赠送 */
  pocketCheckGiftConsumeReminder: InvokeSpec<[account: string], string | null>
  /** 用户在提醒中勾选「今日不再提醒」后记录当前账号当日免提醒（写盘失败不阻断赠送） */
  pocketRememberGiftConsumeReminder: InvokeSpec<[account: string], void>
  /** 当前账号是否有结果待确认的赠送（本地持久化记录，不依赖网络） */
  pocketGetLiveGiftReview: InvokeSpec<[account: string], GiftPendingReview | null>
  /** 用户核对送礼记录和余额后显式解除待确认锁定 */
  pocketClearLiveGiftReview: InvokeSpec<[account: string, reviewId: string], void>
  /** 拉直播结束复盘（live/result，需登录）：原样回传 content（字段多为字符串数字，宽松解析归渲染层 live-result.ts）；失败 reject，调用方降级简版结束卡 */
  pocketGetLiveResult: InvokeSpec<[liveId: string], Record<string, unknown>>
  /** 验证登录有效性：真实请求 token 校验与 IM 凭据两个需登录接口 */
  pocketVerifyLogin: InvokeSpec<[], PocketVerifyResult>
  /** 每日签到；重复签到 / 网络异常等失败以 reject 报错 */
  pocketCheckIn: InvokeSpec<[], PocketCheckInResult>
  /** 拉取账号关注成员 ID 列表；未登录空数组，过期 reject */
  pocketGetFollowedIds: InvokeSpec<[account: string, fresh?: boolean], number[]>
  pocketGetConversations: InvokeSpec<[lastTime?: number], PocketMessagePage<PocketConversation>>
  pocketGetConversationMessages: InvokeSpec<[targetUserId: string, lastTime?: number], PocketMessagePage<PocketDirectMessage>>
  /** 拉取成员翻牌价格表（未开放返回空数组）；未登录 / 过期 reject */
  pocketGetFanpaiCosts: InvokeSpec<[memberId: string], PocketFanpaiCost[]>
  /**
   * 提交翻牌提问：主进程按 Android 顺序校验（空内容 / 鸡腿为 0 / 未开放 / 低于最低价 / 余额不足 / 发言闸门 / 防重），
   * 失败 reject 并带可直接展示的中文文案；`costs` 可传页面已拉到的价格表，省一次往返。
   */
  pocketSubmitFanpaiQuestion: InvokeSpec<[input: PocketFanpaiQuestionInput, costs?: PocketFanpaiCost[]], PocketFanpaiQuestionResult>
  /**
   * 当前账号能否发言（翻牌提交前的共用闸门）：读 user/info/reload 的 commentStatus 与 verification，
   * 按 Android 分派表换算（见 docs/android-fanpai-submit-rules.md §4）；主进程缓存 30 秒。
   */
  pocketGetSpeakPermission: InvokeSpec<[fresh?: boolean], PocketSpeakPermission>
  /** 关注成员（桌面端 toggle 双写）；失败 reject，调用方静默降级 */
  pocketFollowMember: InvokeSpec<[userId: number, account: string], void>
  pocketUnfollowMember: InvokeSpec<[userId: number, account: string], void>
  /** 解析成员的房间频道（房间留言流用，非直播间弹幕）；未登录返回空频道，过期 reject */
  pocketGetRoomChannel: InvokeSpec<[userId: number], PocketRoomChannel>
  /** 批量解析成员房间频道（房间页首灌）：命中持久化缓存直接回；待解析全部失败且名单内无有效频道才 reject。不做取关清理 */
  pocketGetRoomChannels: InvokeSpec<[userIds: number[]], Array<{ userId: number, channel: PocketRoomChannel }>>
  /** 房间频道状态统一查询（room/info：权限 / 门禁 / 暗号题面 / 关闭态）；force=true 绕过 5s 短缓存 */
  pocketInspectRoomChannel: InvokeSpec<[channelId: string, force?: boolean], PocketRoomChannelState>
  /** 拉取房间频道消息（msgTime 倒序最新在前；nextTime 为更早历史游标，轮询传 0 拉最新） */
  pocketRoomHistory: InvokeSpec<[serverId: string, channelId: string, endTime: number, excludeMsgId: string], import('@common/room-qchat-history').RoomQChatHistoryPage | null>
  pocketGetRoomMessages: InvokeSpec<[channelId: string, serverId: string, nextTime?: number, scope?: 'member' | 'all'], PocketRoomMessages>
  /** 拉取房间精华消息（房主/管理员置顶的那批；与消息范围无关，nextTime 0 = 没有更多） */
  pocketGetRoomEssenceMessages: InvokeSpec<[channelId: string, serverId: string, nextTime?: number], PocketRoomMessages>
  /** 批量拉取各 server 频道的最后一条消息（左侧列表预览） */
  pocketGetRoomLastMessages: InvokeSpec<[serverIds: string[]], PocketRoomLastMessage[]>
  /** 拉取 team server 资料与频道列表（房间页 tab 图标 + 右侧频道资料卡）；force=true 跳过缓存，未登录/缺参返回空频道，接口失败 reject */
  pocketGetServerDetail: InvokeSpec<[serverId: string, force?: boolean], PocketServerDetail>
  /** 拉取房间左列头像（team/server/list 的 serverIcon，按传入 serverId 过滤）；未登录返回空数组 */
  pocketGetRoomServerIcons: InvokeSpec<[serverIds: string[]], PocketRoomServerIcon[]>
  /** 起口袋聊天室弹幕会话并登记订阅；false = 未登录/凭据失效/参数无效 */
  pocketDanmakuStart: InvokeSpec<[chatroomId: string, liveId: string], boolean>
  /** 退订聊天室弹幕；最后一个订阅者离开时主进程断开连接 */
  pocketDanmakuStop: InvokeSpec<[chatroomId: string], void>
  /** 在已建立的聊天室会话上发送弹幕（云信聊天室 13/6，自定义消息）；未建连 / 内容为空或超长均 reject，不隐式建连 */
  pocketDanmakuSend: InvokeSpec<[chatroomId: string, liveId: string, text: string], PocketDanmakuSendResult>
  /**
   * 直播弹幕聊天气泡皮肤：传皮肤包 zip 完整 URL（source.48.cn 等白名单域，由渲染层 Tools.sourceUrl 归一）。
   * 主进程下载解包并按 URL 缓存；不支持的包型（纯 Android 9-patch）/坏包返回 null，渲染层回落默认气泡。
   */
  pocketBubbleSkin: InvokeSpec<[url: string], PocketBubbleSkin | null>
  /**
   * 房间 QChat 气泡皮肤（按消息 ext.bubbleId 解析）：主进程同步气泡 DB 资源表，下载并解包
   * qchatAndroidUrl，返回左右两侧九宫格/文字色；空 ID、'0' 或坏包返回 null，渲染层回落默认气泡。
   */
  pocketRoomBubbleSkin: InvokeSpec<[bubbleId: string], PocketRoomBubbleSkin | null>
  /**
   * 全屏礼物特效（giftInfo.zipPath）：主进程下载 zip、按 zipMd5 校验、解出 giftpag.pag 并按 URL 缓存；
   * 坏包/校验失败/不支持包型返回 null，下载失败 reject（渲染层静默跳过该特效）。
   */
  pocketGiftEffect: InvokeSpec<[request: PocketGiftEffectRequest], PocketGiftEffectAsset | null>
  /**
   * 进场特效（liveIntoPromptIosUrl）：主进程下载 zip、解出 giftpag.pag 并独立缓存（与皮肤/全屏礼物分表）；
   * 不支持包型/坏包返回 null，下载失败 reject（渲染层回落着色横幅）。
   */
  pocketEntryEffect: InvokeSpec<[url: string], Uint8Array | null>
  /** 房间未读全量快照（启动时回取一次；后续变化走 pocketUnreadBatch 事件） */
  pocketRoomAlertMembers: InvokeSpec<[], PocketRoomAlertMember[]>
  pocketSetRoomAlerts: InvokeSpec<[account: string, userId: number, alerts: PocketRoomAlerts], void>
  pocketAlertView: InvokeSpec<[userId: number | null, kind?: 'room' | 'small'], void>
  pocketConfirmLive: InvokeSpec<[account: string, live: PocketLiveAlert], void>
  pocketUnreadState: InvokeSpec<[], PocketUnreadBatch>
  /** 作废失效的小房间归属（房主更新后旧频道被删）；下一轮检测重新枚举该 server */
  pocketInvalidateSmallChannel: InvokeSpec<[userId: number], void>
  /** 重新发现小房间（枚举 server 频道列表）；force 绕过发现间隔，用于旧频道刚失效 */
  pocketRefreshSmallChannel: InvokeSpec<[userId: number, force?: boolean], PocketRoomChannel | null>

  /** 提交小房间暗号：ok 即解锁，失败 reason=wrong（服务端判错）/ unverified（接口不可达） */
  pocketCheckRoomAnswer: InvokeSpec<[channelId: string, questionId: string, answer: string], PocketRoomAnswerResult>
  /** 返回清零前的水位，再清零目标频道并广播。仅进房首屏就绪时传 entering，允许主进程复用该窗口的首页水位。 */
  pocketMarkRead: InvokeSpec<[userId: number, target?: 'room' | 'small', entering?: boolean], PocketRoomReadMark | null>
  /** 一键已读：把所有有未读的频道（含大 / 小房间）一次清零、广播，并把水位推到当下；不返回分割线锚点 */
  pocketMarkAllRead: InvokeSpec<[], PocketMarkAllReadResult>
  /**
   * 进入房间频道的 QChat 连接（订阅实时消息）；同一账号多频道复用一条连接，最后一个订阅者离开即断开。
   * forceReconnect=true 时先销毁该账号旧会话再重建（用于连接卡死/半开时恢复）。
   * preferVisitor=true 时优先访客订阅（25/9），用于本地关注 / 临时房间（服务端非好友）。
   * readOnly=true 只收连接状态、不接收实时消息并禁止写操作（dev 只读历史预览）。
   */
  pocketRoomQChatEnter: InvokeSpec<[serverId: string, channelId: string, forceReconnect?: boolean, preferVisitor?: boolean, readOnly?: boolean], PocketRoomQChatEnterResult>
  pocketRoomQChatLeave: InvokeSpec<[serverId: string, channelId: string], void>
  /** 在房间频道发言（QChat 24/10）；reply 非空为回复某条消息。未连接 / 冷却中 / 目标频道未订阅均 reject */
  pocketSendRoomMessage: InvokeSpec<[serverId: string, channelId: string, text: string, reply?: PocketRoomReplyTarget], PocketRoomSendResult>
  /** 删除自己发的房间消息（HTTP im/api/v1/team/msg/delete；服务端按 accId 校验） */
  pocketDeleteRoomMessage: InvokeSpec<[channelId: string, msgIdClient: string, msgTime: number], void>

  // ===== B 站直播间信息 =====
  // 对端：main/bilibili/room-info.ts
  /**
   * 五个团体官方直播间的实时标题与开播状态（主进程缓存：成功 5 分钟、失败 30 秒；
   * force=true 绕过缓存，供「开播瞬间标题未改」的退避重试）；失败的房间以空标题占位
   */
  bilibiliRoomInfos: InvokeSpec<[force?: boolean], import('../common/bilibili-rooms').BilibiliRoomInfo[]>
  /** 当前正在开播的 B 站关注直播间（主进程带 Cookie 请求并缓存 60 秒；force 强制刷新） */
  getBilibiliFollowedLiveRooms: InvokeSpec<[force?: boolean], import('../common/bilibili-rooms').BilibiliFollowedRoom[]>
}

type TaskInvokeMap = {
  [K in TaskChannelPrefix as `${K}Start`]: InvokeSpec<[url: string, filename: string, liveId: string], string>
} & {
  [K in TaskChannelPrefix as `${K}List`]: InvokeSpec<[], TaskSnapshot[]>
} & {
  [K in TaskChannelPrefix as `${K}Remove`]: InvokeSpec<[liveId: string], void>
} & {
  /**
   * 回填该 liveId 的最新源地址：主进程续录前索要（见 `${prefix}NeedUrl`），地址同样过白名单。
   * 空串 = 直播已结束，主进程按正常结束收尾，不再续录。
   */
  [K in TaskChannelPrefix as `${K}SupplyUrl`]: InvokeSpec<[liveId: string, url: string], void>
}

export type IpcInvokeMap = StaticIpcInvokeMap & TaskInvokeMap
export type IpcInvokeChannel = keyof IpcInvokeMap
export type IpcInvokeArgs<Channel extends IpcInvokeChannel> = IpcInvokeMap[Channel]['args']
export type IpcInvokeReturn<Channel extends IpcInvokeChannel> = IpcInvokeMap[Channel]['return']

/** 渲染层 invoke API：由通道映射派生，避免在 mainAPI 中重复声明参数与返回值。 */
export type IpcInvokeApi = {
  [Channel in IpcInvokeChannel]: (...args: IpcInvokeArgs<Channel>) => Promise<IpcInvokeReturn<Channel>>
}

type TaskEventMap = {
  [K in TaskChannelPrefix as `${K}Progress`]: [liveId: string, time: string]
} & {
  [K in TaskChannelPrefix as `${K}End`]: [liveId: string, filePath: string]
} & {
  [K in TaskChannelPrefix as `${K}Error`]: [liveId: string, error: string]
} & {
  /**
   * 任务已在主进程登记。任务状态由主进程注册表统一持有、每个窗口各存一份镜像，
   * 因此这类事件广播给全部窗口（见 main/ipc/send.ts 的 broadcastIpc）：
   * 在独立播放窗发起的录制 / 下载，主窗口据此把它补进下载页列表。
   *
   * ⚠️ 唯一的例外是**删除类操作没有对应事件、也不广播**
   * （`${prefix}Remove` 是 invoke 通道）。跨窗一致性的前提是「只有一个窗口能发起删除」——
   * 下载页只在主窗口挂载。若将来播放窗也加删除入口，必须先补一个 Removed 广播事件，
   * 否则各窗口的镜像列表会分叉。
   */
  [K in TaskChannelPrefix as `${K}Started`]: [snapshot: TaskSnapshot]
} & {
  /**
   * 主进程续录前索要该 liveId 的最新源地址（广播给全部窗口）：直播的 RTMP 地址会随推流轮换，
   * 拿旧地址重连多半拉不到流。持有该直播会话的窗口用 `${prefix}SupplyUrl` 回填；无人应答则退回原地址。
   */
  [K in TaskChannelPrefix as `${K}NeedUrl`]: [liveId: string]
}

export type IpcEventMap = {
  danmakuRetainedCountChanged: [count: number]
  /** 弹幕显示开关变化（对端：main/ipc/register-config-ipc.ts，广播到主窗与独立播放窗实时生效） */
  danmakuDisplayChanged: [payload: { key: DanmakuDisplayKey, value: DanmakuDisplayToggle }]
  /** 房间消息显示开关变化（对端：main/ipc/register-config-ipc.ts，广播到各窗口实时生效） */
  roomMessageDisplayChanged: [payload: { key: RoomMessageDisplayKey, value: RoomMessageDisplayToggle }]
  /** 外观主题模式变化（对端：main/ipc/register-config-ipc.ts，兼容无 portal 的 Linux 环境跨窗同步） */
  themeModeChanged: [mode: ThemeMode]
  /** 远程配置变化（对端：main/remote-config.ts；刷新成功或缓存过期回退时广播到全部窗口） */
  remoteConfigChanged: [snapshot: RemoteConfigSnapshot]
  ffmpegDownloadProgress: [progress: FfmpegDownloadProgress]
  /** 相册批量下载逐张进度，仅回推发起窗口 */
  roomAlbumDownloadProgress: [progress: RoomAlbumDownloadProgress]
  windowOnMaximizeChange: [isMaximized: boolean]
  /** 本窗置顶策略变化（对端：main/window/float-window.ts）：图钉切换或全局偏好波及本窗时推送 */
  windowOnTopmostChange: [preference: FloatTopmost]
  /** 主进程转发：独立播放窗报告某直播已下架，主窗口据此刷新列表（对端：main/window/float-window.ts） */
  liveUnavailable: [liveId: string]
  /** B 站弹幕攒批下发（对端：main/bilibili/danmaku-session.ts，仅发给订阅了该房间的窗口） */
  danmakuBatch: [batch: DanmakuBatch]
  /** 口袋聊天室事件（对端：main/pocket48/pocket-danmaku.ts，仅发给订阅了该聊天室的窗口） */
  pocketDanmakuBatch: [batch: PocketDanmakuBatch]
  /** 房间 QChat 事件（对端：main/pocket48/pocket-room-qchat.ts：连接状态 + 实时消息，发给订阅了房间会话的窗口） */
  pocketRoomBatch: [batch: PocketRoomBatch]
  /**
   * 房间未读状态变化（对端：main/pocket48/pocket-unread.ts，全量快照）。
   * 未读状态由主进程统一持有、每个窗口各存镜像，因此广播给全部窗口（见 main/ipc/send.ts）。
   */
  pocketUnreadBatch: [state: PocketUnreadBatch]
  /** 菜单栏 / 托盘点击未读房间：主窗口切到房间页并定位该成员（对端：main/app.ts） */
  openRoomFromTray: [userId: number, smallChannelId?: string]
  pocketLiveHint: [account: string, userId: number, liveId: string]
  openAlertLive: [live: PocketLiveAlert, name: string]
  /** 登录凭证已因 token 失效被清除（对端：pocket-auth.ts），各窗镜像据此复位 */
  pocketAuthExpired: []
  pocketAuthChanged: [state: PocketAuthState]
  pocketAccountsChanged: [accounts: PocketAccountEntry[]]
  /**
   * 更新状态变化（对端：main/updater/engine.ts）。
   * 状态归主进程所有、每个窗口各存镜像，因此广播给全部窗口（见 main/ipc/send.ts 的 broadcastIpc）。
   */
  updaterState: [state: UpdaterState]
} & TaskEventMap

export type IpcEventChannel = keyof IpcEventMap
export type IpcEventArgs<Channel extends IpcEventChannel> = IpcEventMap[Channel]

// ===== 主进程 API 契约 =====

/** 事件通道与渲染层订阅 API 同源推导；ffmpeg 进度因方法名带 on 前缀单独声明。 */
type IpcEventSubscriptionApi = {
  [Channel in Exclude<IpcEventChannel, 'ffmpegDownloadProgress'>]: (
    callback: (...args: IpcEventArgs<Channel>) => void,
  ) => () => void
}

export type mainAPI = Omit<IpcInvokeApi, 'getConfig' | 'setConfig'> & IpcEventSubscriptionApi & {
  // ===== 需要保留键关联类型的配置 API =====
  getConfig: <K extends ConfigKey>(key: K) => Promise<AppConfig[K]>
  setConfig: <K extends ConfigKey>(key: K, value: AppConfig[K]) => Promise<void>

  // ===== 非 invoke / 非标准命名的渲染层 API =====
  onFfmpegDownloadProgress: (callback: (progress: FfmpegDownloadProgress) => void) => () => void
  downloadTaskStop: (liveId: string) => void
  recordTaskStop: (liveId: string) => void
}

// 渲染进程全局 Window 声明：类型契约仍以本文件为唯一来源，
// 避免 index.ts（含 Electron 实现细节）进入渲染层类型程序。
declare global {
  interface Window {
    mainAPI: mainAPI
  }
}
