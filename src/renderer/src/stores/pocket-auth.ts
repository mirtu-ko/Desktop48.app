import type { PocketAccountEntry } from '@common/pocket-accounts'
import type { PocketAuthState, PocketCheckInResult, PocketVerifyResult } from '@preload/ipc-contract'
/**
 * 口袋48登录态共享实现（模块级单例，同 stores/member-flags.ts）。状态镜像自主进程 pocket48-auth.json：
 * token 只留在主进程，渲染层拿到的永远是脱敏登录态；登录态一律经 applyAuthState 写入。
 */
import { pocketAccountKey } from '@common/pocket-accounts'
import { clearSmallRoomUnlocks } from '@renderer/utils/small-room-unlock'
import { ElMessage } from 'element-plus'
import { ref } from 'vue'

export { pocketAccountKey }

const LOGGED_OUT: PocketAuthState = {
  accountId: '',
  loggedIn: false,
  nickname: '',
  avatar: '',
  userId: '',
  mobileMasked: '',
  plainFallback: false,
  savedAt: 0,
}

/** 登录态快照；启动后由设置页 refresh 一次 */
export const pocketAuthState = ref<PocketAuthState>({ ...LOGGED_OUT })

/** 是否已拉取过一次（避免未初始化时直播页误判未登录） */
let initialized = false
/** 已保存账号列表是否已从主进程拉取过（独立于登录态初始化） */
let accountsInitialized = false
let authRevision = 0

/** 本地已保存的账号列表（多账号切换用） */
export const pocketAccounts = ref<PocketAccountEntry[]>([])

// 切换与凭证失效时同步各窗口
if (typeof window !== 'undefined') {
  window.mainAPI.pocketAuthExpired?.(() => applyAuthState({ ...LOGGED_OUT }))
  window.mainAPI.pocketAuthChanged?.(applyAuthState)
  window.mainAPI.pocketAccountsChanged?.((accounts) => {
    pocketAccounts.value = accounts
  })
}

function hasAccountListIpc(): boolean {
  return typeof window !== 'undefined'
    && typeof window.mainAPI?.pocketListAccounts === 'function'
}

/** 拉取本地已保存账号列表 */
export async function refreshPocketAccounts(): Promise<PocketAccountEntry[]> {
  accountsInitialized = true
  if (!hasAccountListIpc())
    return pocketAccounts.value
  try {
    pocketAccounts.value = await window.mainAPI.pocketListAccounts()
  }
  catch (error) {
    console.error('[pocket-auth] 读取已保存账号列表失败:', error)
  }
  return pocketAccounts.value
}

/**
 * 登录态唯一写入口。身份一变就作废小房间暗号的解锁态（utils/small-room-unlock.ts）：channelId 跨账号稳定，
 * 不清等于把上一个账号解锁过的小房间交给新账号——消息列表接口不带暗号，渲染层这道锁是唯一防线。
 */
function applyAuthState(next: PocketAuthState): void {
  if (pocketAccountKey(next) !== pocketAccountKey(pocketAuthState.value)) {
    authRevision++
    clearSmallRoomUnlocks()
  }
  initialized = true
  pocketAuthState.value = next
}

/** 拉取当前登录态（读本地凭证，无网络请求） */
export async function refreshPocketAuthState(): Promise<PocketAuthState> {
  const revision = authRevision
  try {
    const state = await window.mainAPI.pocketGetAuthState()
    if (revision === authRevision)
      applyAuthState(state)
  }
  catch (error) {
    console.error('[pocket-auth] 读取登录态失败:', error)
  }
  return pocketAuthState.value
}

/** 启动后首个调用方同步初始化；已初始化则复用内存镜像（不发 IPC） */
export function ensurePocketAuthState(): PocketAuthState {
  if (!initialized)
    void refreshPocketAuthState()
  if (!accountsInitialized)
    void refreshPocketAccounts()
  return pocketAuthState.value
}

