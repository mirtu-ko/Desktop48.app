import { describe, expect, it } from 'vitest'
import { resolveGiftEffectUrl } from '../src/renderer/src/utils/gift-effect'

describe('utils/gift-effect.resolveGiftEffectUrl', () => {
  it('相对路径挂 source.48.cn；完整 URL 原样；收拢 host 后重复斜杠；空串返回空', () => {
    expect(resolveGiftEffectUrl('/backstage/2023/1020/g7pccl8ymcmp5i6g194nf01.zip')).toBe('https://source.48.cn/backstage/2023/1020/g7pccl8ymcmp5i6g194nf01.zip')
    expect(resolveGiftEffectUrl('https://source.48.cn/backstage/x.zip')).toBe('https://source.48.cn/backstage/x.zip')
    expect(resolveGiftEffectUrl('https://source.48.cn//backstage/x.zip')).toBe('https://source.48.cn/backstage/x.zip')
    expect(resolveGiftEffectUrl('   ')).toBe('')
  })
})
