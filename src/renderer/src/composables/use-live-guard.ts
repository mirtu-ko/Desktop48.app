import type { Router } from 'vue-router'
import { trackEvent } from '@renderer/utils/umami'
import { ElMessage } from 'element-plus'
import { describeFfmpegProblem } from './use-ffmpeg-setup'
import { useSettingsNav } from './use-settings-nav'

/**
 * 开播前的 FFmpeg 前置校验：直播是「FFmpeg 拉 RTMP → 本地 HTTP-FLV」，缺失时窗口只会停在
 * 加载态、拿不到任何线索，故在**开播入口**就拦下。判定口径与 useDownloadGuard 一致
 * （getFfmpegStatus），文案共用 describeFfmpegProblem，两个入口不会各说一套。
 *
 * 入口收敛在 stores/float-players.ts 的 openLive；只校验 FFmpeg——看直播不落盘。
 * ★ 跨进程：getFfmpegStatus 对端是 main/ipc/register-system-ipc.ts，判定口径在
 * main/ffmpeg/ffmpeg-process.ts 的 resolveFfmpegEnvironment。
 */

/** 单飞：连点多张卡片时复用同一次判定，避免堆叠多条相同提示 */
let inflight: Promise<boolean> | null = null

export function useLiveGuard(router?: Router) {
  const { settingsName, openSettings } = useSettingsNav(router)

  /**
   * 直播是否可播。不可用时已就地提示并跳转设置页，调用方只需看返回值。
   * 全局 Router 由 main.ts 安装，故可在 store 等非 setup 上下文直接调。
   */
  function checkLiveReady(): Promise<boolean> {
    if (!inflight) {
      inflight = runCheck().finally(() => {
        inflight = null
      })
    }
    return inflight
  }

  async function runCheck(): Promise<boolean> {
    try {
      // 不传 dir：由主进程按当前生效配置判定，渲染层不自己拼目录
      const status = await window.mainAPI.getFfmpegStatus()
      if (status.ok)
        return true

      // 被环境拦下的开播请求单独计数
      trackEvent('live:blocked', { reason: status.problem ?? 'unset' })
      const { title, action } = describeFfmpegProblem(status.problem, status.directory)
      ElMessage({
        // 未配置时补一句说明；其余两类 title 已说明问题本身，不必重复
        message: status.problem === 'unset'
          ? `直播播放需要 FFmpeg，请先在${settingsName}中${action}`
          : `${title}，请在${settingsName}中${action}`,
        // 环境缺失属于「待用户配置」，用 warning；只有检查流程本身出错才算 error
        type: 'warning',
      })
      openSettings()
      return false
    }
    catch (error) {
      console.error('[useLiveGuard] 检查 FFmpeg 环境失败:', error)
      trackEvent('live:blocked', { reason: 'check-error' })
      ElMessage({ message: '检查播放环境失败，请稍后重试', type: 'error' })
      return false
    }
  }

  return { checkLiveReady }
}

export default useLiveGuard
