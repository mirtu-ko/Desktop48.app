/**
 * API 响应模型：apis.ts 的方法签名与各消费组件共同引用本文件，
 * 上游字段变更从此在编译期暴露，而不是运行时 undefined。
 *
 * 建模依据：代码实际字段访问 + database.json（syncInfo）；用到的字段才设必需，其余可选。
 */
import type { MemberInfo } from '@preload/ipc-contract'

/** ===== 接口信封（request 解析层使用） ===== */
export interface ApiEnvelope<T> {
  success?: boolean
  /** 业务状态码：1017=参数错误（瞬时，见 apis.ts 的重试规则）、10049=直播已删除 等 */
  status?: number
  message?: string
  content?: T
}

/** ===== 同步成员信息（UPDATE_INFO_URL，落库即 database.json 的原始结构） ===== */

export interface StarInfoItem {
  userId: number
  realName?: string
  groupId?: number
  groupName?: string
  teamId?: number
  teamName?: string
  /** 0=未出道 1=在团 2=暂休 3=已退团 */
  status?: number
  [key: string]: unknown
}

export interface TeamInfoItem {
  teamId: number
  groupId?: number
  teamName?: string
  teamColor?: string
  teamSort?: number
  /** 队伍徽章（可能是相对路径，渲染端负责归一化） */
  seineTeamBadge?: string
  status?: number
  [key: string]: unknown
}

export interface GroupInfoItem {
  groupId: number
  groupName?: string
  groupSort?: number
  status?: number
  [key: string]: unknown
}

export interface SyncInfoContent {
  starInfo: StarInfoItem[]
  teamInfo: TeamInfoItem[]
  groupInfo: GroupInfoItem[]
}

/** ===== h5.48.cn jsonp 成员名单（同步成员库的补充源） ===== */

/** allmembers.php 的响应信封（jsonp 剥壳后的结构） */
export interface AllMemberEnvelope<T> {
  total?: string
  rows?: T[]
}

/** allmembers.php 单条记录（沿用原始蛇形命名）；落库侧同名类型见 main/data.ts，改动请同步 */
export interface AllMemberItem {
  sid: string
  sname?: string
  pinyin?: string
  abbr?: string
  gid?: string
  gname?: string
  tid?: string
  tname?: string
  status?: string
  [key: string]: unknown
}

/** ===== 直播 / 回放列表（LIVE_LIST_URL） ===== */

export interface LiveUserInfo {
  userId: string
  nickname: string
  teamLogo?: string
}

export interface LiveListItem {
  liveId: string
  coverPath: string
  /** 开播时间戳（毫秒字符串，parseInt 取值） */
  ctime: string
  userInfo: LiveUserInfo
  title?: string
  /** 1=视频直播 2=电台 */
  liveType?: number
  /** 0=直播 1=录屏 */
  liveMode?: number
  /** 时长显示串（上游已格式化，如 '2:02:05'）：直接渲染，勿再经 formatMediaTime */
  duration?: string
  /** 人气快照，仅进行中直播有，回放列表无此字段 */
  onlineUserNum?: number
  /** 是否正在连麦（上游可能给布尔或 0/1） */
  inMicrophoneConnection?: boolean | number | string
  /** 是否正在 PK（上游可能给布尔或 0/1） */
  inMicrophonePkConnection?: boolean | number | string
  [key: string]: unknown
}

export interface LiveListContent<T = LiveListItem> {
  next: string
  liveList: T[]
}

/**
 * enrichLiveItem 补全后的展示形态：接口原字段 + 派生字段。
 * 分开建模以便区分「接口给的」与「我们算的」，并让 enrichLiveItem 返回新对象而非原地改写。
 */
export interface LiveListItemView extends LiveListItem {
  /** coverPath 归一化后的图片 URL 列表（首张为封面） */
  cover: string[]
  /** ctime 按 'YYYY-MM-DD HH:mm:ss' 格式化后的可读日期 */
  date: string
  /** 关联成员；查询失败降级为 null（直播页逐条容错） */
  member: MemberInfo | null
}

/** ===== 直播 / 回放详情（LIVE_ONE_URL） ===== */

export interface LiveCarousels {
  carousels: string[]
  carouselTime?: number | string
}

export interface LiveDetailUser {
  userName: string
  userAvatar: string
  /** 主播 userId：禁言/拉黑通知门控比对管理员操作者用 */
  userId?: string
}

