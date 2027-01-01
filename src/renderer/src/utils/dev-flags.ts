import { ref } from 'vue'

/**
 * 渲染层开发调试开关（仅开发模式生效，状态保存在 localStorage）。
 * 设置页「开发」分组读写这里；业务代码只通过 isDev* 函数门控，不直接访问 localStorage。
 */
export interface DevFlags {
  /** 进入房间 / 切换消息范围时输出完整消息列表（兼容原 VITE_ROOM_MESSAGE_DUMP=1） */
  roomMessageDump: boolean
  /** 主进程房间协议、频道详情与枚举明细 */
  roomTrace: boolean
  /** 房间页 / 直播播放器 / 弹幕链每 5s 输出 [PERF] 采样日志 */
  perfSampler: boolean
  /** 口袋聊天室 13/7 原始报文落盘抓包（主进程写入临时目录） */
  pocketDanmakuCapture: boolean
  /** 小房间 QChat 历史只读预览：门禁未通过时拉 24/16 历史消息，仅看不能写 */
  smallRoomQChatPreview: boolean
}

const STORAGE_KEY = 'desktop48:dev-flags:v1'

function storage(): Storage | null {
  if (!import.meta.env.DEV || typeof window === 'undefined')
    return null
  try {
    return window.localStorage
  }
  catch {
    return null
  }
}

function parseStored(raw: string | null): Partial<DevFlags> {
  try {
    const parsed: unknown = JSON.parse(raw || 'null')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {}
    const value = parsed as Record<string, unknown>
    return {
      roomMessageDump: typeof value.roomMessageDump === 'boolean' ? value.roomMessageDump : undefined,
      roomTrace: typeof value.roomTrace === 'boolean' ? value.roomTrace : undefined,
      perfSampler: typeof value.perfSampler === 'boolean' ? value.perfSampler : undefined,
      pocketDanmakuCapture: typeof value.pocketDanmakuCapture === 'boolean' ? value.pocketDanmakuCapture : undefined,
      smallRoomQChatPreview: typeof value.smallRoomQChatPreview === 'boolean' ? value.smallRoomQChatPreview : undefined,
    }
  }
  catch {
    return {}
  }
}

function readStored(): Partial<DevFlags> {
  const store = storage()
  if (!store)
    return {}
  return parseStored(store.getItem(STORAGE_KEY))
}

const stored = readStored()
let storedRoomTrace = stored.roomTrace
let hasStoredPocketDanmakuCapture = stored.pocketDanmakuCapture !== undefined

/** 模块级响应式状态：设置页切换后，主窗口内已挂载的页面/播放器立即生效 */
export const devFlags = {
  roomMessageDump: ref(stored.roomMessageDump ?? import.meta.env.VITE_ROOM_MESSAGE_DUMP === '1'),
  roomTrace: ref(storedRoomTrace ?? false),
  perfSampler: ref(stored.perfSampler ?? true),
  pocketDanmakuCapture: ref(stored.pocketDanmakuCapture ?? false),
  smallRoomQChatPreview: ref(stored.smallRoomQChatPreview ?? false),
}

const listeners = new Set<(flags: DevFlags) => void>()

function persist(): void {
  const store = storage()
  if (!store)
    return
  try {
    store.setItem(STORAGE_KEY, JSON.stringify({
      roomMessageDump: devFlags.roomMessageDump.value,
      // 环境变量只作用于当前启动，不因切换其他选项而写入偏好。
      roomTrace: storedRoomTrace,
      perfSampler: devFlags.perfSampler.value,
      pocketDanmakuCapture: devFlags.pocketDanmakuCapture.value,
      smallRoomQChatPreview: devFlags.smallRoomQChatPreview.value,
    }))
  }
  catch {
    // 隐私模式 / 存储不可用：开关仅在当前会话内存态生效
  }
}

