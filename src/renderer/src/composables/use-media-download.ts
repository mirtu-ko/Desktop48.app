import type { TaskPayload } from '@renderer/services/task-payload'
import type { TaskKind } from '@renderer/stores/tasks'
import { decideMediaTaskClick } from '@renderer/services/task-runtime'
import useTasksStore, { registerTaskUrlResolver } from '@renderer/stores/tasks'
import Tools from '@renderer/utils/tools'
import { ElMessage } from 'element-plus'
import { computed, onScopeDispose, ref } from 'vue'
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
  /**
   * 源地址解析：null 表示暂时失败/拿不到（等主进程按无人应答处理）；
   * 空串表示直播已结束（续录时让主进程正常收尾，而不是继续录制回放或重试旧地址）。
   */
  getUrl: () => Promise<string | null>
}) {
  const { checkDownloadDirectory } = useDownloadGuard()
  const { handleTask, getTaskStatus, stopTaskByLiveId } = useTasksStore()

  // 主进程断流续录前会索要最新源地址：getUrl 本来就是「重新拉详情」，直接复用；播放器卸载即注销
  onScopeDispose(registerTaskUrlResolver(options.kind, options.liveId(), options.getUrl))

  const status = computed(() => getTaskStatus(options.kind, options.liveId()))
  /** 启动中 / 运行中都算在跑：按钮在启动窗口内就该亮起，而不是等主进程报告 running */
  const running = computed(() => status.value === 'starting' || status.value === 'running')

  /**
   * 启动流程（目录校验 → 取地址 → 下发 IPC）本身是异步窗口，期间 running 仍为 false：
   * 不禁用按钮的话，用户会以为没点上再点一次
   */
  const startBusy = ref(false)
  const busy = computed(() => startBusy.value)
  /** 启动/停止刚完成后的宽限期（防双击）：见 decideMediaTaskClick */
  let startedAt = 0
  let stoppedAt = 0

  async function start() {
    if (startBusy.value)
      return
    startBusy.value = true
    try {
      await runStart()
    }
    finally {
      startBusy.value = false
      startedAt = Date.now()
    }
  }

  async function runStart() {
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
    const action = decideMediaTaskClick({
      running: running.value,
      busy: startBusy.value,
      now: Date.now(),
      startedAt,
      stoppedAt,
    })
    if (action === 'start') {
      void start()
      return
    }
    if (action === 'ignore')
      return
    trackEvent('task:stop', { kind: options.kind })
    stopTaskByLiveId(options.kind, options.liveId())
    stoppedAt = Date.now()
    ElMessage({ message: options.kind === 'record' ? '已结束录制' : '已停止下载', type: 'success' })
  }

  return { running, busy, onActionClick }
}

export default useMediaDownload
