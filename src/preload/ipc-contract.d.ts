/**
 * preload IPC 契约的单一来源：
 * - `IpcInvokeMap` 同时约束 preload 的通用 `invokeIpc()` 与主进程的通用 `handleTraced()`
 * - `IpcEventMap` 约束渲染层事件订阅；新增/改名通道漏改会直接 typecheck 报错
 * - 文件末尾通过 `declare global` 暴露给渲染进程的 `window.mainAPI`
 * - 分组顺序与 `index.ts` 中的实现保持一致，便于按域对照阅读
 *
 * 返回值类型以主进程各 handler 的真实返回为准：
 * 成员数据见 main/data.ts，任务快照见 main/ffmpeg/task-registry.ts，
 * 成员树见 main/domain/member-tree.ts（buildMemberTree）。
 */
import type { AppConfig, ConfigKey, FloatTopmost } from '@common/app-config'
import type { FeedbackInput, FeedbackMetaResponse } from '@common/feedback'
import type { LiveDanmaku } from '@common/live-danmaku'
import type { MemberFlag, MemberFlagKind } from '@common/member-flags'
import type { MemberTeamPromotion } from '@common/member-team-promotion'
import type { PocketAccountList } from '@common/pocket-accounts'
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
 * 网络请求回包：状态码与响应头必须原样回到渲染层。
 *
 * 主进程不能把非 2xx 统一抛成 Error——跨 IPC 的 reject 只保留 message，
 * 状态码会丢，渲染层就无法区分「429 该停」与「502 该重试」。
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

/** 翻牌价格表条目：一个回答形式一档，按公开范围取不同价格（字段同 Android FanpaiCustom） */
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
 * 发言风控结论（Android 共用的发言闸门）。
 * 判定只看服务端下发的 `commentStatus`，`verification` 只用来区分 44 分支的文案。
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

// 网络诊断结果随契约一起暴露（渲染端设置页诊断列表消费）
export type { NetDiagnoseItem }

// ===== 成员与屏蔽名单 =====

// 类型随契约一起暴露（preload/index.ts 实现侧与渲染端合并函数引用）
export type { AllMemberItem, MemberDataContent, OfficialInfoItem, StarAdjunctItem }

// 类型随契约一起暴露（preload/index.ts 实现侧与渲染端引用）
export type { MemberFlag, MemberFlagKind }
// 预备生的本地升格：ownerId 只留在主进程，跨进程只传升格内容
export type { MemberTeamPromotion }
export type MemberInfo = StarInfoItem & { teamColor: string }

/**
 * getMemberTree 返回的成员树载荷（团体 → 队伍 → 成员叶子）。
 * 叶子节点是 starInfo 全量字段的 spread，字段由渲染端按需声明
 * （如 Members.vue 的 MemberDetail），故保留任意字段索引。
 */
export interface MemberTreeLeafNode {
  label: string
  value: string
  [key: string]: any
}

/** 队伍节点 */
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

/**
 * getAllMembers 返回：h5.48.cn 落库的 allmembers 成员名单 + 兼职成员档案 + 官方账号
 * （见 main/data.ts 对应类型）。
 */
export interface AllMembersPayload {
  allmembers: AllMemberItem[]
  /** starAdjunctInfo 兼职成员档案（status===1 为有效兼任，渲染端据此归入兼任队伍） */
  adjuncts?: StarAdjunctItem[]
  /**
   * officialInfo 官方账号（袋王 / 各团官方号）：字段与成员记录同构但不是成员，
   * 不在 starInfo 里。房间左列按 userId 反查官方频道（用户可能关注官方号）时用它取名与头像。
   */
  officials?: OfficialInfoItem[]
}

// ===== FFmpeg 下载 =====

/**
 * ffmpegDownloadProgress 事件载荷（对端：main/ffmpeg/ffmpeg-download.ts）。
 * 定义在契约文件而非主进程模块：避免 web 类型程序经此引用拉入主进程文件
 * （主进程的 process 用法与 env.d.ts 的渲染层轻量 process 声明冲突）
 */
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

