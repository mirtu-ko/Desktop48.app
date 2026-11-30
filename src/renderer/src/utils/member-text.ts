import type { MemberDetail } from '@renderer/utils/member-merge'

/** 成员自由文本字段的解析（纯函数，可脱离 Electron 单测）。解析口径收在这里，页面与详情抽屉共用 */

/** 特长 / 兴趣爱好的分隔符：中英文逗号、顿号、分号、斜杠、竖线都出现过 */
const TAG_SPLIT_REGEX = /[,，、;；/|]+/

/** 经历字段的换行标记：接口用 <br> / <br/> 分行 */
const EXPERIENCE_BREAK_REGEX = /<br\s*\/?>/i

/** 微博字段常见的无效占位文本（空值由 trim 后判空覆盖） */
const INVALID_WEIBO_PLACEHOLDERS = new Set(['-', '--', '—', '/', '0', 'null', 'undefined', '无', '暂无'])

/** 有效微博 UID：必须是非 0 开头的纯数字串，空 / 0 / '-' 等占位一律过滤 */
const VALID_WEIBO_UID_REGEX = /^[1-9]\d*$/

function cleanWeiboText(value: string | undefined): string {
  const trimmed = (value || '').trim()
  if (!trimmed || INVALID_WEIBO_PLACEHOLDERS.has(trimmed.toLowerCase()))
    return ''
  return trimmed
}

/** 归一微博 UID：空、0、'-' 等无效占位统一归为空串 */
export function normalizeWeiboUid(raw: unknown): string {
  const value = String(raw ?? '').trim()
  return VALID_WEIBO_UID_REGEX.test(value) ? value : ''
}

/** 自由文本 → 药丸标签数组：按常见分隔符拆分、去空白、丢空项 */
export function toTags(value: string | undefined): string[] {
  return (value || '').split(TAG_SPLIT_REGEX).map(tag => tag.trim()).filter(Boolean)
}

/** 经历 → 行数组：按 <br> 拆行后去空白、丢空行。返回数组而非拼 HTML，避免 v-html 引入 XSS */
export function toExperienceLines(value: string | undefined): string[] {
  return (value || '').split(EXPERIENCE_BREAK_REGEX).map(line => line.trim()).filter(Boolean)
}

/** 解析成员微博跳转信息：uid 无效（空 / 0 / '-' 等占位 / 非纯数字）时返回 null */
export function resolveMemberWeibo(
  member: Pick<MemberDetail, 'wbUid' | 'wbName'> | null | undefined,
): { uid: string, label: string, url: string } | null {
  const uid = normalizeWeiboUid(member?.wbUid)
  if (!uid)
    return null
  return {
    uid,
    label: cleanWeiboText(member?.wbName) || uid,
    url: `https://weibo.com/u/${uid}`,
  }
}
