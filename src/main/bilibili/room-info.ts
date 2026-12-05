/**
 * 公演 → B 站直播间的实时房间信息（标题 + 开播态）。get_info 匿名可访问。
 *
 * 拿到房间信息才知道该不该接这间房的弹幕（见 utils/bilibili-room.ts 的准入规则），所以缓存
 * 不能一把锁死：成功的锁 5 分钟，失败的 30 秒后就允许重试——渲染层按退避重试匹配，一次抖动
 * 不该让整场都判「无对应直播间」。force 供重试路径绕过缓存（开播瞬间标题还没改）。
 */
import type { BilibiliRoomInfo } from '@common/bilibili-rooms'
import { GROUP_ROOMS } from '@common/bilibili-rooms'
import { debugLog } from '@common/log'
import { BILIBILI_REFERER, BILIBILI_USER_AGENT } from './browser-headers'

const ROOM_INFO_URL = 'https://api.live.bilibili.com/room/v1/Room/get_info'
const CACHE_TTL_MS = 5 * 60 * 1000
/** 失败占位只压 30 秒：渲染层的退避重试靠它翻新 */
const FAILURE_TTL_MS = 30 * 1000
const REQUEST_TIMEOUT_MS = 10 * 1000

interface RoomInfoEntry {
  at: number
  /** 成功拿到标题：空标题也是有效结果（官方没设标题） */
  ok: boolean
  info: BilibiliRoomInfo
}

const entries = new Map<number, RoomInfoEntry>()
/** 同房间并发请求合并：多个播放窗同时开时不必各打一遍接口 */
const inflight = new Map<number, Promise<RoomInfoEntry>>()

async function fetchRoomInfo(roomId: number): Promise<BilibiliRoomInfo> {
  const response = await fetch(`${ROOM_INFO_URL}?room_id=${roomId}`, {
    // 与弹幕握手同一个接口，标识必须一致（见 browser-headers.ts）
    headers: { 'User-Agent': BILIBILI_USER_AGENT, 'Referer': BILIBILI_REFERER },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const body = await response.json() as { code?: number, data?: { title?: string, live_status?: number } }
  if (body.code !== 0 || !body.data)
    throw new Error(`code=${body.code}`)
  return {
    roomId,
    title: body.data.title || '',
    liveStatus: body.data.live_status ?? 0,
  }
}

async function loadRoomEntry(roomId: number, label: string): Promise<RoomInfoEntry> {
  try {
    return { at: Date.now(), ok: true, info: await fetchRoomInfo(roomId) }
  }
  catch (error) {
    debugLog('show', `B站房间信息获取失败 room=${roomId}(${label}):`, error)
    return { at: Date.now(), ok: false, info: { roomId, title: '', liveStatus: 0 } }
  }
}

function isFresh(entry: RoomInfoEntry, now: number): boolean {
  return now - entry.at < (entry.ok ? CACHE_TTL_MS : FAILURE_TTL_MS)
}

/**
 * 拉取全部团体的房间信息；失败的房间以空标题占位。
 * @param force 绕过缓存（匹配重试路径用：标题可能刚被官方改成当场公演名）
 */
export async function getBilibiliRoomInfos(force = false): Promise<BilibiliRoomInfo[]> {
  const now = Date.now()
  return Promise.all(
    Object.entries(GROUP_ROOMS).map(async ([label, roomId]) => {
      const cached = entries.get(roomId)
      if (!force && cached && isFresh(cached, now))
        return cached.info
      const pending = inflight.get(roomId) ?? loadRoomEntry(roomId, label)
      inflight.set(roomId, pending)
      const entry = await pending
      inflight.delete(roomId)
      entries.set(roomId, entry)
      return entry.info
    }),
  )
}