/** 验证码登录；失败抛错给调用方 */
export async function loginBySmsCode(
  mobile: string,
  code: string,
  area?: string,
): Promise<PocketAuthState> {
  const state = await window.mainAPI.pocketLoginByCode(mobile, code, area)
  applyAuthState(state)
  return state
}

/** 密码登录；失败抛错给调用方 */
export async function loginByPassword(
  mobile: string,
  password: string,
): Promise<PocketAuthState> {
  const state = await window.mainAPI.pocketLoginByPassword(mobile, password)
  applyAuthState(state)
  return state
}

/** 丝瓜账号登录：主进程打开官方 OAuth 窗口拿 code；失败/取消抛错给调用方 */
export async function loginBySigua(): Promise<PocketAuthState> {
  const state = await window.mainAPI.pocketLoginBySigua()
  applyAuthState(state)
  return state
}

/** Token 粘贴登录；失败抛错给调用方 */
export async function loginByPastedToken(
  token: string,
  mobile = '',
): Promise<PocketAuthState> {
  const state = await window.mainAPI.pocketLoginByToken(token, mobile)
  applyAuthState(state)
  return state
}

/** 退出登录：只移除当前激活账号，其它已保存账号保留 */
export async function logoutPocket(): Promise<void> {
  await window.mainAPI.pocketLogout()
  applyAuthState({ ...LOGGED_OUT })
  await refreshPocketAccounts()
}

/** 切换到指定已保存账号（多账号切换） */
export async function switchPocketAccount(accountId: string): Promise<PocketAuthState> {
  const state = await window.mainAPI.pocketSwitchAccount(accountId)
  applyAuthState(state)
  await refreshPocketAccounts()
  return state
}

/** 切换为游客身份：当前账号保留在列表中，但不再处于登录态 */
export async function switchToGuest(): Promise<PocketAuthState> {
  const state = await window.mainAPI.pocketSwitchToGuest()
  applyAuthState(state)
  await refreshPocketAccounts()
  return state
}

/** 切换当前账号绑定的主号 / 小号（大小号切换，不产生新账号条目） */
export async function switchPocketLinkedAccount(userId: string): Promise<PocketAuthState> {
  const state = await window.mainAPI.pocketSwitchLinkedAccount(userId)
  applyAuthState(state)
  await refreshPocketAccounts()
  return state
}

/** 移除已保存账号；移除当前激活账号等同退出 */
export async function removePocketAccount(accountId: string): Promise<PocketAuthState> {
  const state = await window.mainAPI.pocketRemoveAccount(accountId)
  applyAuthState(state)
  await refreshPocketAccounts()
  return state
}

/** 验证登录是否有效：主进程真发 token 校验与 IM 凭据两个需登录接口；valid=false 时 message 里带原因 */
export function verifyPocketLogin(): Promise<PocketVerifyResult> {
  return window.mainAPI.pocketVerifyLogin()
}

/** 每日签到；奖励与重复签到提示由服务端给 */
export function checkInPocket(): Promise<PocketCheckInResult> {
  return window.mainAPI.pocketCheckIn()
}

/** 统一错误提示：剥掉 Electron IPC 的 `Error invoking remote method ...` 包装，签到类状态换成更自然的文案 */
export function pocketAuthErrorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  const ipcMatch = /^Error invoking remote method '[^']+': \w*Error: (.*)/s.exec(text)
  const message = (ipcMatch?.[1] ?? text.replace(/^Error:\s*/, '')).trim()
  if (message.includes('今日已领取') || message.includes('今日已签到'))
    return '今日已领取，明天再来'
  return message || '操作失败，请稍后重试'
}

/** 登录成功提示（nickname 缺失时兜底通用文案） */
export function notifyLoginSuccess(state: PocketAuthState): void {
  ElMessage.success(state.nickname ? `欢迎，${state.nickname}` : '口袋48账号登录成功')
}
