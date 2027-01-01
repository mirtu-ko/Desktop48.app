/**
 * Desktop48 自有服务域名与入口地址（唯一来源，主进程与渲染层共用）。
 *
 * 域名职责：
 * - `48.v2ing.com`：产品官网、问题反馈（页面 + `/api/feedback`）、远程紧急开关（`/api/remote-config`）。
 * - `dl.v2ing.com`：安装包与更新清单镜像（`latest.json`、`latest*.yml`、各平台安装包）。
 *
 * 变更约束（改域名时必读）：
 * - 跨仓同步：修改 `DOWNLOAD_MIRROR_ORIGIN` 时，必须同步更新 `Desktop48-site/src/index.js`（`MIRROR`）及发布镜像脚本 / CI 配置。
 * - 旧客户端兼容红线：已发版客户端把 `dl.v2ing.com` 写死在自动/手动更新链路中；切新镜像域时不可直接停服旧域名，需保留同步或 301 重定向过渡，否则存量用户将无法收到更新。
 *
 * 边界：
 * - 第三方业务域（48.cn / snh48.com / bilibili.com / github.com 等）留在各自模块；
 * - Umami 统计域名继续走构建期环境变量 `VITE_UMAMI_*`（见 `common/umami-config.ts`）。
 */

/** 产品官网与 API 统一 origin */
export const SITE_ORIGIN = 'https://48.v2ing.com'

/** 安装包与更新清单镜像 origin */
export const DOWNLOAD_MIRROR_ORIGIN = 'https://dl.v2ing.com'

/** 官网首页 / 手动下载落地页 */
export const DOWNLOAD_PAGE_URL = `${SITE_ORIGIN}/`

/** 反馈公开回复页 */
export const FEEDBACK_REPLY_URL = `${SITE_ORIGIN}/feedback`

/** 问题反馈上报接口（显式标注 string，便于按空串开关端点而不触发恒真类型检查） */
export const FEEDBACK_API_URL: string = `${SITE_ORIGIN}/api/feedback`

/** 远程紧急开关配置接口 */
export const REMOTE_CONFIG_URL: string = `${SITE_ORIGIN}/api/remote-config`

/** 镜像站基址：安装包与 latest*.yml / latest.json 同源 */
export const MIRROR_BASE = DOWNLOAD_MIRROR_ORIGIN
