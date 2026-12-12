/** 未知值是否为普通对象（排除 null 与数组）。主/渲染进程共用，勿在本地重写。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
