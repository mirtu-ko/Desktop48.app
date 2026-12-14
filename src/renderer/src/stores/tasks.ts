/**
 * ⚠️ 全局单例 store（不是组件私有状态）：任何页面调 useTasksStore() 拿到的都是同一份任务列表，
 * **不随任何组件卸载而销毁**。本文件只管「响应式 + 列表 + 用户提示」——启动 / 恢复 / 停止 / 打开目录
 * 在 services/task-runtime.ts，那里是纯普通对象操作，不依赖 Vue。
 */

import type { TaskSnapshot } from '@preload/ipc-contract'
import type { TaskPayload } from '@renderer/services/task-payload'
import type { TaskChannelAdapter, TaskState } from '@renderer/services/task-runtime'
import type { Ref } from 'vue'
import { createTaskState, decideTaskMerge, openSaveDirectory, restoreTask, startTask, stopTask } from '@renderer/services/task-runtime'
import { debugLog } from '@renderer/utils/debug'
import { ElMessage } from 'element-plus'
import { reactive, ref } from 'vue'

export type TaskKind = 'download' | 'record'

interface TaskKindConfig {
  channels: TaskChannelAdapter
  /** 主进程「任务已登记」广播：其它窗口据此把任务补进本地镜像列表 */
  started: (_callback: (_snapshot: TaskSnapshot) => void) => () => void
  /** 主进程续录前索要该 liveId 的最新源地址（广播）；本窗口持有会话时回填 */
  needUrl: (_callback: (_liveId: string) => void) => () => void
  supplyUrl: (_liveId: string, _url: string) => Promise<void>
  list: Ref<TaskState[]>
  listApi: () => Promise<TaskSnapshot[]>
  removeApi: (_liveId: string) => Promise<void>
  runningMessage: string
  startMessage: string
  restartMessage: string
  /** 任务完成提示文案（正常结束；手动停止与出错不提示，另有状态展示） */
  endMessage: string
  logTag: string
}

// 任务通道双向：invoke 发起任务，主进程经 ipcRenderer.on 回推状态。
// store 是单个渲染进程内的单例；独立播放窗是另一个进程，每个窗口各自 installTasks()
// 镜像主进程注册表，由广播事件保持同步。
const downloadTasks = ref<TaskState[]>([])
const recordTasks = ref<TaskState[]>([])

// 下载/录制两类任务的差异配置：处理骨架完全一致
const taskConfigs: Record<TaskKind, TaskKindConfig> = {
  download: {
    channels: {
      start: window.mainAPI.downloadTaskStart,
      progress: window.mainAPI.downloadTaskProgress,
      end: window.mainAPI.downloadTaskEnd,
      error: window.mainAPI.downloadTaskError,
      stop: window.mainAPI.downloadTaskStop,
    },
    list: downloadTasks,
    started: window.mainAPI.downloadTaskStarted,
    needUrl: window.mainAPI.downloadTaskNeedUrl,
    supplyUrl: window.mainAPI.downloadTaskSupplyUrl,
    listApi: () => window.mainAPI.downloadTaskList(),
    removeApi: liveId => window.mainAPI.downloadTaskRemove(liveId),
    runningMessage: '该回放正在下载',
    startMessage: '下载开始',
    restartMessage: '下载已重新开始，原任务将被覆盖',
    endMessage: '下载完成',
    logTag: 'download',
  },
  record: {
    channels: {
      start: window.mainAPI.recordTaskStart,
      progress: window.mainAPI.recordTaskProgress,
      end: window.mainAPI.recordTaskEnd,
      error: window.mainAPI.recordTaskError,
      stop: window.mainAPI.recordTaskStop,
    },
    list: recordTasks,
    started: window.mainAPI.recordTaskStarted,
    needUrl: window.mainAPI.recordTaskNeedUrl,
    supplyUrl: window.mainAPI.recordTaskSupplyUrl,
    listApi: () => window.mainAPI.recordTaskList(),
    removeApi: liveId => window.mainAPI.recordTaskRemove(liveId),
    runningMessage: '该直播正在录制',
    startMessage: '录制开始',
    restartMessage: '录制已重新开始，原任务将被覆盖',
    endMessage: '录制完成',
    logTag: 'record',
  },
}

/** 新建任务：放进 reactive 即成响应式；之后 status/filePath 的每次赋值都会自动刷新卡片与播放器按钮 */
function newTask(payload: TaskPayload): TaskState {
  return reactive(createTaskState(payload))
}

/** 任务正常完成的提示：带文件名，多任务并行时能区分是哪一个完成 */
function onTaskEnd(config: TaskKindConfig) {
  return (task: TaskState) => ElMessage({ message: `${task.filename} ${config.endMessage}`, type: 'success' })
}

/**
 * Electron invoke 的失败包成 `Error invoking remote method 'xxx': Error: ...`，这里剥掉包装只给业务原因。
 */
function extractIpcErrorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  const match = /Error invoking remote method '[^']+': Error: (.*)/s.exec(text)
  return match?.[1] ?? text.replace(/^Error:\s*/, '')
}

/** 常见启动失败映射成可操作文案；未知错误保留主进程原因 */
function startTaskErrorMessage(error: unknown): string {
  const message = extractIpcErrorMessage(error)
  if (message.includes('保存目录为空') || message.includes('保存目录不存在'))
    return '下载目录不存在或已被移动，请到「设置」重新选择下载目录。'
  if (message.includes('ffmpeg 目录不存在') || message.includes('ffmpeg 二进制文件不存在') || message.includes('ffmpeg 不存在'))
    return 'FFmpeg 目录不可用，请到「设置」重新下载或选择 FFmpeg 目录。'
  return message
}

/**
 * 入列 + 启动 + 提示。先同步入列再异步启动：handleTask 的查重依赖列表，等 start
 * （多次串行 IPC，数百毫秒）返回再入列的话，窗口期的重复触发会查不到任务、创建同 liveId 的重复任务。
 */
async function launchTask(task: TaskState, config: TaskKindConfig, message: string) {
  const existedBefore = config.list.value.includes(task)
  if (!existedBefore)
    config.list.value.push(task)
  try {
    await startTask(task, config.channels, config.logTag, onTaskEnd(config))
    ElMessage({ message, type: 'success' })
  }
  catch (error) {
    // 新任务启动失败则移除占位（否则留下永不运行的卡片）；重启路径的任务本就在列表里，维持原状
    if (!existedBefore) {
      const index = config.list.value.indexOf(task)
      if (index !== -1)
        config.list.value.splice(index, 1)
    }
    console.error(`[stores/tasks] ${config.logTag} task start failed`, error)
    ElMessage({ message: startTaskErrorMessage(error), type: 'error' })
  }
}

async function handleTask(payload: TaskPayload, kind: TaskKind) {
  const config = taskConfigs[kind]
  const exists = config.list.value.find(item => item.liveId === payload.liveId)
  if (exists) {
    // starting 也算进行中：启动要多次 IPC 往返（录制还先拉详情），此窗口内重复点击若走「重启」分支
    // 会拉起第二个写同一文件的 ffmpeg
    if (exists.status !== 'finished') {
      debugLog('tasks', kind, payload.liveId, `任务状态为 ${exists.status}，忽略本次发起`)
      ElMessage({ message: exists.status === 'starting' ? '任务正在启动，请稍候' : config.runningMessage, type: 'warning' })
      return
    }
    // 任务已结束：按最新参数重启（覆盖原文件）
    debugLog('tasks', kind, payload.liveId, '重启已结束任务（覆盖原文件）:', payload.filename)
    exists.url = payload.url
    exists.filename = payload.filename
    await launchTask(exists, config, config.restartMessage)
    return
  }
  debugLog('tasks', kind, payload.liveId, '发起新任务:', payload.filename)
  await launchTask(newTask(payload), config, config.startMessage)
}

/**
 * 移除任务卡片并同步删除主进程快照（否则刷新后任务会再次出现）。先删快照再改本地列表：
 * 反过来做的话，后端失败时卡片已消失、刷新后又会回来。
 * ⚠️ 删除不广播（TaskEventMap 无 Removed 通道），目前只有主窗口能删除；将来若在播放窗
 * 也加删除入口，必须先补 Removed 广播，否则两窗镜像会分叉。
 */
async function removeTask(task: TaskState, kind: TaskKind) {
  const config = taskConfigs[kind]
  try {
    await config.removeApi(task.liveId)
  }
  catch (error) {
    console.error('[tasks] 删除任务失败', task.liveId, error)
    ElMessage.error('删除任务失败，请稍后重试')
    return
  }
  const index = config.list.value.findIndex(item => item.liveId === task.liveId)
  if (index !== -1)
    config.list.value.splice(index, 1)
}

/**
 * 把「任务已登记」快照并入本地列表（判据见 task-runtime.ts 的 decideTaskMerge）。
 * 镜像不挂完成提示：只由发起窗口给，避免两窗各弹一次。
 */
function mergeStartedTask(snapshot: TaskSnapshot, config: TaskKindConfig) {
  const decision = decideTaskMerge(config.list.value, snapshot)
  if (decision.action === 'skip')
    return

  if (decision.action === 'resync') {
    restoreTask(decision.existing, snapshot, config.channels, config.logTag)
    return
  }

  const task = newTask({ url: snapshot.url, filename: snapshot.filename, liveId: snapshot.liveId })
  restoreTask(task, snapshot, config.channels, config.logTag)
  config.list.value.push(task)
  debugLog('tasks', `并入其它窗口发起的 ${config.logTag} 任务:`, snapshot.liveId)
}