/** userData 占用明细（字节）；仅 cacheBytes 可清，口径在 main/cache-storage.ts，渲染层不自己扫目录 */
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
}

/** 一批弹幕（对端：main/bilibili/danmaku-session.ts，攒批后按订阅者下发） */
export interface DanmakuBatch {
  /** 渲染层传入的房间号，多房间订阅时据此过滤 */
  roomId: number
  items: LiveDanmaku[]
}

// ===== 独立播放窗口 =====

/** 独立播放窗类型：live=直播，playback=回放（对端：main/window/float-window.ts） */
export type FloatPlayerKind = 'live' | 'playback'

/**
 * 独立播放窗载荷：渲染端组装（stores/float-players.ts），主进程窗口管理器持有，
 * 播放窗渲染进程再经 floatPlayerGetPayload 回取。必须可结构化克隆。
 */
export interface FloatPlayerPayload {
  liveId: string
  /** 主播名称：有值时标题栏展示为 nickname + title */
  nickname?: string
  /** 播放器头部标题 */
  title: string
  startTime: number
  /** 1=视频直播 2=电台 */
  liveType?: number
  /** 0=直播 1=录屏 */
  liveMode?: number
  /** 数据源：user=用户直播(getLiveOne)，open=开放公演(getOpenLiveOne) */
  source?: string
  /** open 模式下的顶部头像（公演封面，完整 URL） */
  avatar?: string
  /** 首帧加载态封面兜底（相对路径或完整 URL）：在详情接口返回前即可展示背景图 */
  cover?: string
  /** 该公演在 B 站的直播间号（真实号；短号也接受）。渲染端按团体映射，个人直播缺省 */
  bilibiliRoomId?: number
}

/**
 * 打开独立播放窗的结果。窗口已有（同 kind:liveId）时 ok=true 且 focused=true；
 * 达到总数上限时 ok=false，渲染层据此提示而不是默默什么都不发生。
 */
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

/** 检查到的新版本。 */
export interface UpdateCandidate {
  version: string
  /** 更新说明原文（可能含 markdown，渲染端自行裁剪） */
  releaseNotes: string
  /** in-app：应用内下载并安装；manual：只能引导到下载页 */
  delivery: 'in-app' | 'manual'
  /** 手动下载地址：manual 态的落地页，也是 in-app 下载失败时的逃生门 */
  url?: string
  /** 版本号来源（排查用） */
  source: 'mirror' | 'github'
}

/**
 * 自动更新状态（对端：main/updater/）。
 *
 * 不是可辨识联合：各阶段共享「当前版本 / 检查时间 / 候选版本 / 进度」，
 * 拆成按 phase 分支的对象会让渲染端到处写类型守卫。`phase` 决定界面呈现。
 *
 * 定义在契约文件而非主进程模块：避免 web 类型程序经此引用拉入主进程文件
 * （与 FfmpegDownloadProgress 同理）。主进程侧的对应类型见 main/updater/types.ts，两者结构必须一致。
 */
export interface UpdaterState {
  phase: UpdaterPhase
  /** 当前运行版本 */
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
  loggedIn: boolean
  nickname: string
  avatar: string
  /** 口袋 userId（登录时落盘）；房间页据此判定「自己发的消息」（删除入口只对自己的展示） */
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
  /** 是否已完成实名认证（user/info/reload 的 verification）；发翻牌 / 评论 / 弹幕的发言闸门依赖它 */
  verified: boolean
  /** 当前账号能否发言：commentStatus + verification 按 Android 分派表换算（reason/message 可直接展示） */
  speak: PocketSpeakPermission
  message: string
}

/** 每日签到奖励（POST /user/api/v1/checkin） */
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
}

/**
 * 房间发言权限（room/info 的 userFunction，服务端按当前账号算好）。
 * sendText=false 即该房间禁止发言（房主房间级禁言或个人禁言），渲染层据此禁用输入框。
 */
