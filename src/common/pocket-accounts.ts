export interface PocketLinkedAccount {
  userId: string
  nickname: string
  avatar: string
  isPrimary: boolean
}

export interface PocketAccountList {
  activeUserId: string
  accounts: PocketLinkedAccount[]
}

/** 本地已保存的口袋48账号（多账号切换列表用，不含 token） */
export interface PocketAccountEntry {
  id: string
  nickname: string
  avatar: string
  userId: string
  mobileMasked: string
  /** true = 平台无加密能力，该账号 token 以明文落盘 */
  plainFallback: boolean
  /** true = token 已失效，仅保留资料，点击需重新登录 */
  expired: boolean
  lastUsedAt: number
  /** 当前激活账号 */
  active: boolean
}

/** 旧凭证可能没有 userId，保留脱敏资料作为兜底。 */
export function pocketAccountKey(state: { loggedIn: boolean, userId: string, mobileMasked: string, nickname: string, savedAt: number, accountId?: string }): string {
  const identity = state.userId || `${state.mobileMasked}|${state.nickname}`
  return state.accountId
    ? `${state.accountId}|${state.loggedIn}|${identity}|${state.savedAt}`
    : `${state.loggedIn}|${identity}|${state.savedAt}`
}
