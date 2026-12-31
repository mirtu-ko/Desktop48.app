/**
 * 独立播放窗的渲染端入口：把页面意图转成一次 IPC 调用；窗口创建 / 去重 / 聚焦 / 关闭全由主进程
 * （main/window/float-window.ts）持有，本 store 不持有可变状态。
 *
 * 开播前做一次 FFmpeg 校验（见 use-live-guard）：环境不可用时开出来的窗只会停在加载态，
 * 不如就地拦下并引导到设置页；四个开播入口（列表 / 公演页 / 资料卡 / 分享卡）都经 openLive，只需接一处。
 */
import type { BilibiliFollowedRoom } from '@common/bilibili-rooms'
import type { FloatPlayerKind, FloatPlayerPayload } from '@preload/ipc-contract'
import { useLiveGuard } from '@renderer/composables/use-live-guard'
import EventBus from '@renderer/services/event-bus'
import { ElMessage } from 'element-plus'

export function useFloatPlayersStore() {
  const { checkLiveReady } = useLiveGuard()

  /** 打开直播播放窗；同一路直播已打开时由主进程聚焦复用 */
  function openLive(payload: FloatPlayerPayload) {
    // 保持同步签名（调用方均为点击回调）：校验在内部完成，不通过不开窗
    void guardThenOpen(payload)
  }

  async function guardThenOpen(payload: FloatPlayerPayload) {
    if (!await checkLiveReady())
      return
    openPlayer('live', payload)
  }

  /** 打开 B 站关注直播间播放窗：liveId 加前缀避免与 48 数字 liveId 冲突 */
  function openBilibiliLive(room: BilibiliFollowedRoom) {
    openLive({
      liveId: `bili-${room.roomId}`,
      nickname: room.uname,
      title: room.title || room.uname,
      startTime: Date.now(),
      source: 'bilibili',
      avatar: room.face,
      cover: room.cover || room.face,
      liveType: 1,
      liveMode: 0,
      bilibiliRoomId: room.roomId,
    })
  }

  /** 打开回放播放窗；同一路回放已打开时由主进程聚焦复用 */
  function openPlayback(payload: FloatPlayerPayload) {
    openPlayer('playback', payload)
  }

  /** 打开官方视频播放窗；同一视频已打开时由主进程聚焦复用。直连 MP4，不需要 FFmpeg 转流 */
  function openOfficialVideo(payload: FloatPlayerPayload) {
    openPlayer('video', payload)
  }

  function openPlayer(kind: FloatPlayerKind, payload: FloatPlayerPayload) {
    void window.mainAPI.openFloatWindow(kind, payload).then((result) => {
      // 已达窗数上限：主进程不开窗，这里必须出声，否则点下去什么都不发生
      if (!result.ok && result.reason === 'limit')
        ElMessage.warning(`同时最多打开 ${result.limit ?? 6} 个独立播放窗，请先关闭一些`)
    }).catch((error: unknown) => {
      console.error('[float-players] 打开独立播放窗失败:', error)
    })
  }

  return { openLive, openPlayback, openOfficialVideo, openBilibiliLive }
}

/**
 * 主窗口侧桥接（显式安装、幂等）：播放窗与主窗口不共享 EventBus，
 * 播放窗上报的 live-unavailable 经主进程转发后在这里重新注入本地 EventBus。
 */
let installed = false

export function installFloatPlayers(): void {
  if (installed)
    return
  installed = true
  window.mainAPI.liveUnavailable((liveId) => {
    EventBus.emit('live-unavailable', liveId)
  })
}

export default useFloatPlayersStore