/**
 * 从主进程快照恢复列表：刷新不会清空主进程实际运行的 ffmpeg，状态仍以主进程为准；silent 供播放窗静默镜像。
 */
async function restoreTasks(kind: TaskKind, silent: boolean) {
  const config = taskConfigs[kind]
  const snapshots = await config.listApi()
  debugLog('tasks', `从主进程恢复 ${kind} 任务快照: ${snapshots.length} 个`)
  for (const snapshot of snapshots) {
    // 已有同 liveId 任务则跳过，避免重复卡片
    if (config.list.value.some(item => item.liveId === snapshot.liveId))
      continue
    const task = newTask({ url: snapshot.url, filename: snapshot.filename, liveId: snapshot.liveId })
    restoreTask(task, snapshot, config.channels, config.logTag, silent ? undefined : onTaskEnd(config))
    config.list.value.push(task)
  }
}

/** 该直播/回放的任务状态（没有任务时为 undefined）：按钮要区分「启动中」与「运行中」 */
function getTaskStatus(kind: TaskKind, liveId: string): TaskState['status'] | undefined {
  return taskConfigs[kind].list.value.find(task => task.liveId === liveId)?.status
}

/** 按 liveId 停止任务：下载页卡片与播放器按钮共用；优先走列表任务对象，状态与卡片同一份真相 */
function stopTaskByLiveId(kind: TaskKind, liveId: string) {
  const config = taskConfigs[kind]
  const task = config.list.value.find(item => item.liveId === liveId)
  if (task) {
    stopTask(task, config.channels, config.logTag)
    return
  }
  // 快照未恢复等情况下本地没有任务对象，退回 IPC 保证停止指令送达主进程
  config.channels.stop(liveId)
}

/**
 * 最新源地址解析器：持有该直播会话的播放器（useMediaDownload）按 liveId 注册。
 * 主进程续录前广播索要，命中即回填——直播的 RTMP 地址随推流轮换，旧地址多半拉不到流。
 */
const urlResolvers = new Map<string, () => Promise<string | null>>()

/** 注册解析器，返回注销函数（组件卸载时调用；同 key 后注册的覆盖先注册的） */
export function registerTaskUrlResolver(kind: TaskKind, liveId: string, resolver: () => Promise<string | null>): () => void {
  const key = `${kind}:${liveId}`
  urlResolvers.set(key, resolver)
  return () => {
    if (urlResolvers.get(key) === resolver)
      urlResolvers.delete(key)
  }
}

let restored = false
let installed = false

/** 首次调用时从主进程恢复一次快照（幂等） */
async function ensureRestored(silent: boolean) {
  if (restored)
    return
  restored = true
  await Promise.all([restoreTasks('download', silent), restoreTasks('record', silent)])
}

/** 应用级安装：订阅任务事件并恢复快照，每个窗口都要调用；silent 模式只镜像不弹提示 */
export function installTasks(options: { silent?: boolean } = {}) {
  if (installed)
    return
  installed = true
  // 订阅「任务已登记」广播：其它窗口发起的任务补进本窗口
  for (const config of Object.values(taskConfigs))
    config.started(snapshot => mergeStartedTask(snapshot, config))
  // 订阅「索要最新源地址」广播：只有持有该直播会话的窗口能回答，拿不到就不回填（主进程超时后退回原地址）
  for (const [kind, config] of Object.entries(taskConfigs) as [TaskKind, TaskKindConfig][]) {
    config.needUrl((liveId) => {
      const resolver = urlResolvers.get(`${kind}:${liveId}`)
      if (!resolver)
        return
      void resolver()
        // null = 暂时拿不到（等主进程超时后回退旧地址）；'' = 直播已结束，要回填让主进程收尾
        .then(url => url === null ? undefined : config.supplyUrl(liveId, url))
        .catch(error => console.error(`[tasks] 回填 ${kind} 最新源地址失败`, liveId, error))
    })
  }
  // 应用启动即恢复一次：播放器可能在下载页从未挂载时进入，也要能显示「录制中」并能停止
  void ensureRestored(options.silent ?? false).catch((error: any) => {
    console.error('[stores/tasks] 恢复任务列表失败:', error)
  })
}

/** 任务 store：下载 / 录制任务的状态与操作（模块级单例） */
export function useTasksStore() {
  return {
    downloadTasks,
    recordTasks,
    handleTask,
    removeTask,
    getTaskStatus,
    stopTaskByLiveId,
    /** 打开保存目录；task-runtime 保持无 UI 依赖，失败提示由这里注入 */
    openSaveDirectory: (task: TaskState) => openSaveDirectory(task, () => {
      ElMessage.error('无法打开保存目录，请检查目录是否存在')
    }),
  }
}

export type { TaskState }
export default useTasksStore
