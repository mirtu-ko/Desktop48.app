/**
 * 丝瓜账号登录的桥接协议解析。
 *
 * 官方 H5 登录页（user.48.cn）登录成功后通过 dsbridge 调：
 * `dsBridge.call("snhSiguaLoginParams", { code, validationType: "sgLogin" })`。
 * `dsbridge.js` 会把参数包成 `{ data: args }` 再 JSON.stringify；这里同时兼容未包装的 `{ code }`。
 */

export const SIGUA_LOGIN_BRIDGE_METHOD = 'snhSiguaLoginParams'

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : null
}

/** 从 bridge 方法名 + 参数 JSON 中取一次性 OAuth code；非登录方法 / 非法 JSON / 缺 code 均返回空串 */
export function extractSiguaCode(method: string, argsJson: string): string {
  if (method !== SIGUA_LOGIN_BRIDGE_METHOD)
    return ''
  let parsed: unknown
  try {
    parsed = JSON.parse(argsJson)
  }
  catch {
    return ''
  }
  const payload = asRecord(parsed)
  if (!payload)
    return ''
  const data = asRecord(payload.data) ?? payload
  const code = data.code
  return typeof code === 'string' ? code.trim() : ''
}
