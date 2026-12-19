/**
 * 公演团体 → B 站官方直播间号（主进程与渲染层共用）。
 * 房间号人工确认后写死；个人直播无对应房间。
 */
export const GROUP_ROOMS: Record<string, number> = {
  SNH48: 63727,
  BEJ48: 383045,
  GNZ48: 391199,
  CKG48: 6015846,
  CGT48: 27848865,
}

/**
 * 公演 → B 站直播间的匹配线索（浮窗载荷携带，播放窗联网匹配用）。
 * 只放原始线索不放房间号：房间该不该接，得看它此刻的标题与开播态（见 utils/bilibili-room.ts）。
 */
export interface BilibiliRoomHint {
  /** teamList[0].groupId；联合公演只带第一个 */
  groupId?: number
  /** teamList 里的队伍名（接口的 teamName 不含团体名，如 'TEAM G'） */
  teamNames?: string[]
  /** 公演标题 / 副标题等原始文本，书名号段与长词会被提出来比对房间标题 */
  texts?: string[]
}

/** B 站房间信息（get_info 归一片段，标题兜底匹配用） */
export interface BilibiliRoomInfo {
  roomId: number
  /** 直播间标题；开播时官方会改为当前公演名 */
  title: string
  /** 0=未开播 1=开播 2=轮播 */
  liveStatus: number
}

/** B 站直播画质档位（qn 来自 getRoomPlayInfo 的 current_qn / accept_qn） */
export interface BilibiliLiveQuality {
  qn: number
  label: string
}

/** 默认请求原画；未登录/匿名访问可能被服务端降级（如降到 250 超清） */
export const DEFAULT_BILIBILI_LIVE_QN = 10_000

/** 常见 qn 的兜底中文名；接口返回 g_qn_desc 时优先用接口描述 */
export const BILIBILI_QN_LABELS: Record<number, string> = {
  30000: '杜比',
  20000: '4K',
  10000: '原画',
  401: '蓝光·杜比',
  400: '蓝光',
  250: '超清',
  150: '高清',
  80: '流畅',
}

export function formatBilibiliQnLabel(qn: number): string {
  return BILIBILI_QN_LABELS[qn] ?? `画质 ${qn}`
}

/** B 站「关注的直播」列表卡片 DTO（主进程解析后返回，不含 Cookie 等敏感信息） */
export interface BilibiliFollowedRoom {
  roomId: number
  title: string
  /** 主播昵称 */
  uname: string
  /** 主播头像（https） */
  face: string
  /** 直播封面（https，缺失时回退头像） */
  cover: string
  /** 1=开播（列表只保留开播房间） */
  liveStatus: number
  online: number
  areaName: string
}

/** B 站直播解析失败时跨进程传递的业务信息。 */
export type BilibiliLiveErrorCode
  = | 'invalid_request'
    | 'not_live'
    | 'not_found'
    | 'api_risk'
    | 'no_stream'
    | 'network'
    | 'invalid_media_host'

export interface BilibiliLiveErrorInfo {
  code: BilibiliLiveErrorCode
  message: string
  retryAt?: number
}
