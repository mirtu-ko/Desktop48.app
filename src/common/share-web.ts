/**
 * 口袋 H5 网页分享（SHARE_WEB）的打开规则与 dsbridge 载荷。
 *
 * 官方 H5 页面（h5.48.cn）在 App 内通过 dsbridge 的 `snhAppInfo` / `snhUserInfo` 取 token 与设备信息，
 * 直接丢系统浏览器会没有 token（服务端报「token解密失败」）。只有受信任的口袋 H5 域名才注入桥接，
 * 其余外链仍交给系统浏览器。
 */

/** 允许在应用内分享窗里注入口袋桥接的 H5 域名（https） */
const POCKET_SHARE_WEB_HOSTS = new Set(['h5.48.cn'])

/** 是否受信任的口袋网页分享地址（仅 https + 白名单域名） */
export function isPocketShareWebUrl(raw: string): boolean {
  if (typeof raw !== 'string' || !raw.trim())
    return false
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && POCKET_SHARE_WEB_HOSTS.has(url.hostname)
  }
  catch {
    return false
  }
}

/** 是否 http(s) 外链：非受信任分享域名交给系统浏览器前只放行这两种协议 */
export function isHttpWebUrl(raw: string): boolean {
  return /^https?:\/\//i.test(String(raw || '').trim())
}

export interface PocketShareBridgeProfile {
  userId: string
  nickname: string
  avatar: string
}

export interface PocketShareBridgePayload {
  /** 供 H5 `snhAppInfo` 使用的客户端身份（与主进程 App 档同源） */
  appInfo: Record<string, unknown>
  /** 供 H5 `snhUserInfo` 使用的当前账号信息与 token */
  userInfo: {
    token: string
    userInfo: {
      userId: string
      nickname: string
      nickName: string
      avatar: string
      roleId: number
      bigSmallInfo: {
        bigUserInfo: {
          userId: string
          nickname: string
          avatar: string
        }
      }
    }
  }
}

/** 组装注入给 H5 的 snhAppInfo / snhUserInfo 数据；token 只经 preload 交给受信任页面 */
export function buildPocketShareBridgePayload(
  profile: PocketShareBridgeProfile,
  token: string,
  appInfo: Record<string, unknown>,
): PocketShareBridgePayload {
  const userId = String(profile.userId || '')
  const nickname = String(profile.nickname || '')
  const avatar = String(profile.avatar || '')
  return {
    appInfo: { ...appInfo, os: 'android' },
    userInfo: {
      token: String(token || ''),
      userInfo: {
        userId,
        nickname,
        nickName: nickname,
        avatar,
        roleId: 1,
        bigSmallInfo: {
          bigUserInfo: { userId, nickname, avatar },
        },
      },
    },
  }
}
