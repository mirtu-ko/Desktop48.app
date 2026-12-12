import Tools from '@renderer/utils/tools'

/** 头像 URL：口袋扩展给的是相对/完整路径混杂，统一过 Tools.sourceUrl */
export function pocketAvatarUrl(avatar: string | null | undefined): string {
  return avatar ? Tools.sourceUrl(avatar) : ''
}
