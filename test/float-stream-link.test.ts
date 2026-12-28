import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { expectSourceContains, expectSourceMatch, expectSourceNotContains } from './helpers/source'

// 浮窗「复制播放地址」的接线守卫。测试环境是 node（见 vitest.config.ts），没有 DOM，
// 组件挂载测试需要 @vue/test-utils + happy-dom，且 LivePlayer 会连带拉起 video / Element Plus /
// window.mainAPI，成本远高于收益；而模板里的事件名走 fallthrough attrs，写错了 vue-tsc 也不会报
// （@sorce="..." 只会变成一个无人消费的 attr）。所以与 analytics-coverage.test.ts 同一思路，
// 从源码文本守三件事：子播放器上报的是原始地址、父组件确实接住了、按钮只复制这个地址。

function readSource(relativePath: string): string {
  // 统一 LF：Windows 检出（core.autocrlf=true）是 CRLF，按 \n 直接匹配的正则会静默失配
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8').replace(/\r\n/g, '\n')
}

const FLOAT_WINDOW = readSource('../src/renderer/src/components/floats/FloatWindowApp.vue')
const LIVE_PLAYER = readSource('../src/renderer/src/components/player/LivePlayer.vue')
const PLAYBACK_PLAYER = readSource('../src/renderer/src/components/player/PlaybackPlayer.vue')
const MEDIA_ICON = readSource('../src/renderer/src/components/ui/MediaIcon.vue')

/** 取某个自闭合子组件标签的整段（LivePlayer / PlaybackPlayer 都以 `\n      />` 收尾） */
function componentTag(source: string, tag: string): string {
  const match = source.match(new RegExp(`<${tag}\\b[\\s\\S]*?\\n\\s*/>`))
  expect(match, `未找到 <${tag}> 标签`).not.toBeNull()
  return match![0]
}

describe('子播放器上报原始播放地址', () => {
  it('直播会话声明 source 事件，且上报 activeRtmpUrl（不是本机 127.0.0.1 转流地址）', () => {
    expectSourceMatch(LIVE_PLAYER, /defineEmits<\{[\s\S]*?\bsource:\s*\[url:\s*string\][\s\S]*?\}>\(\)/)
    expectSourceContains(LIVE_PLAYER, 'const { localPlaybackUrl, coverImage, realName, carousels, carouselTime, chatroomId, ownerUserId, activeRtmpUrl } = session')
    // 下播后 RTMP 已失效：结束态必须上报空串，否则按钮可复制出打不开的地址
    const watchBlock = LIVE_PLAYER.match(/watch\(\s*\[activeRtmpUrl, liveEnded\][\s\S]*?\n\)/)?.[0] ?? ''
    expect(watchBlock).toContain('emit(\'source\', ended ? \'\' : url)')
    expect(watchBlock).toContain('immediate: true')
  })

  it('回放会话声明 source 事件，并在详情解析出 playStreamPath 后立即上报', () => {
    expectSourceMatch(PLAYBACK_PLAYER, /defineEmits<\{[\s\S]*?\bsource:\s*\[url:\s*string\][\s\S]*?\}>\(\)/)
    const watchBlock = PLAYBACK_PLAYER.match(/watch\(playStreamPath[^\n]*\n/)?.[0] ?? ''
    expect(watchBlock).toContain('emit(\'source\', url)')
    expect(watchBlock).toContain('immediate: true')
  })
})

describe('浮窗父组件接住地址并提供复制入口', () => {
  it('两个子播放器都绑定 @source="onSource"，且 onSource 写入 streamUrl', () => {
    expect(componentTag(FLOAT_WINDOW, 'LivePlayer')).toContain('@source="onSource"')
    expect(componentTag(FLOAT_WINDOW, 'PlaybackPlayer')).toContain('@source="onSource"')
    const onSource = FLOAT_WINDOW.match(/function onSource\([\s\S]*?\n\}/)?.[0] ?? ''
    expect(onSource).toContain('streamUrl.value = url')
  })

  it('kind 徽章兼作复制入口：地址未就绪时不可点，且不参与标题栏双击最大化', () => {
    const badge = FLOAT_WINDOW.match(/<button\s+class="fw-kind"[\s\S]*?<\/button>/)?.[0] ?? ''
    expect(badge).toContain(':disabled="!streamUrl"')
    expect(badge).toContain('@click.stop="onCopyStreamUrl"')
    expect(badge).toContain('@dblclick.stop')
    // hover 淡换：文字隐去、链环浮现；未就绪时不能出现链环态
    expect(badge).toContain('fw-kind-label')
    expect(badge).toContain('<MediaIcon name="link" class="fw-kind-icon" />')
    // 标题栏不得再出现独立的复制按钮（那正是被挪走的旧入口）
    expectSourceNotContains(FLOAT_WINDOW, 'class="fw-link"')
  })

  it('复制动作走 copyText(streamUrl)，反馈用链环图标而非图钉', () => {
    const copyFn = FLOAT_WINDOW.match(/async function onCopyStreamUrl\([\s\S]*?\n\}/)?.[0] ?? ''
    expect(copyFn).toContain('copyText(streamUrl.value)')
    expect(copyFn).toContain('showHint(')
    // 直播与回放共用一个地址源：若误接成本机 localPlaybackUrl，这里会立刻失配
    expectSourceNotContains(FLOAT_WINDOW, 'localPlaybackUrl')
    expectSourceContains(FLOAT_WINDOW, 'const hintIcon = ref<\'pushpinFilled\' | \'link\'>')
    expectSourceContains(FLOAT_WINDOW, '<MediaIcon :name="hintIcon" />')
  })

  it('图标集提供 link 图标，按钮渲染不会落到未知名字', () => {
    expectSourceMatch(MEDIA_ICON, /^\s*link: 'M10 13/m)
  })
})
