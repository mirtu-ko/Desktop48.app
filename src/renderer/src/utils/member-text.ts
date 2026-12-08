import type { MemberDetail } from '@renderer/utils/member-merge'

/** 成员自由文本字段的解析（纯函数）。口径收在这里，页面与详情抽屉共用 */

/** 特长 / 兴趣爱好的分隔符：中英文逗号、顿号、分号、斜杠、竖线都出现过 */
const TAG_SPLIT_REGEX = /[,，、;；/|]+/

const EXPERIENCE_BREAK_REGEX = /<br\s*\/?>/i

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

/**
 * 姓名拼音 → 展示文本：
 * 源数据三种写法混用，只有「整串全小写」（`zhang yuge`，543 条）与全大写需要补词首大写；
 * 已带大写的（`Ju JingYi` / `Zhang Yuge`）原样保留，不压平原有的驼峰。
 * 另收掉多余空白（样本里 11 条双空格 / 首尾空格）。
 * 不含拉丁字母的值当脏数据处理成空串（样本里有 `-` 占位与误填中文的团体条目）→ 调用方回退 abbr。
 * 幂等：formatPinyin(formatPinyin(x)) === formatPinyin(x)，搜索与展示共用结果依赖这条性质。
 */
export function formatPinyin(raw: string | undefined): string {
  const value = (raw || '').replace(/\s+/g, ' ').trim()
  if (!/[a-z]/i.test(value))
    return ''
  // 全小写与全大写都规整成词首大写；真驼峰（Ju JingYi）原样保留
  if (value === value.toLowerCase() || value === value.toUpperCase())
    return value.toLowerCase().split(' ').map(toTitleWord).join(' ')
  return value
}

function toTitleWord(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1)
}

/**
 * 卡片第二行与搜索共用的拼音文本：拼音优先，缺失回退缩写。
 * 过滤与高亮必须取同一份文本，否则会出现「照着卡片上的字搜却搜不到」。
 */
export function pinyinLine(member: Pick<MemberDetail, 'pinyin' | 'abbr'>): string {
  return formatPinyin(member.pinyin) || member.abbr
}

/** 解析微博跳转信息：uid 无效（空 / 0 / '-' 等占位 / 非纯数字）时返回 null */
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