export interface PocketRoomPermission {
  sendText: boolean
  /** 房间级发言冷却（秒）：禁言房间实测 30，常规房间 10 */
  cdTime: number
  /** 房间身份："0" = 普通成员 */
  roomRole: string
  /** 是否已关注该房间所属成员 */
  followFlag: boolean
  /**
   * 该频道是否有房间留言板；null = 回包没给这个字段。
   * 房间关闭后 jump 会退到直播频道（hasMsgBoard=0、消息恒空），据此区分「关闭」与「没人说话」
   */
  hasMsgBoard: boolean | null
}

/** team server 下的频道（seine 频道详情）：channelId + 服务端给的频道名 */
export interface PocketServerChannel {
  channelId: string
  channelName: string
}

/** 小房间（暗号频道）的暗号问题（room/info 拦截信封解析结果） */
export interface PocketRoomQuestion {
  questionId: string
  question: string
}

/**
 * 小房间门禁种类（主进程 classifyChannelGate 定性）：question 可作答，
 * chicken-leg / contribution 不可作答，unknown 是其余业务拒绝。
 */
export type PocketRoomGateKind = 'question' | 'chicken-leg' | 'contribution' | 'unknown'

/** 小房间门禁（room/info 失败回包的定性结果）；null = 无门禁 */
export interface PocketRoomGate {
  kind: PocketRoomGateKind
  /** 服务端业务码（status）；回包没给时省略 */
  status?: number
  /** 服务端原文（question 类型为空串：它的 message 是 JSON 信封，题面另有 question 字段） */
  message: string
}

