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
