import type { FfmpegProblem, FfmpegSource, FfmpegStatus } from '@preload/ipc-contract'
import { computed, ref } from 'vue'
import { openDirectoryWithFeedback } from './use-app-config'

/**
 * FFmpeg 环境状态与修复动作的唯一入口（启动页与设置页共用）：就绪与否只由主进程判定，
 * 本模块仅消费结果；下载/选目录都以「校验通过 → 写配置」为完成条件，不留配置指向不可用目录的中间态；
 * 用户文案统一由 describeFfmpegProblem 产出。
 *
 * ★ 跨进程：getFfmpegStatus / setConfig 对端 main/ipc/register-system-ipc.ts、register-database-ipc.ts，
 * 判定口径在 main/ffmpeg/ffmpeg-process.ts 的 resolveFfmpegEnvironment；下载与进度事件在 main/ffmpeg/ffmpeg-download.ts。
 */

/** 不可用状态的用户文案：同一原因只有一处说法，避免启动页与设置页各写一套 */
export interface FfmpegProblemCopy {
  label: string
  title: string
  hint: string
  /** 下一步动作短语，用于拼「请在「设置」中 X」 */
  action: string
}

/**
 * 状态 → 文案（纯函数，可单测）：三类不可用原因的修复动作不同（未配置 → 引导配置；目录不存在
 * 多因被移动/删除；缺二进制多因选错目录）。就绪且来源是系统安装（linux）时单独说明，
 * 否则用户看到 /usr/bin 会以为配错了。
 */
export function describeFfmpegProblem(
  problem: FfmpegProblem | null,
  directory = '',
  source: FfmpegSource = 'directory',
  canDownload = true,
): FfmpegProblemCopy {
  const fixAction = canDownload ? '重新下载或选择 FFmpeg 目录' : '安装系统 ffmpeg 或选择目录'
  switch (problem) {
    case 'missing-dir':
      return {
        label: '目录不存在',
        title: 'FFmpeg 目录已失效',
        hint: canDownload
          ? `已配置的目录不存在或已被移动：${directory}。请重新下载，或选择 FFmpeg 所在目录。`
          : `已配置的目录不存在或已被移动：${directory}。请通过系统包管理器安装 ffmpeg，或选择已有目录。`,
        action: fixAction,
      }
    case 'missing-binary':
      return {
        label: '缺少 ffmpeg',
        title: '该目录下没有 FFmpeg',
        hint: canDownload
          ? `目录 ${directory} 存在，但其中没有 ffmpeg 可执行文件。请重新下载，或选择包含 ffmpeg 的目录。`
          : `目录 ${directory} 存在，但其中没有 ffmpeg 可执行文件。请通过系统包管理器安装 ffmpeg，或选择包含 ffmpeg 的目录。`,
        action: fixAction,
      }
    case 'unset':
      return {
        label: '未配置',
        title: canDownload ? '请下载或选择 FFmpeg 目录' : '请安装或选择 FFmpeg',
        hint: canDownload
          ? '播放直播/回放与媒体下载都需要 FFmpeg。可一键下载，也可以手动指定本机已有的目录。'
          : '播放直播/回放与媒体下载都需要 FFmpeg。请通过系统包管理器安装 ffmpeg（如 sudo apt install ffmpeg），或手动选择已有目录。',
        action: canDownload ? '下载或选择 FFmpeg 目录' : '安装系统 ffmpeg 或选择目录',
      }
    default:
      if (source === 'system')
        return { label: '系统 FFmpeg', title: '使用系统安装的 FFmpeg', hint: `已检测到系统 ffmpeg：${directory}，无需下载。`, action: '' }
      return { label: 'FFmpeg 检测ok 👌', title: 'FFmpeg 环境就绪', hint: '', action: '' }
  }
}

