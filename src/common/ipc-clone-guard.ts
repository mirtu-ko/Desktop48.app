/**
 * 跨进程参数的可克隆性护栏（只给开发期用）。
 *
 * Electron 的 IPC 走结构化克隆：Vue 的 ref.value / reactive 值是 Proxy，克隆会抛
 * DataCloneError「An object could not be cloned.」——现场只剩一句与功能无关的英文，
 * 排查成本极高（房间回复曾因此 100% 发不出去，见 use-pocket-rooms 的 replyPayloadOf）。
 *
 * 这里不修数据，只在 invoke 前先试克隆一次，把错误换成「哪个通道、怎么改」。
 */

/** 试克隆参数：可克隆返回 null，否则返回带通道名的报错文案 */
export function describeUncloneableIpcArgs(channel: string, args: readonly unknown[]): string | null {
  // 没有 structuredClone 的运行时（受限沙箱 / 极旧环境）直接放行：护栏不能自己变成故障源
  if (typeof structuredClone !== 'function')
    return null
  try {
    structuredClone(args)
    return null
  }
  catch {
    return `[ipc] ${channel} 的参数无法结构化克隆：不要把 ref / reactive 的值直接传给 mainAPI`
      + '（Vue 响应式对象是 Proxy），先在调用方摊平成纯对象 / 数组'
  }
}