export interface LiveDetail {
  playStreamPath: string
  coverPath: string
  user: LiveDetailUser
  liveId?: string
  onlineNum?: number
  /** 是否可回放 */
  review?: number | boolean
  liveType?: number
  /** 电台轮播图（liveType !== 1 时接口返回） */
  carousels?: LiveCarousels
  /** 弹幕文件地址（回放） */
  msgFilePath?: string
  [key: string]: unknown
}

/** ===== 开放公演（列表与详情） ===== */

export interface OpenLiveTeam {
  teamId: number
  groupId: number
  teamName: string
  teamColor?: string
}

/** 开放公演列表条目（getOpenLiveList） */
export interface OpenLive {
  liveId: string
  title: string
  subTitle: string
  coverPath: string
  /** 1=未开始 2=进行中 4=已结束 */
  status: number
  /** 开演时间（毫秒时间戳字符串） */
  stime: string
  /** 关联队伍，可能为空数组 */
  teamList?: OpenLiveTeam[]
}

export interface OpenLiveStream {
  streamPath?: string
  /** 2=高清 3=超清（回放 VOD 按 3→2→任意 选取） */
  streamType?: number
}

/** 开放公演详情（getOpenLiveOne） */
export interface OpenLiveDetail {
  liveId?: string
  title?: string
  subTitle?: string
  coverPath?: string
  playStreams?: OpenLiveStream[]
  msgFilePath?: string
  [key: string]: unknown
}

/** ===== 音乐专辑（CDN 静态 JSON） ===== */

export interface AlbumSong {
  songs_id: string
  songs_name: string
  /** 时长 m:ss，伴奏曲目可能为 null */
  songs_time: string | null
  url: string | null
}

export interface MusicAlbum {
  sid: string
  title: string
  singer: string
  tag: string
  image: string
  year: string
  /** 发行时间（秒级时间戳） */
  start_time: string
  /** 专辑概念页（event 页），可能为空串 */
  link: string
  /** 购买链接（shop 商品页），可能为空串 */
  href: string
  song: AlbumSong[]
}

/** ===== 官方视频（OFFICIAL_VIDEO_LIST_URL） ===== */

/**
 * 列表中的单条视频。字段按实测回包建模：
 * - `typeId` / `typeName` 仅少数「未分组特殊投稿」缺失；
 * - `memberId` 可能为 0 或缺失；
 * - 其余互动字段在匿名请求下恒为 0 / false，先保留原始形态，不在 UI 里依赖。
 */
export interface OfficialVideo {
  videoId: number
  title: string
  subTitle?: string
  typeId?: number
  typeName?: string
  /** 相对路径，完整地址 = https://source.48.cn + thumbPath；极少数为空 */
  thumbPath?: string
  memberId?: number
  /** 字符串编号：0=未分组，10=SNH48，11=BEJ48，12=GNZ48，13=SHY48，14=CKG48 */
  groupId?: string
  /** 播放量快照 */
  play?: number
  /** 发布时间的毫秒时间戳，同时是列表接口的分页游标 */
  ctime: number
  docket?: number
  isCollection?: number
  praiseNum?: number
  commentNum?: number
  praiseStatus?: boolean
}

export interface OfficialVideoType {
  typeId: number
  typeName: string
}

/** 列表接口 content：data 为当前页，type 为服务端下发的完整分类字典（含 0=全部） */
export interface OfficialVideoListContent {
  data: OfficialVideo[]
  type?: OfficialVideoType[]
}

/** 官方视频详情（OFFICIAL_VIDEO_DETAIL_URL）的 content.data */
export interface OfficialVideoDetail {
  videoId: number
  title: string
  subTitle?: string
  descp?: string
  /** MP4 地址：新数据多为完整 URL，老数据为相对路径（需补 mp4.48.cn） */
  filePath: string
  duration?: string
  thumbPath?: string
  typeId?: number
  typeName?: string
  memberId?: number
  groupId?: string
  ctime: number
  /** 逗号分隔的参与成员 ID / 姓名，可能为空串 */
  joinMemberIds?: string
  joinMemberNames?: string
  chatRoomId?: string
  playtime?: number
  vipPlaytime?: number
}

export interface OfficialVideoDetailContent {
  data: OfficialVideoDetail
  extra?: {
    play?: number
    praise?: number
    comment?: number
    share?: number
    like?: boolean
  }
  around?: {
    nextId?: number
  }
}
