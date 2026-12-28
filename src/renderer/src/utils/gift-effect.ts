/** 全屏礼物特效 zip 路径归一（纯函数）：复用 sourceUrl（相对路径挂 source.48.cn 并收拢 host 后重复斜杠） */
import { sourceUrl } from '@renderer/utils/tools'

export function resolveGiftEffectUrl(zipPath: string): string {
  return sourceUrl(zipPath)
}