/** 暗号提交结果（主进程对端：pocket-auth.checkRoomAnswer） */
export interface PocketRoomAnswerResult {
  ok: boolean
  /** ok 时：master = 万能密码客户端直通，server = 服务端校验通过 */
  via?: 'master' | 'server'
  /**
   * !ok 时：wrong = 服务端明确判错（含未取到题面），unverified = 校验接口不可达。
   * 校验走 `im/api/v1/team/channel/question/answer/verify`（实测见
   * pocket-auth.checkRoomAnswer）；两种情况渲染层一律视为未通过（不放行），
   * 由 message 说明原因。
   */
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

// 对端：main/pocket48/pocket-room-qchat.ts（会话与发送）、nim-qchat.ts（协议解码）。
// 与直播间弹幕（pocketDanmaku*）是两套体系：房间留言走云信圈组，弹幕走云信聊天室。

/** QChat 传输层房间消息（主进程 nim-qchat.ts 解码出的形状；业务归一在渲染层 utils/pocket-room-message.ts） */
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

/**
 * 发送结果：服务端 ACK 的消息 ID 与时刻（time 为协议原值，秒/毫秒未归一），
 * 以及一条**发送回显**（ACK 只回 ID 与时刻，正文与资料由发送入参补全）——
 * 渲染层按 24/11 同一形状归一插入，与推送回显、HTTP 回包按 msgIdClient 三源去重。
 */
export interface PocketRoomSendResult {
  msgIdClient: string
  msgIdServer: string
  time: number
  message: PocketRoomQChatMessage
}

/** 口袋48聊天室原始消息（主进程协议客户端解码出的传输层形状；业务归一在渲染层 utils/pocket-chat-message.ts） */
export interface PocketRawChatMessage {
  uuid: string
  /** 传输层类型：0=文本，其余为自定义消息 */
  type: 'text' | 'custom'
  msgType: number
  /** 附件 / 正文（文本消息即正文） */
  attach: string
  /** 业务扩展 JSON 字符串（messageType / user / giftInfo 等都在里面） */
  custom: string
  /** 正文（文本消息取 attach，自定义消息取扩展文本属性） */
  text: string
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

// ===== 房间未读 =====

// 对端：main/pocket48/pocket-unread.ts。检测与未读状态归主进程（唯一真相），
// 渲染层 stores/pocket-unread.ts 只做镜像，变化经 pocketUnreadBatch 全量广播。

/** 单个房间的未读快照（userId 为键；count>0 的房间才会出现） */
export interface PocketUnreadRoomState {
  /** 未读条数（大房间 + 小房间合计；单频道按消息列表一页封顶 → 角标显示 50+） */
  count: number
  /** 大房间频道的未读贡献（频道切换 tab 的点点） */
  bigCount: number
  /** 小房间（暗号频道）的未读贡献（频道切换 tab 的点点） */
  smallCount: number
  /** 最新一条未读消息时刻（ms） */
  latestTime: number
}
/**
 * 单个频道的已读水位（「读到哪一条」）。
 * 渲染层按 msgIdServer 定位分割线，找不到退回 msgTime 比较；不要拿列表里的 id 回写水位。
 */
export interface PocketRoomReadMark {
  msgTime: number
  msgIdServer: string
}
/** 未读全量快照 */
export interface PocketUnreadBatch {
  rooms: Record<string, PocketUnreadRoomState>
  /** 全部房间未读总数（Dock tab / 任务栏角标用） */
  total: number
  /** 已判定「房间关闭中」的旧留言频道；渲染层据此标记左列并恢复按日期查看 */
  closedChannels: PocketRoomChannel[]
  /**
   * 检测轮最近一次 lastMsgList（各频道最新一条消息，含关闭房间的存档频道）：
   * 房间页左列预览镜像用，替代页面自有的 60s 预览轮询。可选 = 旧快照回落为空。
   */
  previews?: PocketRoomLastMessage[]
}

// ===== 类型化 IPC 通道映射 =====

interface InvokeSpec<Args extends readonly unknown[], Return> {
  args: Args
  return: Return
}

/**
 * 通用任务通道前缀；具体通道由
 * `${prefix}Start|List|Remove|Started|Progress|End|Error` 组成。
 */
export type TaskChannelPrefix = 'downloadTask' | 'recordTask'

// 类型随契约一起暴露：preload 的事件订阅签名与渲染端 stores/tasks.ts 都要用它
export type { TaskSnapshot }
// FFmpeg 环境状态与原因枚举随契约暴露：渲染层的启动门禁/设置页/下载前校验共用同一判定结果
export type { FfmpegProblem, FfmpegSource, FfmpegStatus }

interface StaticIpcInvokeMap {
  netRequest: InvokeSpec<[options: NetRequestOptions], NetResponse>
  /**
   * 白名单内的图片转成 data URL。生日贺卡的分享图要把远程头像画进 canvas，
   * 直接画跨域 <img> 会污染画布导致 toDataURL 抛错，故由主进程取二进制再回传；
   * 与 netRequest 共用出口闸门，重定向每一跳都重新过白名单
   * （对端：main/ipc/register-system-ipc.ts）。
   */
  imageDataUrl: InvokeSpec<[url: string], string>
  /** 网络诊断：对核心服务域名逐一发轻量 GET，返回状态码/耗时/失败原因（对端：main/net/net-diagnose.ts） */
  netDiagnose: InvokeSpec<[], NetDiagnoseItem[]>
  /** 反馈用环境摘要与通道可用性：版本/平台/身份档/登录态，不含账号与内容（对端：main/feedback.ts） */
  feedbackMeta: InvokeSpec<[], FeedbackMetaResponse>
  /** 提交问题反馈；校验失败或端点未配置时 reject，成功无返回（对端：main/feedback.ts） */
  submitFeedback: InvokeSpec<[input: FeedbackInput], void>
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
  getConfig: InvokeSpec<[key: ConfigKey], string>
  setConfig: InvokeSpec<[key: ConfigKey, value: string], void>
  openPath: InvokeSpec<[filePath: string], void>
  selectDirectory: InvokeSpec<[], string | null>
  pathJoin: InvokeSpec<[...paths: string[]], string>
  /** PNG data URL 写入系统剪贴板（对端：main/ipc/register-system-ipc.ts） */
  copyImageToClipboard: InvokeSpec<[dataUrl: string], void>
  /** 打开无父窗口的保存对话框写入 PNG，返回保存路径；用户取消返回 null（模态对话框会让 frameless 窗白屏） */
  saveImageFile: InvokeSpec<[dataUrl: string, suggestedName: string], string | null>
  /** 打开一次目录选择器，随后把相册图片逐张写入所选目录（对端：main/pocket48/room-album-download.ts） */
  roomAlbumDownload: InvokeSpec<[sources: RoomAlbumDownloadSource[], filterSmall: boolean], RoomAlbumDownloadResult>
  /** 磁盘占用明细（对端：main/cache-storage.ts） */
  getStorageUsage: InvokeSpec<[], StorageUsage>
  /** 清理浏览器缓存；不动 localStorage / IndexedDB / Cookies 与登录凭证 */
  clearCache: InvokeSpec<[], ClearCacheResult>
  /** FFmpeg 环境状态：省略 dir 时校验当前生效配置，传入时校验指定目录（选择/下载后的即时校验） */
  getFfmpegStatus: InvokeSpec<[dir?: string], FfmpegStatus>
  downloadFfmpeg: InvokeSpec<[], string>
  createLiveStream: InvokeSpec<[rtmpUrl: string, liveId: string], LiveStreamSession>
  stopLiveStream: InvokeSpec<[liveId: string], void>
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
  /**
   * 本平台的窗口管理器是否采信置顶请求。ChromeOS 的 Linux 容器（Crostini）返回 false，
   * 渲染端据此把图钉与设置项降级为说明态（对端：main/window/topmost-support.ts）。
   */
  windowTopmostSupported: InvokeSpec<[], boolean>
  preventSleep: InvokeSpec<[], number>
  allowSleep: InvokeSpec<[id: number], void>
  /** 当前应用版本号（如 "0.1.9"），设置页展示用 */
  getAppVersion: InvokeSpec<[], string>
  /** 取当前更新状态（渲染端首次使用时回取一次快照；后续变化走 updaterState 事件） */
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
  /** 粘贴 token 登录：主进程校验有效后落盘；无效以 reject 报错 */
  pocketLoginByToken: InvokeSpec<[token: string, mobile?: string], PocketAuthState>
  /** 当前登录态（读本地凭证，不做网络校验） */
  pocketGetAuthState: InvokeSpec<[], PocketAuthState>
  /** 当前登录账号绑定的主号和小号；只返回展示资料 */
  pocketGetLinkedAccounts: InvokeSpec<[], PocketAccountList>
  /** 切换至当前账号绑定的身份，并返回新的脱敏登录态 */
  pocketSwitchLinkedAccount: InvokeSpec<[userId: string], PocketAuthState>
  /** 退出登录：删除本地凭证 */
  pocketLogout: InvokeSpec<[], void>
  /** 取直播的聊天室 id（需登录，无 token 的详情接口拿不到）；未登录返回空串，过期 reject */
  pocketGetChatroomId: InvokeSpec<[liveId: string], string>
  /**
   * 拉直播结束复盘（live/result，需登录）：总观看 / 本场时长 / 礼物流水 / 榜单前三，
   * 原样回传上游 content（字段是字符串数字，宽松解析归渲染层 live-result.ts）；
   * 未登录 / 接口失败 reject，调用方降级简版结束卡
   */
  pocketGetLiveResult: InvokeSpec<[liveId: string], Record<string, unknown>>
  /** 验证登录有效性：真实请求 token 校验与 IM 凭据两个需登录接口 */
  pocketVerifyLogin: InvokeSpec<[], PocketVerifyResult>
  /** 每日签到；重复签到 / 网络异常等失败以 reject 报错 */
  pocketCheckIn: InvokeSpec<[], PocketCheckInResult>
  /** 拉取账号关注成员 ID 列表（只给 ID，详情由本地成员树解析）；未登录空数组，过期 reject */
  pocketGetFollowedIds: InvokeSpec<[account: string], number[]>
  pocketGetConversations: InvokeSpec<[lastTime?: number], PocketMessagePage<PocketConversation>>
  pocketGetConversationMessages: InvokeSpec<[targetUserId: string, lastTime?: number], PocketMessagePage<PocketDirectMessage>>
  /** 拉取成员翻牌价格表（未开放返回空数组）；未登录 / 过期 reject */
  pocketGetFanpaiCosts: InvokeSpec<[memberId: string], PocketFanpaiCost[]>
  /**
   * 提交翻牌提问：主进程按 Android 顺序校验（空内容 / 鸡腿为 0 / 未开放 / 低于最低价 / 余额不足 / 防重），
   * 校验失败以 reject 抛出可直接展示的中文文案。`costs` 可传页面已拉到的价格表，省一次往返。
   */
  pocketSubmitFanpaiQuestion: InvokeSpec<[input: PocketFanpaiQuestionInput, costs?: PocketFanpaiCost[]], PocketFanpaiQuestionResult>
  /**
   * 当前账号能否发言（翻牌提交前的共用闸门）：读 user/info/reload 的 commentStatus 与 verification，
   * 结论按 Android 分派表换算（见 docs/android-fanpai-submit-rules.md §4）。主进程缓存 30 秒。
   */
  pocketGetSpeakPermission: InvokeSpec<[fresh?: boolean], PocketSpeakPermission>
  /** 关注成员（桌面端 toggle 双写）；失败 reject，调用方静默降级 */
  pocketFollowMember: InvokeSpec<[userId: number, account: string], void>
  /** 取消关注成员（桌面端 toggle 双写）；失败 reject，调用方静默降级 */
  pocketUnfollowMember: InvokeSpec<[userId: number, account: string], void>
  /** 解析成员的房间频道（口袋 App「房间」留言流用，非直播间弹幕）；未登录返回空频道，过期 reject */
  pocketGetRoomChannel: InvokeSpec<[userId: number], PocketRoomChannel>
  /**
   * 批量解析成员房间频道（房间页首灌）：命中主进程持久化缓存直接回，缺失才打 server/jump。
   * 全部待解析成员失败才 reject；token 失效原样 reject。不做取关清理。
   */
  pocketGetRoomChannels: InvokeSpec<[userIds: number[]], Array<{ userId: number, channel: PocketRoomChannel }>>
  /**
   * 拉取当前账号在房间的发言权限（room/info 的 userFunction）：sendText=false = 禁止发言。
   * 未登录返回 null；小房间暗号未通过（status 2001）等失败 reject，调用方按「未知」处理。
   */
  pocketGetRoomPermissions: InvokeSpec<[channelId: string], PocketRoomPermission | null>
  /** 拉取房间频道消息（msgTime 倒序最新在前；nextTime 为更早历史游标，轮询传 0 拉最新） */
  pocketGetRoomMessages: InvokeSpec<[channelId: string, serverId: string, nextTime?: number, scope?: 'member' | 'all'], PocketRoomMessages>
  /** 拉取房间精华消息（房主/管理员置顶的那批；与消息范围无关，nextTime 0 = 没有更多） */
  pocketGetRoomEssenceMessages: InvokeSpec<[channelId: string, serverId: string, nextTime?: number], PocketRoomMessages>
  /** 批量拉取各 server 频道的最后一条消息（左侧列表预览） */
  pocketGetRoomLastMessages: InvokeSpec<[serverIds: string[]], PocketRoomLastMessage[]>
  /** 拉取 team server 下全部频道的 id 与名称（房间页 tab 显示真实频道名；失败返回空数组） */
  pocketGetServerChannels: InvokeSpec<[serverId: string], PocketServerChannel[]>
  /** 起口袋聊天室弹幕会话并登记订阅；false = 未登录/凭据失效/参数无效 */
  pocketDanmakuStart: InvokeSpec<[chatroomId: string, liveId: string], boolean>
  /** 退订聊天室弹幕；最后一个订阅者离开时主进程断开连接 */
  pocketDanmakuStop: InvokeSpec<[chatroomId: string], void>
  /**
   * 在已建立的聊天室会话上发送弹幕（云信聊天室 13/6，自定义消息 + BARRAGE_NORMAL）。
   * 会话不存在 / 未连接 / 内容为空或超长均 reject，不隐式建连。
   */
  pocketDanmakuSend: InvokeSpec<[chatroomId: string, liveId: string, text: string], PocketDanmakuSendResult>
  /** 房间未读全量快照（启动时回取一次；后续变化走 pocketUnreadBatch 事件） */
  pocketUnreadState: InvokeSpec<[], PocketUnreadBatch>
  /** 作废失效的小房间归属（房主更新后旧频道被删）；下一轮检测重新枚举该 server */
  pocketInvalidateSmallChannel: InvokeSpec<[userId: number], void>
  /** 重新发现小房间（枚举 server 频道列表）；force 绕过发现间隔，用于旧频道刚失效 */
  pocketRefreshSmallChannel: InvokeSpec<[userId: number, force?: boolean], PocketRoomChannel | null>
  /** 拉取小房间的暗号问题；null = 无门禁（room/info 未被拦），其余错误 reject */
  pocketGetRoomQuestion: InvokeSpec<[channelId: string], PocketRoomQuestion | null>
  /**
   * 拉取小房间门禁（含非暗号门禁：赠送 / 贡献 / 守护）；null = 无门禁。
   * 与 pocketGetRoomQuestion 是同一个 room/info，区别只在失败时返回定性结果而不是抛错。
   */
  pocketGetRoomGate: InvokeSpec<[channelId: string], PocketRoomGate | null>
  /**
   * 提交小房间暗号：走服务端校验端点，success 才算通过（via=server）；
   * 万能密码为开发者自用通道（via=master，不发起请求）；接口不可达时 reason=unverified。
   */
  pocketCheckRoomAnswer: InvokeSpec<[channelId: string, questionId: string, answer: string], PocketRoomAnswerResult>
  /**
   * 标记房间已读：返回**清零前**的已读水位（分割线锚点；频道未解析或未锚定时为 null），
   * 随后清零目标频道并广播，另一路未读保留，水位推到当下。
   * 不要在调用方拆成「先取水位、再清零」两次调用
   */
  pocketMarkRead: InvokeSpec<[userId: number, target?: 'room' | 'small'], PocketRoomReadMark | null>
  /**
   * 进入房间频道的 QChat 连接（订阅实时消息）。渲染层进房时调用，离房走 Leave；
   * 同一账号多频道复用一条连接，最后一个订阅者离开即断开。
   */
  pocketRoomQChatEnter: InvokeSpec<[serverId: string, channelId: string], PocketRoomQChatEnterResult>
  /** 离开房间频道：退订并（无剩余订阅时）断开连接 */
  pocketRoomQChatLeave: InvokeSpec<[serverId: string, channelId: string], void>
  /**
   * 在房间频道发言（QChat 24/10）。reply 非空时为回复某条消息（custom 类型）；
   * 服务端 ACK 带回 msgIdServer 与时刻。未连接 / 冷却中 / 目标频道未订阅均 reject。
   */
  pocketSendRoomMessage: InvokeSpec<[serverId: string, channelId: string, text: string, reply?: PocketRoomReplyTarget], PocketRoomSendResult>
  /** 删除自己发的房间消息（HTTP im/api/v1/team/msg/delete；服务端按 accId 校验） */
  pocketDeleteRoomMessage: InvokeSpec<[channelId: string, msgIdClient: string, msgTime: number], void>

  // ===== B 站直播间信息 =====
  // 对端：main/bilibili/room-info.ts
  /** 五个团体官方直播间的标题与开播状态（主进程缓存 5 分钟，失败房间以空标题占位） */
  bilibiliRoomInfos: InvokeSpec<[], import('../common/bilibili-rooms').BilibiliRoomInfo[]>
}

type TaskInvokeMap = {
  [K in TaskChannelPrefix as `${K}Start`]: InvokeSpec<[url: string, filename: string, liveId: string], string>
} & {
  [K in TaskChannelPrefix as `${K}List`]: InvokeSpec<[], TaskSnapshot[]>
} & {
  [K in TaskChannelPrefix as `${K}Remove`]: InvokeSpec<[liveId: string], void>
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
}

export type IpcEventMap = {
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
  openRoomFromTray: [userId: number]
  /** 登录凭证已因 token 失效被清除（对端：pocket-auth.ts），各窗镜像据此复位 */
  pocketAuthExpired: []
  pocketAuthChanged: [state: PocketAuthState]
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