function notify(): void {
  const snapshot: DevFlags = {
    roomMessageDump: devFlags.roomMessageDump.value,
    roomTrace: devFlags.roomTrace.value,
    perfSampler: devFlags.perfSampler.value,
    pocketDanmakuCapture: devFlags.pocketDanmakuCapture.value,
    smallRoomQChatPreview: devFlags.smallRoomQChatPreview.value,
  }
  for (const listener of [...listeners])
    listener(snapshot)
}

/** 订阅开关变化（供性能采样等非组件模块即时启停）；返回取消函数 */
export function onDevFlagsChange(listener: (flags: DevFlags) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function setDevRoomMessageDump(enabled: boolean): void {
  devFlags.roomMessageDump.value = enabled
  persist()
  notify()
}

export const roomTraceSyncing = ref(false)

/** 仅在主窗口启动和用户操作时同步，主进程确认后才更新显示和本机偏好。 */
export async function syncDevRoomTrace(enabled?: boolean): Promise<void> {
  if (!import.meta.env.DEV || !window.__desktop48Dev?.roomTrace)
    throw new Error('房间日志调试桥未就绪')
  if (roomTraceSyncing.value)
    return
  roomTraceSyncing.value = true
  try {
    const active = await window.__desktop48Dev.roomTrace(enabled ?? storedRoomTrace)
    devFlags.roomTrace.value = active
    if (enabled !== undefined) {
      storedRoomTrace = active
      persist()
      notify()
    }
  }
  finally {
    roomTraceSyncing.value = false
  }
}

export function setDevPerfSampler(enabled: boolean): void {
  devFlags.perfSampler.value = enabled
  persist()
  notify()
}

export function isDevRoomMessageDumpEnabled(): boolean {
  return import.meta.env.DEV && devFlags.roomMessageDump.value
}

export function setDevPocketDanmakuCapture(enabled: boolean): void {
  devFlags.pocketDanmakuCapture.value = enabled
  hasStoredPocketDanmakuCapture = true
  persist()
  notify()
}

/** 设置页初始化时区分「用户保存过开关」与「主进程环境变量初始值」，避免默认值覆盖 POCKET_DANMAKU_CAPTURE=1 */
export function hasStoredDevPocketDanmakuCapture(): boolean {
  return hasStoredPocketDanmakuCapture
}

export function isDevPerfSamplerEnabled(): boolean {
  return import.meta.env.DEV && devFlags.perfSampler.value
}

export function isDevPocketDanmakuCaptureEnabled(): boolean {
  return import.meta.env.DEV && devFlags.pocketDanmakuCapture.value
}

export function setDevSmallRoomQChatPreview(enabled: boolean): void {
  devFlags.smallRoomQChatPreview.value = enabled
  persist()
  notify()
}

/** 小房间 QChat 只读预览开关：仅开发模式且默认关闭，生产构建恒为 false */
export function isDevSmallRoomQChatPreviewEnabled(): boolean {
  return import.meta.env.DEV && devFlags.smallRoomQChatPreview.value
}

/** 其他窗口（如独立播放窗）写入 localStorage 后，同步本窗口内存态并通知采样器等订阅者 */
function onStorage(event: StorageEvent): void {
  if (event.key !== STORAGE_KEY)
    return
  const next = parseStored(event.newValue)
  devFlags.roomMessageDump.value = next.roomMessageDump ?? import.meta.env.VITE_ROOM_MESSAGE_DUMP === '1'
  storedRoomTrace = next.roomTrace
  if (next.roomTrace !== undefined)
    devFlags.roomTrace.value = next.roomTrace
  devFlags.perfSampler.value = next.perfSampler ?? true
  devFlags.pocketDanmakuCapture.value = next.pocketDanmakuCapture ?? false
  devFlags.smallRoomQChatPreview.value = next.smallRoomQChatPreview ?? false
  hasStoredPocketDanmakuCapture = next.pocketDanmakuCapture !== undefined
  notify()
}

if (import.meta.env.DEV && typeof window !== 'undefined' && typeof window.addEventListener === 'function')
  window.addEventListener('storage', onStorage)
