import type { TaskPayload } from '@renderer/services/task-payload'
import type { TaskKind } from '@renderer/stores/tasks'
import useTasksStore, { registerTaskUrlResolver } from '@renderer/stores/tasks'
import Tools from '@renderer/utils/tools'
import { ElMessage } from 'element-plus'
import { computed, onScopeDispose } from 'vue'
import { trackEvent } from '../utils/umami'
import { useDownloadGuard } from './use-download-guard'

/**
 * 播放器媒体任务发起：目录校验 → 取源地址 → 组 TaskPayload → handleTask 下发。
 * - kind: 'download'（回放 HLS→MP4）/ 'record'（直播 RTMP→FLV）
 * - ext / separator: 任务文件扩展名与成员名分隔符
 * - getUrl: 回放用现成 playStreamPath，录制需先拉最新 RTMP 详情
 * 状态查询与停止走 useTasksStore 的共享 store；须在组件 setup 内调用（useDownloadGuard 依赖 useRouter）。
 */
export function useMediaDownload(options: {
  kind: TaskKind
  liveId: () => string
  /** 成员/主播名：任务文件名前缀 */
  getRealName: () => string
  /** 任务开始时间：文件名时间戳 */
  startTime: () => number
  ext: () => string
  separator?: () => string
  /** 源地址解析：null 表示失败（提示由调用链既有兜底负责，如 Apis 统一弹窗） */
  getUrl: () => Promise<string | null>
}) {
  const { checkDownloadDirectory } = useDownloadGuard()
  const { handleTask, isTaskRunning, stopTaskByLiveId } = useTasksStore()

  // 主进程断流续录前会索要最新源地址：getUrl 本来就是「重新拉详情」，直接复用；播放器卸载即注销
  onScopeDispose(registerTaskUrlResolver(options.kind, options.liveId(), options.getUrl))

  const running = computed(() => isTaskRunning(options.kind, options.liveId()))

  async function start() {
    const valid = await checkDownloadDirectory()
    if (!valid)
      return

    const url = await options.getUrl()
    if (!url)
      return

    const filename = Tools.taskFilename(
      options.getRealName(),
      options.startTime(),
      options.ext(),
      options.separator?.() ?? '',
    )
    const task: TaskPayload = {
      url,
      filename,
      liveId: options.liveId(),
    }
    // Umami：发起量（kind 区分 download / record，不带成员信息）
    trackEvent('task:start', { kind: options.kind })
    // 任务由全局 store 接管，按钮就地显示状态
    await handleTask(task, options.kind)
  }

  /** 未运行则发起，运行中则停止 */
  function onActionClick() {
    if (!running.value) {
      void start()
      return
    }
    trackEvent('task:stop', { kind: options.kind })
    stopTaskByLiveId(options.kind, options.liveId())
    ElMessage({ message: options.kind === 'record' ? '已结束录制' : '已停止下载', type: 'success' })
  }

  return { running, onActionClick }
}

export default useMediaDownload
