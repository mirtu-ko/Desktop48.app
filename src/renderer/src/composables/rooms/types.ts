/**
 * 房间编排层的共享类型定义（use-pocket-rooms 及其子模块共用）。
 */
import type { PocketRoomFollowSource } from '@common/pocket-rooms'
import type { PocketRoomGate, PocketRoomQuestion } from '@preload/ipc-contract'
import type { LiveListItem } from '@renderer/services/api-types'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'

/** 左侧房间条目 */
export interface PocketRoom {
  userId: number
  nickname: string
  avatar: string
  teamName: string
  teamColor: string
  /** 房间频道（首灌批量解析，选中/轮询直接用） */
  serverId: string
  channelId: string
  /** 左列预览：频道最新一条消息文案；空串 = 暂无消息 */
  preview: string
  /**
   * 预览时刻（0 = 未知）。批量预览接口不回该字段，只用于选中房间轮询的单调比较；
   * 跨来源先后按当前选中房间所有权划分，不靠它。
   */
  previewTime: number
  /** 匹配到的在直播；null = 未开播（房间留言流与直播与否无关，仍可查看） */
  live: LiveListItem | null
  /** 关注来源；临时房间缺省（不属于关注名单） */
  followSource?: PocketRoomFollowSource
  /** 临时房间（成员详情卡入口带过来，不在关注名单）：只活在本会话内存，不落盘，撤掉即消失 */
  temporary?: boolean
}

/** 右侧消息区状态 */
export type PocketRoomChatStatus = 'idle' | 'loading' | 'ready' | 'error'

/** 右侧消息范围：member = 只看房主发言（homeowner 接口），all = 全部用户发言（all 接口） */
export type PocketRoomMessageScope = 'member' | 'all'

/** 右侧消息视图：room = 大房间留言流（默认），small = 小房间（暗号频道问答流） */
export type PocketRoomViewMode = 'room' | 'small'

/** 频道引用（server + channel） */
export interface ChannelRef {
  serverId: string
  channelId: string
}

/** 小房间门禁快照（gate + question + closed 原子缓存） */
export interface GateSnapshot {
  gate: PocketRoomGate | null
  question: PocketRoomQuestion | null
  closed?: boolean
  at: number
}

/** 单页消息取数结果（HTTP 接口与 DEV QChat 只读历史源同构） */
export interface RoomMessagePageResult {
  views: PocketRoomMessageView[]
  rawCount: number
  nextTime: number
  /** true = 游标归 0 即精确到底（不走 HTTP 的失速重试） */
  exactExhausted?: boolean
  /** 已订阅频道的历史分页需要同时提交时间和上一页末条消息 ID */
  excludeId?: string
}

/** 消息页数据源策略：默认 HTTP，DEV 门禁预览态可替换为只读 QChat 历史源 */
export interface RoomMessagePageSource {
  supportsAppend: boolean
  fetchPage: (params: {
    channel: ChannelRef
    mode: 'replace' | 'prepend' | 'append'
    cursor: number
    scope: PocketRoomMessageScope
  }) => Promise<RoomMessagePageResult>
}
