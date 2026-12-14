/// <reference types="vite/client" />

/**
 * preload 与主进程同样由 Vite 构建：`import.meta.env.DEV` 是构建期常量（生产包恒为 false），
 * 供 `invokeIpc` 的开发期参数预检做门控（见 src/preload/index.ts）。
 */
