/**
 * 房间消息接口的「暂无权限访问」判定：主进程把业务 403 结构化成带 code 的 Error，
 * 经 Electron IPC 传递后只剩 message，因此渲染层与未读探测共用这份文案判据。
 */
export const ROOM_ACCESS_DENIED_CODE = 'ROOM_ACCESS_DENIED'

/** 权限已被更新，旧回包不能再参与授权、失败计数或冷却。 */
export class RoomAccessChangedError extends Error {
  constructor() {
    super('房间访问状态已变更，请重试')
  }
}

const ROOM_ACCESS_DENIED_RE = /暂无权限访问该频道|暂无权限|无权限|没有权限/

export function isRoomRateLimited(error: unknown): boolean {
  return (error as { httpStatus?: number })?.httpStatus === 429 || /HTTP 429\b/.test(String(error))
}

export function isTemporaryRoomFailure(error: unknown): boolean {
  const failure = error as { httpStatus?: number, networkError?: boolean }
  const status = failure?.httpStatus
  return failure?.networkError === true || isRoomRateLimited(error) || status === 408 || (status !== undefined && status >= 500)
    || /HTTP (?:408|5\d\d)\b|请求超时|网络错误|net::ERR_/.test(String(error))
}

export function isRoomAccessDeniedMessage(message: unknown): boolean {
  return typeof message === 'string' && ROOM_ACCESS_DENIED_RE.test(message)
}

export function isRoomAccessDeniedError(error: unknown): boolean {
  if (typeof error === 'string')
    return isRoomAccessDeniedMessage(error)
  if (!error || typeof error !== 'object')
    return false
  const candidate = error as { code?: unknown, message?: unknown }
  return candidate.code === ROOM_ACCESS_DENIED_CODE || isRoomAccessDeniedMessage(candidate.message)
}
