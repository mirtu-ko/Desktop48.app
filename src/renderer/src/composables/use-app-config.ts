import type { AppConfig, ConfigKey, ShowLiveSource } from '@common/app-config'
import { trackEvent } from '@renderer/utils/umami'
import { ElMessage } from 'element-plus'
import { ref } from 'vue'

/**
 * 应用配置的集中管理：下载目录的状态与读写在这里，Setting.vue 只负责模板接线。
 * FFmpeg 目录的就绪判定 / 下载 / 校验在 use-ffmpeg-setup.ts，避免同一份环境判定出现两套实现。
 *
 * ★ 跨进程：getConfig / setConfig / selectDirectory / openPath 经 preload/index.ts 转主进程
 * （配置读写在 main/ipc/register-database-ipc.ts，目录与文件操在 register-system-ipc.ts）。
 */

/**
 * 打开目录：主进程 openPath 以 reject 报失败（路径越界 / 目录已不存在），空值与报错都要给出可见反馈——
 * 直接 void 掉 Promise 会让点击毫无反应。下载目录与 FFmpeg 目录共用。
 */
export async function openDirectoryWithFeedback(dir: string, label: string) {
  if (!dir) {
    ElMessage.warning(`请先点击「选择」设置${label}`)
    return
  }
  try {
    await window.mainAPI.openPath(dir)
  }
  catch (e) {
    console.error(`[useAppConfig] 打开${label}失败:`, e)
    ElMessage.error(`打开${label}失败：${String(e instanceof Error ? e.message : e)}`)
  }
}

export function useAppConfig() {
  const downloadDirectory = ref('')
  const showLiveSource = ref<ShowLiveSource>('pocket')

  /** 挂载时读取配置（init() 已补齐默认值，恒为生效值） */
  async function loadAppConfig() {
    const [dir, source] = await Promise.all([
      window.mainAPI.getConfig('downloadDirectory'),
      window.mainAPI.getConfig('showLiveSource'),
    ])
    downloadDirectory.value = dir
    showLiveSource.value = source
  }

  /** 通用保存：写盘 + 成功提示。键值类型按契约收窄，写错取值在编译期就会被拦住 */
  async function saveConfig<K extends ConfigKey>(key: K, value: AppConfig[K]) {
    await window.mainAPI.setConfig(key, value)
    ElMessage({ message: '设置成功', type: 'success' })
  }

  async function setDownloadDirectory() {
    const dir = await window.mainAPI.selectDirectory()
    // 用户取消选择不算一次变更，不上报
    if (!dir)
      return
    downloadDirectory.value = dir
    try {
      await saveConfig('downloadDirectory', dir)
      // 设置项变更：只记「哪一项、成没成」，绝不记路径（可能带用户名等本机信息）
      trackEvent('setting:change', { key: 'downloadDir', result: 'ok' })
    }
    catch (error) {
      trackEvent('setting:change', { key: 'downloadDir', result: 'fail' })
      throw error
    }
  }

  function openDownloadDirectory() {
    return openDirectoryWithFeedback(downloadDirectory.value, '下载目录')
  }

  /** 公演直播源是低基数枚举，不必单独做写盘失败回滚：保存成功后提示，失败上抛由调用方提示 */
  async function setShowLiveSource(value: ShowLiveSource) {
    if (showLiveSource.value === value)
      return
    const previous = showLiveSource.value
    showLiveSource.value = value
    try {
      await saveConfig('showLiveSource', value)
      trackEvent('setting:change', { key: 'showLiveSource', value, result: 'ok' })
    }
    catch (error) {
      showLiveSource.value = previous
      trackEvent('setting:change', { key: 'showLiveSource', value, result: 'fail' })
      throw error
    }
  }

  return {
    downloadDirectory,
    showLiveSource,
    loadAppConfig,
    setDownloadDirectory,
    openDownloadDirectory,
    setShowLiveSource,
  }
}
