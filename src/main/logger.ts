import { error, setVerboseEnabled } from '@common/log'
import { isDev } from './electron-platform'

// 主进程日志门控与崩溃兜底（emit 在 src/common/log.ts，仅 console，不落盘）：打包后 console
// 不可见，要看日志请以开发模式运行；加了 uncaughtException/unhandledRejection
// handler 后进程不会闪退，只记录并继续跑——宁可带伤跑也不要丢现场

setVerboseEnabled(isDev)

process.on('uncaughtException', (err) => {
  error('[logger] uncaughtException:', err)
})

process.on('unhandledRejection', (reason) => {
  error('[logger] unhandledRejection:', reason)
})

export { debug, error, isVerboseEnabled, log, perfLog, warn } from '@common/log'
