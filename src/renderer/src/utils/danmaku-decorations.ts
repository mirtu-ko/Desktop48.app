/**
 * 弹幕发送者装饰 → 气泡徽章展示计划（纯函数，node 环境可单测）。
 *
 * 展示顺序：榜单小标 → 粉丝牌 → 名牌（兜底） → 专属徽章 → 通用徽章（badge ∪ seineBadge 去重）。
 * 双端去重规则（抓包实测：seine48 端为兼容旧端会同时下发新版 nameplateList 与旧版 monthCardBadge/specialBadge）：
 * - 粉丝牌槽：优先口袋48主端 monthCardBadge，缺失时用 nameplateList(categoryId=2) 兜底；
 * - 专属/聚聚徽章槽：优先口袋48主端 specialBadge，缺失时用 nameplateList(categoryId=1 等图片名牌) 兜底；
 * - 通用徽章：最多 2 枚，存在粉丝牌槽时收窄到 1 枚——避免一长串徽章把正文挤成竖排单字。
 * 视觉依据（抓包实资产，见 docs/plan/live-chat-capture-analysis.md §4/§11）：
 * - 粉丝牌底板图（145×37）：左图标 / 中姓名（textColor）/ 右白底等级区（levelColor），需叠文字；
 * - 名牌 categoryId=1 与专属徽章图片自带文字，只渲图；categoryId=2 是纯色底板，需叠等级图标/姓名/等级；
 * - 通用徽章为方形小图标（实测 24~30px），只渲图。
 */
import type { PocketFanBadge, PocketNameplate, PocketSenderDecorations } from '@renderer/utils/pocket-chat-message'

export const MAX_SPECIAL_BADGES = 1
export const MAX_GENERIC_BADGES = 2
/** 大牌预算：粉丝牌槽 + 专属徽章槽合计最多展示数量 */
export const MAX_BIG_BADGES = 2

export interface DanmakuBadgePlan {
  /** 榜单身份文案：「榜1」（liveRank 已知名次）或「榜」（仅 inTop） */
  rankLabel?: string
  fanBadge?: PocketFanBadge
  nameplate?: PocketNameplate
  /** 只渲图片的徽章（专属徽章图自带文字；通用徽章为图标） */
  imageBadges: Array<{ url: string, kind: 'special' | 'generic' }>
}

/**
 * 归一色值：服务端给的是不带 # 的十六进制（7A6AE4 / ffffff），非法值返回 fallback；
 * 支持 3/6/8 位十六进制，防止把非颜色字符串拼进内联样式。
 */
export function normalizeDanmakuColor(value: string | undefined, fallback: string): string {
  const raw = (value ?? '').trim().replace(/^#/, '')
  if (/^[\da-f]{3}$/i.test(raw) || /^[\da-f]{6}$/i.test(raw) || /^[\da-f]{8}$/i.test(raw))
    return `#${raw}`
  return fallback
}

/** 装饰字段 → 气泡徽章展示计划；无任何可展示项返回 undefined */
export function resolveDanmakuBadgePlan(
  decorations: PocketSenderDecorations | undefined,
  options?: { /** 是否展示专属/聚聚徽章槽（默认开启，仅普通发言屏蔽） */ showSpecial?: boolean },
): DanmakuBadgePlan | undefined {
  if (!decorations)
    return undefined

  const showSpecial = options?.showSpecial ?? true
  const rankValue = decorations.liveRank ?? 0
  const rankLabel = rankValue > 0
    ? `榜${rankValue}`
    : decorations.inTop ? '榜' : undefined

  const validNameplates = (decorations.nameplates ?? []).filter(item => item.img || item.text)

  // 1. 粉丝牌槽：优先口袋48主端 monthCardBadge，缺失时用 nameplateList(categoryId=2) 兜底
  const fanBadge = decorations.fanBadge && (decorations.fanBadge.text || decorations.fanBadge.img || decorations.fanBadge.level > 0)
    ? decorations.fanBadge
    : undefined
  const fanFallbackNameplate = fanBadge
    ? undefined
    : validNameplates.find(item => item.categoryId === 2)

  // 2. 专属/聚聚徽章槽（仅 showSpecial=true 时展示）：优先口袋48主端 specialBadge，缺失时用 nameplateList(categoryId=1 等图片名牌) 兜底
  const rawSpecialBadges = showSpecial ? (decorations.specialBadges ?? []).filter(Boolean) : []
  const specialFallbackNameplate = !showSpecial || rawSpecialBadges.length > 0
    ? undefined
    : validNameplates.find(item => item.categoryId !== 2 && Boolean(item.img))

  const nameplate = fanFallbackNameplate ?? specialFallbackNameplate

  // 若同时需要 cat2 兜底粉丝牌 + cat1 兜底专属徽章，cat1 借道 special 图片槽渲染（与图片名牌视觉尺寸一致）
  const specialSource = rawSpecialBadges.length > 0
    ? rawSpecialBadges
    : (fanFallbackNameplate && specialFallbackNameplate?.img ? [specialFallbackNameplate.img] : [])

  const hasFanSlot = Boolean(fanBadge || fanFallbackNameplate)
  const bigUsed = (hasFanSlot ? 1 : 0) + (specialFallbackNameplate && !fanFallbackNameplate ? 1 : 0)
  const specialLimit = Math.max(0, Math.min(MAX_SPECIAL_BADGES, MAX_BIG_BADGES - bigUsed))
  const specialBadges = specialSource.slice(0, specialLimit)

  // seineBadge 常为 badge 的超集：按出现顺序合并去重（badge 在前）
  const genericLimit = hasFanSlot ? 1 : MAX_GENERIC_BADGES
  const genericBadges = [...new Set([...(decorations.badges ?? []), ...(decorations.seineBadges ?? [])].filter(Boolean))]
    .slice(0, genericLimit)

  const imageBadges: DanmakuBadgePlan['imageBadges'] = [
    ...specialBadges.map(url => ({ url, kind: 'special' as const })),
    ...genericBadges.map(url => ({ url, kind: 'generic' as const })),
  ]

  if (!rankLabel && !fanBadge && !nameplate && !imageBadges.length)
    return undefined
  return {
    ...(rankLabel ? { rankLabel } : {}),
    ...(fanBadge ? { fanBadge } : {}),
    ...(nameplate ? { nameplate } : {}),
    imageBadges,
  }
}
