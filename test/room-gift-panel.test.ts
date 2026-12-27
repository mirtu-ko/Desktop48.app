import { readFileSync } from 'node:fs'
import { describe, it } from 'vitest'
import { expectSourceContains, expectSourceMatch, normalizeNewlines } from './helpers/source'

// Windows 检出为 CRLF，统一成 LF 再断言多行片段（CI / Linux 检出本来就是 LF）
const source = normalizeNewlines(readFileSync(new URL('../src/renderer/src/components/rooms/AuthenticatedRoomsPane.vue', import.meta.url), 'utf8'))

describe('房间送礼面板卸载条件', () => {
  it('换号或换频道立即关闭，权限/输入条变化在发送中或结果页保留面板', () => {
    // 换号、换频道仍无条件关闭，避免旧房间的选择带到新房间
    expectSourceContains(source, 'watch([giftAccount, currentChannelId], () => {\n  giftOpen.value = false\n}, { flush: \'sync\' })')
    // 权限收回或输入条隐藏时，发送中 / 结果页（hasOrder）不卸载面板
    expectSourceMatch(
      source,
      /watch\(\[canSendGift, composerVisible\], \(\) => \{\n\s+if \(\(!canSendGift\.value \|\| !composerVisible\.value\) && !giftPanel\.value\?\.hasOrder\)\n\s+giftOpen\.value = false\n\}, \{ flush: 'sync' \}\)/,
    )
    expectSourceContains(source, 'v-if="giftOpen && currentChannelId && (canSendGift || giftPanel?.hasOrder)"')
  })
})
