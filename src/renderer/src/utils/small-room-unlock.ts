/**
 * 小房间暗号的解锁态（模块级单例，按 channelId 记「本进程已验过」）。
 *
 * 必须放模块作用域而非 usePocketRooms()：那份状态跟着 Rooms.vue 实例走，而 App.vue 捕获渲染错误时
 * pageLayerKey += 1 重建整棵 <KeepAlive>，实例重挂载 = 解锁表清零。只活到进程结束、刻意不落盘
 * （免得把门禁写进 userData）。换账号 / 退出必须 clearSmallRoomUnlocks()：channelId 跨账号稳定，留着
 * 等于把上一个账号的门禁交给新账号——小房间消息列表接口本身不带暗号，渲染层这道锁是唯一防线。
 */
import { reactive } from 'vue'

/** 本进程内已验证暗号的频道（channelId）；必须用 reactive 集合：判定式 computed 靠 has() 收集依赖 */
const unlockedChannels = reactive(new Set<string>())

/** 该频道是否已解锁（在 computed 里调用可建立响应依赖） */
export function isSmallRoomUnlocked(channelId: string): boolean {
  return unlockedChannels.has(channelId)
}

/** 记一次解锁：只在校验通过后调用 */
export function markSmallRoomUnlocked(channelId: string): void {
  unlockedChannels.add(channelId)
}

/** 作废单个频道的解锁态：服务端返回无权限时重新上锁 */
export function unmarkSmallRoomUnlocked(channelId: string): void {
  unlockedChannels.delete(channelId)
}

/** 作废全部解锁态：账号变化时由 stores/pocket-auth.ts 调用 */
export function clearSmallRoomUnlocks(): void {
  unlockedChannels.clear()
}
