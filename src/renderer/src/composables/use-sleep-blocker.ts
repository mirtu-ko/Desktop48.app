import { ref } from 'vue'

/**
 * 播放防休眠：持有主进程 powerSaveBlocker 的 id，播放开始 acquire、暂停/结束/卸载 release；
 * LivePlayer 与 PlaybackPlayer 共用。
 * id 是主进程分配的句柄，release 时必须原样传回，否则解除的是别人的锁。
 */
export function useSleepBlocker() {
  const id = ref<number | null>(null)

  async function acquire() {
    if (id.value !== null)
      return
    // ★ 跨进程：preload → main/app.ts 'preventSleep'
    id.value = await window.mainAPI.preventSleep()
  }

  function release() {
    if (id.value === null)
      return
    // ★ 跨进程：preload → main/app.ts 'allowSleep'
    window.mainAPI.allowSleep(id.value)
    id.value = null
  }

  return { acquire, release }
}
