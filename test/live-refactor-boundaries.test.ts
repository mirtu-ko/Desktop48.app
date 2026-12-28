import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { expectSourceContains, expectSourceNotContains, normalizeNewlines } from './helpers/source'

function readSource(relativePath: string): string {
  return normalizeNewlines(readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8'))
}

describe('直播模块重构边界守卫', () => {
  it('livePlayer.vue 拆解为组装层，子组件与 composable 职责清晰', () => {
    const livePlayer = readSource('../src/renderer/src/components/player/LivePlayer.vue')
    const lineCount = livePlayer.split('\n').length
    // 由 ~2,769 行拆解至 ~1,224 行（降幅 > 55%），守卫防止重新膨胀
    expect(lineCount).toBeLessThan(1300)
    expectSourceContains(livePlayer, 'useLiveRecovery(')
    expectSourceContains(livePlayer, 'useLiveDanmakuCompose(')
    expectSourceContains(livePlayer, '<LiveDanmakuStream')
    expectSourceContains(livePlayer, '<LiveRankPanel')
    expectSourceContains(livePlayer, '<LiveEndOverlay')
    expectSourceContains(livePlayer, '<PlayerPopupSelect')
  })

  it('composables/live/* 不反向依赖任何 .vue 组件', () => {
    const recovery = readSource('../src/renderer/src/composables/live/use-live-recovery.ts')
    const compose = readSource('../src/renderer/src/composables/live/use-live-danmaku-compose.ts')
    const scroll = readSource('../src/renderer/src/composables/live/use-live-danmaku-scroll.ts')
    expectSourceNotContains(recovery, '.vue\'')
    expectSourceNotContains(compose, '.vue\'')
    expectSourceNotContains(scroll, '.vue\'')
  })

  it('恢复与禁言单测不再使用 AST + new Function 抠源码执行', () => {
    const recoveryTest = readSource('./live-player-recovery.test.ts')
    const muteTest = readSource('./live-danmaku-room-mute.test.ts')
    expectSourceNotContains(recoveryTest, 'new Function')
    expectSourceNotContains(recoveryTest, '@vue/compiler-sfc')
    expectSourceNotContains(muteTest, 'new Function')
    expectSourceNotContains(muteTest, '@vue/compiler-sfc')
  })

  it('floatWindowApp 不再传入 LivePlayer 已废弃的 :live-title 死属性，并使用 FloatAnnouncementPopover', () => {
    const floatApp = readSource('../src/renderer/src/components/floats/FloatWindowApp.vue')
    expectSourceNotContains(floatApp, ':live-title=')
    expectSourceContains(floatApp, '<FloatAnnouncementPopover')
  })

  it('双源弹幕会话统一复用 subscriber-batch-hub', () => {
    const biliDanmaku = readSource('../src/main/bilibili/danmaku-session.ts')
    const pocketDanmaku = readSource('../src/main/pocket48/pocket-danmaku.ts')
    expectSourceContains(biliDanmaku, 'createSubscriberBatchHub')
    expectSourceContains(pocketDanmaku, 'createSubscriberBatchHub')
  })

  it('lives 页面不再使用假分页包装或侧信道刷新标志，并复用 LiveCompanionSection', () => {
    const lives = readSource('../src/renderer/src/pages/Lives.vue')
    expectSourceNotContains(lives, 'usePagedLiveList')
    expectSourceNotContains(lives, 'pendingForceRefresh')
    expectSourceNotContains(lives, 'pendingSilentRefresh')
    expectSourceContains(lives, '<LiveCompanionSection')
  })
})
