/**
 * 房间消息接口的「暂无权限访问」判定：主进程把业务 403 结构化成带 code 的 Error，
 * 经 Electron IPC 传递后只剩 message，因此渲染层与未读探测共用这份文案判据。
 */
export const ROOM_ACCESS_DENIED_CODE = 'ROOM_ACCESS_DENIED'

const ROOM_ACCESS_DENIED_RE = /暂无权限访问该频道|暂无权限|无权限|没有权限/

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
