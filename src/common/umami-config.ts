// Umami 埋点的构建期配置解析。
//
// 仓库不写死生产 Umami 配置：其他用户 fork 后默认构建不应把数据上报到上游服务器。
// 两个环境变量同时提供才启用；同时留空时整个遥测关闭。
export const UMAMI_SCRIPT_URL_KEY = 'VITE_UMAMI_SCRIPT_URL'
export const UMAMI_WEBSITE_ID_KEY = 'VITE_UMAMI_WEBSITE_ID'

export interface UmamiConfig {
  scriptUrl: string
  websiteId: string
}

/**
 * 解析构建期 Umami 配置。
 * - 两个变量都为空：返回 null（关闭遥测，不注入脚本、不发请求）
 * - 只提供其中一个：抛错，避免半配置状态下静默丢数据
 * - 脚本地址必须是合法的 http(s) URL
 */
export function resolveUmamiConfig(env: Record<string, string | undefined>): UmamiConfig | null {
  const scriptUrl = env[UMAMI_SCRIPT_URL_KEY]?.trim() ?? ''
  const websiteId = env[UMAMI_WEBSITE_ID_KEY]?.trim() ?? ''
  if (!scriptUrl && !websiteId)
    return null
  if (!scriptUrl || !websiteId)
    throw new Error(`Umami 配置不完整：${UMAMI_SCRIPT_URL_KEY} 与 ${UMAMI_WEBSITE_ID_KEY} 必须同时设置或同时留空`)

  let parsed: URL
  try {
    parsed = new URL(scriptUrl)
  }
  catch {
    throw new Error(`Umami 脚本地址不是合法 URL：${scriptUrl}`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    throw new Error(`Umami 脚本地址必须是 http(s) URL：${scriptUrl}`)
  return { scriptUrl, websiteId }
}
