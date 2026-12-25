import { ref } from 'vue'

/**
 * 渲染层开发调试开关（仅开发模式生效，状态保存在 localStorage）。
 * 设置页「开发」分组读写这里；业务代码只通过 isDev* 函数门控，不直接访问 localStorage。
 */
export interface DevFlags {
  /** 进入房间 / 切换消息范围时输出完整消息列表（兼容原 VITE_ROOM_MESSAGE_DUMP=1） */
  roomMessageDump: boolean
  /** 房间页 / 直播播放器 / 弹幕链每 5s 输出 [PERF] 采样日志 */
  perfSampler: boolean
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

function readStored(): Partial<DevFlags> {
  const store = storage()
  if (!store)
    return {}
  try {
    const parsed: unknown = JSON.parse(store.getItem(STORAGE_KEY) || 'null')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {}
    const value = parsed as Record<string, unknown>
    return {
      roomMessageDump: typeof value.roomMessageDump === 'boolean' ? value.roomMessageDump : undefined,
      perfSampler: typeof value.perfSampler === 'boolean' ? value.perfSampler : undefined,
    }
  }
  catch {
    return {}
  }
}

const stored = readStored()

/** 模块级响应式状态：设置页切换后，主窗口内已挂载的页面/播放器立即生效 */
export const devFlags = {
  roomMessageDump: ref(stored.roomMessageDump ?? import.meta.env.VITE_ROOM_MESSAGE_DUMP === '1'),
  perfSampler: ref(stored.perfSampler ?? true),
}

interface DevFlagsSnapshot {
  roomMessageDump: boolean
  perfSampler: boolean
}

const listeners = new Set<(flags: DevFlagsSnapshot) => void>()

function persist(): void {
  const store = storage()
  if (!store)
    return
  try {
    store.setItem(STORAGE_KEY, JSON.stringify({
      roomMessageDump: devFlags.roomMessageDump.value,
      perfSampler: devFlags.perfSampler.value,
    }))
  }
  catch {
    // 隐私模式 / 存储不可用：开关仅在当前会话内存态生效
  }
}

function notify(): void {
  const snapshot: DevFlagsSnapshot = {
    roomMessageDump: devFlags.roomMessageDump.value,
    perfSampler: devFlags.perfSampler.value,
  }
  for (const listener of [...listeners])
    listener(snapshot)
}

/** 订阅开关变化（供性能采样等非组件模块即时启停）；返回取消函数 */
export function onDevFlagsChange(listener: (flags: DevFlagsSnapshot) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function setDevRoomMessageDump(enabled: boolean): void {
  devFlags.roomMessageDump.value = enabled
  persist()
  notify()
}

export function setDevPerfSampler(enabled: boolean): void {
  devFlags.perfSampler.value = enabled
  persist()
  notify()
}

export function isDevRoomMessageDumpEnabled(): boolean {
  return import.meta.env.DEV && devFlags.roomMessageDump.value
}

export function isDevPerfSamplerEnabled(): boolean {
  return import.meta.env.DEV && devFlags.perfSampler.value
}
