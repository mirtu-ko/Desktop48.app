/**
 * 房间消息视频统一管控：
 * 1) 全局同时只允许一个视频在播（开播即抢占，其它在播视频让位）；
 * 2) 滚出消息容器视口的在播视频暂停（保留进度，回到视口需用户再点播放，不自动续播）；
 * 3) 页面不可见 / keep-alive 停用 / 切换房间时全部暂停。
 *
 * 状态留在模块作用域：<script setup> 顶层的 `let` 会被编译进 setup()，每个实例各一份，拿不到别的列表。
 * 播放中集合只登记真正在播的元素，滚动检查只遍历它（通常 0~1 个），避免每行挂 IntersectionObserver。
 */
const playing = new Set<HTMLVideoElement>()

/** 登记开播：先暂停其它在播视频，再记录自己 */
export function claimVideoSolo(video: HTMLVideoElement) {
  for (const other of playing) {
    if (other !== video)
      other.pause()
  }
  playing.add(video)
}

/** 退播：只清自己，避免旧事件误伤刚接手的那条 */
export function releaseVideoSolo(video: HTMLVideoElement) {
  playing.delete(video)
}

/** 暂停所有在播视频（页面隐藏 / 停用 / 换房） */
export function pauseAllVideos() {
  const current = [...playing]
  playing.clear()
  for (const video of current)
    video.pause()
}

/**
 * 暂停已滚出容器视口的在播视频，并清理已卸载元素的登记。
 * 只在有在播视频时才读布局；滚动回调按帧调用，通常集合为空，直接返回。
 */
export function pauseOffscreenVideos(container: HTMLElement) {
  if (playing.size === 0)
    return
  const box = container.getBoundingClientRect()
  for (const video of [...playing]) {
    if (!video.isConnected) {
      playing.delete(video)
      continue
    }
    const rect = video.getBoundingClientRect()
    // 完全离开容器可视区才暂停；贴边露一点仍算在视口内
    if (rect.bottom <= box.top || rect.top >= box.bottom)
      video.pause()
  }
}
