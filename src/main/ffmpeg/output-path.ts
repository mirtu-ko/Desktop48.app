/**
 * 输出文件路径的纯函数集合。exists 以参数注入，脱离文件系统即可单测。
 */

/**
 * 返回不与现有文件冲突的输出路径：目标不存在原样返回，冲突则追加 " (n)"（从 2 起）直到可用。
 * 「同一任务重启允许覆盖自己」由调用方判断——那需要任务上下文，不属于本函数。
 */
export function nextAvailablePath(filePath: string, exists: (p: string) => boolean): string {
  if (!exists(filePath))
    return filePath
  const ext = filePath.match(/\.[^.\\/:*?"<>|]+$/)?.[0] ?? ''
  const stem = ext ? filePath.slice(0, -ext.length) : filePath
  let seq = 2
  while (exists(`${stem} (${seq})${ext}`))
    seq++
  return `${stem} (${seq})${ext}`
}
