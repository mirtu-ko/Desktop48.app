/// <reference types="vite/client" />

interface Window {
  /** 仅开发模式由 preload 注入的调试桥（生产构建不存在） */
  __desktop48Dev?: {
    pocketTokenShortcut: string
    copyPocketToken: () => Promise<{ ok: boolean, reason?: string }>
  }
}