function formatSize(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** 选择目录的结果：invalid 带回该目录的判定，failed 表示流程本身出错 */
export type FfmpegChooseResult
  = | { outcome: 'ok' }
    | { outcome: 'canceled' }
    | { outcome: 'failed' }
    | { outcome: 'invalid', status: FfmpegStatus }

export function useFfmpegSetup() {
  /** 最近一次判定结果；null 表示尚未取到或判定本身失败（配置读取中断等） */
  const status = ref<FfmpegStatus | null>(null)
  const checking = ref(false)
  const downloading = ref(false)
  const receivedBytes = ref(0)
  const totalBytes = ref(0)
  /** 进度订阅的注销函数；只在 download() 期间持有 */
  let unsubscribeProgress: (() => void) | null = null

  const busy = computed(() => checking.value || downloading.value)
  const isReady = computed(() => status.value?.ok === true)
  const problem = computed<FfmpegProblem | null>(() => (status.value && !status.value.ok ? status.value.problem : null))
  const directory = computed(() => status.value?.directory ?? '')
  const source = computed<FfmpegSource>(() => status.value?.source ?? 'directory')
  const canDownload = computed(() => status.value?.canDownload !== false)
  const copy = computed(() => describeFfmpegProblem(problem.value, directory.value, source.value, canDownload.value))
  /** 已由系统包提供时不该再走下载：linux 的下载产物正是解析不了域名的那份静态构建 */
  const isSystem = computed(() => status.value?.ok === true && source.value === 'system')

  /** 已知 total 才显示真实进度，否则进度条走流动动画 */
  const downloadPercent = computed(() => {
    if (totalBytes.value <= 0)
      return null
    return Math.min(99, Math.floor((receivedBytes.value / totalBytes.value) * 100))
  })

  const downloadLabel = computed(() => {
    const received = formatSize(receivedBytes.value)
    if (totalBytes.value <= 0)
      return received
    return `${received} / ${formatSize(totalBytes.value)} · ${downloadPercent.value ?? 0}%`
  })

  /**
   * 取回就绪状态：省略 dir 时校验当前生效配置，传入时校验指定目录。
   * 判定失败返回 null —— 调用方应显示失败态，不要当成「环境不可用」。
   */
  async function refresh(dir?: string): Promise<FfmpegStatus | null> {
    checking.value = true
    try {
      status.value = await window.mainAPI.getFfmpegStatus(dir)
    }
    catch (e) {
      console.error('[useFfmpegSetup] 获取 FFmpeg 状态失败:', e)
      status.value = null
    }
    finally {
      checking.value = false
    }
    return status.value
  }

  /** 一键下载 → 校验 → 写配置；成功才返回 true，失败时 status 保持原值以便继续展示修复引导 */
  async function download(): Promise<boolean> {
    if (busy.value)
      return false
    receivedBytes.value = 0
    totalBytes.value = 0
    downloading.value = true
    unsubscribeProgress = window.mainAPI.onFfmpegDownloadProgress((p) => {
      receivedBytes.value = p.received
      totalBytes.value = p.total
    })
    try {
      const dir = await window.mainAPI.downloadFfmpeg()
      const next = await window.mainAPI.getFfmpegStatus(dir)
      // 校验通过才写配置：否则下次启动又会拿一个不可用目录静默放行
      if (!next.ok)
        throw new Error(`下载产物未通过校验（${next.problem ?? 'unknown'}）`)
      await window.mainAPI.setConfig('ffmpegDirectory', next.directory)
      status.value = next
      return true
    }
    catch (e) {
      console.error('[useFfmpegSetup] 下载 FFmpeg 失败:', e)
      return false
    }
    finally {
      downloading.value = false
      unsubscribeProgress?.()
      unsubscribeProgress = null
    }
  }

  /**
   * 选择目录 → 校验 → 写配置。校验不通过时不覆盖 status（避免一次误选就把可用环境显示成不可用），
   * 而是把该目录的判定随结果交回调用方说明原因。
   */
  async function choose(): Promise<FfmpegChooseResult> {
    if (busy.value)
      return { outcome: 'canceled' }
    checking.value = true
    try {
      const dir = await window.mainAPI.selectDirectory()
      if (!dir)
        return { outcome: 'canceled' }
      const next = await window.mainAPI.getFfmpegStatus(dir)
      if (!next.ok)
        return { outcome: 'invalid', status: next }
      await window.mainAPI.setConfig('ffmpegDirectory', next.directory)
      status.value = next
      return { outcome: 'ok' }
    }
    catch (e) {
      console.error('[useFfmpegSetup] 设置 FFmpeg 目录失败:', e)
      return { outcome: 'failed' }
    }
    finally {
      checking.value = false
    }
  }

  /** 打开已配置的 FFmpeg 目录（空目录与主进程拒绝都给可见反馈） */
  function openDirectory() {
    return openDirectoryWithFeedback(directory.value, 'FFmpeg 目录')
  }

  return {
    status,
    checking,
    downloading,
    busy,
    isReady,
    canDownload,
    isSystem,
    problem,
    directory,
    copy,
    downloadPercent,
    downloadLabel,
    refresh,
    download,
    choose,
    openDirectory,
  }
}
