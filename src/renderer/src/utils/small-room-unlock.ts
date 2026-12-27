/**
 * 小房间暗号的解锁态（模块级单例，按 channelId → questionId 记「本进程已验过该题」）。
 *
 * 必须放模块作用域而非 usePocketRooms()：那份状态跟着 Rooms.vue 实例走，而 App.vue 捕获渲染错误时
 * pageLayerKey += 1 重建整棵 <KeepAlive>，实例重挂载 = 解锁表清零。只活到进程结束、刻意不落盘
 * （免得把门禁写进 userData）。换账号 / 退出必须 clearSmallRoomUnlocks()：channelId 跨账号稳定，留着
 * 等于把上一个账号的门禁交给新账号——小房间消息列表接口本身不带暗号，渲染层这道锁是正常链路的防线。
 * 同一频道换题后必须按新 questionId 重新验证。
 */
import { reactive } from 'vue'

/** 同一频道换题后必须重新验证。换号时由登录态 store 清空整个表。 */
const unlockedChannels = reactive(new Map<string, string>())

/** 该频道是否已解锁；传 questionId 时要求命中的正是当前题目 */
export function isSmallRoomUnlocked(channelId: string, questionId?: string): boolean {
  return questionId === undefined ? unlockedChannels.has(channelId) : unlockedChannels.get(channelId) === questionId
}

/** 仅服务端答题通过后调用：记录频道与对应的题目 ID */
export function markSmallRoomUnlocked(channelId: string, questionId = ''): void {
  unlockedChannels.set(channelId, questionId)
}

/** 作废单个频道的解锁态：服务端返回无权限时重新上锁 */
export function unmarkSmallRoomUnlocked(channelId: string): void {
  unlockedChannels.delete(channelId)
}

/** 作废全部解锁态：账号变化时由 stores/pocket-auth.ts 调用 */
export function clearSmallRoomUnlocks(): void {
  unlockedChannels.clear()
}
