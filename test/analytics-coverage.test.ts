import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { expectSourceContains, expectSourceMatch, expectSourceNotContains, expectSourceNotMatch } from './helpers/source'

// 埋点口径的守卫测试。这些约定改一行就静默失效、看板要几周后才看得出来，运行时又无法断言
// 运行时无法断言（组件测试没有 DOM 环境，见 vitest.config.ts 的 environment: 'node'），
// 因此从源码文本里守——与 element-plus-components.test.ts 同一思路。

function readSource(relativePath: string): string {
  // 换行统一成 LF：Windows 检出（core.autocrlf=true）会把源码换成 CRLF，
  // 下面有多处守卫按 \n 直接匹配行尾，CRLF 下会静默失配
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8').replace(/\r\n/g, '\n')
}

const INDEX_HTML = readSource('../src/renderer/index.html')
const VITE_CONFIG = readSource('../electron.vite.config.ts')
const LIVE_PLAYER = [
  readSource('../src/renderer/src/components/player/LivePlayer.vue'),
  readSource('../src/renderer/src/composables/live/use-live-recovery.ts'),
  readSource('../src/renderer/src/composables/live/use-live-danmaku-compose.ts'),
].join('\n')
const STREAM_RETRY = readSource('../src/renderer/src/composables/use-stream-retry.ts')
const INITIALIZE = readSource('../src/renderer/src/components/app/Initialize.vue')
const LIVE_GUARD = readSource('../src/renderer/src/composables/use-live-guard.ts')
const ROOMS = [
  readSource('../src/renderer/src/pages/Rooms.vue'),
  readSource('../src/renderer/src/components/rooms/AuthenticatedRoomsPane.vue'),
  readSource('../src/renderer/src/components/rooms/GuestRoomsPane.vue'),
].join('\n')
const MEMBERS = readSource('../src/renderer/src/pages/Members.vue')
const MEMBER_DETAIL = readSource('../src/renderer/src/composables/use-member-detail.ts')
const MEMBER_ACTIONS = readSource('../src/renderer/src/composables/use-member-actions.ts')
const LIVE_DANMAKU = readSource('../src/renderer/src/composables/use-live-danmaku.ts')
const PLAYBACK_DANMAKU = readSource('../src/renderer/src/composables/use-playback-danmaku.ts')
const BILIBILI_ROOM = readSource('../src/renderer/src/composables/use-bilibili-room.ts')
const PREVIEW_IMAGE = readSource('../src/renderer/src/components/ui/PreviewImage.vue')
const ROOM_ALBUM = readSource('../src/renderer/src/components/rooms/RoomAlbum.vue')
const ROOM_DATE_DIALOG = readSource('../src/renderer/src/components/rooms/RoomDateDialog.vue')
const SETTING = readSource('../src/renderer/src/pages/Setting.vue')
const SETTING_MEDIA = readSource('../src/renderer/src/components/setting/SettingMedia.vue')
const APP_CONFIG = readSource('../src/renderer/src/composables/use-app-config.ts')
const POCKET_ACCOUNT = readSource('../src/renderer/src/composables/use-pocket-account.ts')
const FANPAI_COMPOSER = readSource('../src/renderer/src/components/rooms/FanpaiComposer.vue')
const LIVES_BILIBILI = readSource('../src/renderer/src/pages/LivesBilibili.vue')
const LIVE_SESSION = readSource('../src/renderer/src/composables/use-live-session.ts')

describe('埋点脚本不得阻塞首屏', () => {
  it('源码默认不内置埋点脚本：未配置 VITE_UMAMI_* 时不会向任何服务器上报', () => {
    expectSourceNotContains(INDEX_HTML, 'log.v2ing.com')
    expectSourceNotMatch(INDEX_HTML, /data-website-id=/)
    expectSourceContains(INDEX_HTML, '<!-- umami-script -->')
    expectSourceMatch(INDEX_HTML, /script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval';/)
  })

  it('构建期注入的埋点脚本必须 async、无 defer，且关闭自动采集', () => {
    // 脚本由 electron.vite.config.ts 在构建时按 VITE_UMAMI_* 注入，模板同样要守住首屏与上报口径
    const tag = VITE_CONFIG.match(/<script[^>]*data-auto-track[^>]*>/)?.[0] ?? ''
    expect(tag).not.toBe('')
    expect(tag).toMatch(/\basync\b/)
    expect(tag).not.toMatch(/\bdefer\b/)
    expect(tag).toContain('data-auto-track="false"')
  })
})

describe('直播终态事件一次会话只报一条', () => {
  it('live:end 只有一个上报点（trackLiveEnded），避免各结束路径各发一次', () => {
    const occurrences = LIVE_PLAYER.match(/trackEvent\('live:end'/g) ?? []
    expect(occurrences).toHaveLength(1)
  })

  it('收到 CLOSELIVE 走统一结束入口：绕过 finishLiveEnded 会让 live:end 的 by 分布失真', () => {
    const closeLiveEnded = LIVE_PLAYER.match(/function closeLiveEnded\(\)[\s\S]*?\n\}/)?.[0] ?? ''
    expect(closeLiveEnded).toContain('finishLiveEnded(\'push\')')
    expect(closeLiveEnded).not.toContain('enterLiveEnded()')
  })

  it('重试耗尽不再单独上报：live:fail 与终态事件重复计数会让失败率无法按会话去重', () => {
    expectSourceNotMatch(STREAM_RETRY, /trackEvent\('live:fail'/)
    expectSourceNotMatch(LIVE_PLAYER, /trackEvent\('live:fail'/)
  })
})

describe('首启门禁上报 FFmpeg 判定结果', () => {
  it('启动门禁上报判定结果与修复动作', () => {
    expectSourceContains(INITIALIZE, 'ffmpeg:check')
    expectSourceContains(INITIALIZE, 'ffmpeg:fix')
    // 两处 ffmpeg:fix 必须带 at 区分阶段，否则首启与设置页的成功率会混成一个数
    expectSourceContains(INITIALIZE, 'at: \'init\'')
  })

  it('设置页的修复动作复用同一事件，标 at=setting', () => {
    expectSourceContains(SETTING_MEDIA, 'trackEvent(\'ffmpeg:fix\', { action, result, at: \'setting\' })')
    expectSourceContains(SETTING_MEDIA, 'trackFfmpegFix(\'download\', \'ok\')')
    expectSourceContains(SETTING_MEDIA, 'trackFfmpegFix(\'download\', \'fail\')')
    expectSourceContains(SETTING_MEDIA, 'trackFfmpegFix(\'choose\'')
  })

  it('开播被环境拦下时单独计数：否则连点开播与从未点击无法区分', () => {
    expectSourceContains(LIVE_GUARD, 'live:blocked')
  })
})

describe('房间入口与关注要能分清来源', () => {
  it('进房事件都带入口来源：深链（成员卡 / 托盘）与左列点击不能混成一个数', () => {
    const enters = ROOMS.match(/trackEvent\('rooms:enter', \{[^}]*\}\)/g) ?? []
    // 成功与失败两条上报路径都要在
    expect(enters.length).toBeGreaterThanOrEqual(2)
    for (const call of enters)
      // from 可能写成简写（{ starName, from }），只要求出现这个属性名
      expect(call).toMatch(/\bfrom\b/)
  })

  it('深链进房失败单独计数，且不占用每日去重额度', () => {
    // 顺序即语义：先上报失败、再提示；失败分支不能经过 trackRoomEnter（它会消耗当日去重）
    expectSourceMatch(ROOMS, /trackEvent\('rooms:enter', \{ from: 'query', result: 'fail' \}\)\r?\n[\t ]*ElMessage\.warning/)
  })

  it('房间页关注/取关上报，并区分口袋关注与本机关注', () => {
    expectSourceContains(ROOMS, 'trackEvent(\'member:follow\', { action, from: \'room\', target, starName')
    // 两个开关各自的失败分支都要带 result；starName 由调用方传（取关会清空选中项）
    expectSourceContains(ROOMS, 'trackRoomFollow(willFollow ? \'follow\' : \'unfollow\', \'pocket\', room.nickname, true)')
    expectSourceMatch(ROOMS, /trackRoomFollow\('(?:follow|unfollow)', 'local', room\.nickname, !ok\)/)
  })

  it('置顶/取消置顶两个入口都上报，区分来源且带房主名 starName', () => {
    expectSourceContains(ROOMS, 'trackEvent(\'room:pin\', { action, from, starName })')
    expectSourceContains(ROOMS, 'onToggleRoomPin(target.room.userId, \'menu\')')
    expectSourceContains(ROOMS, 'onToggleRoomPin(selectedRoom.userId, \'header\')')
    // 页面内只允许经 handler 调 store：绕过它就是一条无埋点的置顶
    expect(ROOMS.match(/toggleRoomPin\(/g) ?? []).toHaveLength(1)
  })

  it('详情抽屉的关注/屏蔽带上页面维度：各处抽屉共用 from=detail', () => {
    expectSourceContains(MEMBER_DETAIL, 'detailPage.value')
    expectSourceContains(MEMBER_DETAIL, 'detailPage.value = from === \'playback\' ? \'playbacks\' : from === \'room\' ? \'rooms\' : \'lives\'')
    expectSourceContains(MEMBERS, 'toggleFollowMember(m, \'detail\', \'members\')')
    expectSourceContains(MEMBERS, 'toggleBlockMember(m, \'detail\', \'members\')')
  })

  it('member:follow 带成员名 starName：成员页与房间页口径一致', () => {
    expectSourceContains(MEMBER_ACTIONS, 'trackEvent(\'member:follow\', { action: willFollow ? \'follow\' : \'unfollow\', from, starName')
    expectSourceContains(ROOMS, 'trackEvent(\'member:follow\', { action, from: \'room\', target, starName')
  })

  it('详情打开事件带成员名：两个页面级入口都要带，否则看板上所有人混成一堆', () => {
    expectSourceMatch(MEMBER_DETAIL, /trackEvent\('member:detail_open', \{ starName: member\.realName \|\| member\.nickname, from \}\)/)
    expectSourceMatch(MEMBERS, /trackEvent\('member:detail_open', \{ starName: member\.realName \|\| member\.nickname, from: 'members' \}\)/)
  })
})

describe('弹幕上报要能看清成败与来源', () => {
  it('发弹幕带房主名与结果，且不再保留恒定的 source', () => {
    expectSourceMatch(LIVE_PLAYER, /trackEvent\('danmaku:send', \{ starName: (?:options\.)?realName\.value, result/)
    expectSourceNotMatch(LIVE_PLAYER, /trackEvent\('danmaku:send', \{ source:/)
    // 未连接与服务端拒绝两条失败路径都要上报
    expectSourceContains(LIVE_PLAYER, 'trackDanmakuSend(\'fail\', \'not-connected\')')
    expectSourceContains(LIVE_PLAYER, 'trackDanmakuSend(\'fail\', \'error\')')
  })

  it('三个弹幕源的连接结果都有上报：B 站 / 口袋 / 回放', () => {
    expectSourceContains(LIVE_DANMAKU, 'trackDanmakuConnect(\'bili\', \'fail\')')
    expectSourceContains(LIVE_DANMAKU, 'trackDanmakuConnect(\'bili\', \'ok\')')
    expectSourceContains(LIVE_DANMAKU, 'trackDanmakuConnect(\'pocket\', \'fail\')')
    expectSourceContains(LIVE_DANMAKU, 'trackDanmakuConnect(\'pocket\', \'ok\')')
    expectSourceContains(PLAYBACK_DANMAKU, 'source: \'vod\', result: \'fail\'')
    expectSourceContains(PLAYBACK_DANMAKU, 'source: \'vod\', result: \'ok\'')
  })

  it('公演到 B 站直播间的匹配一场只报一条终态，四类结果各归其位', () => {
    // 四个终态共用一个上报口，中间的落空不上报
    expect(BILIBILI_ROOM.match(/trackEvent\('danmaku:room'/g) ?? []).toHaveLength(1)
    expectSourceContains(BILIBILI_ROOM, 'trackEvent(\'danmaku:room\', attempt === undefined ? { result } : { result, attempt })')
    // 命中带 attempt：标题改得慢是唯一的量化线索
    expectSourceMatch(BILIBILI_ROOM, /report\('ok', attempt\)\n\s*stop\(\)/)
    // 耗尽要分清标题对不上与接口报错
    expectSourceContains(BILIBILI_ROOM, 'report(lastAttemptErrored ? \'error\' : \'none\')')
    // 中途关窗单独计，否则命中率分母偏高
    expectSourceMatch(BILIBILI_ROOM, /if \(started\)\n\s*report\('abort', attempt\)/)
    // none / error 的 attempt 恒等于上限，是恒定属性
    expectSourceNotMatch(BILIBILI_ROOM, /report\('(?:none|error)', attempt\)/)
  })
})

describe('看图事件带房主名', () => {
  it('两个图片入口都上报 starName，且由调用方把房主名透传进来', () => {
    expectSourceContains(PREVIEW_IMAGE, 'trackEvent(\'image:view\', { from, starName: ownerName })')
    expectSourceContains(ROOM_ALBUM, 'starName: props.ownerName')
    // 透传链路：消息流 / 相册 / 精华弹层 / 按日期弹层都要传，否则退化成一个空维度
    expect(ROOMS.match(/:owner-name=/g) ?? []).toHaveLength(2)
    expectSourceContains(ROOMS, ':room-name="selectedRoom?.nickname ?? \'\'"')
    expectSourceContains(ROOM_DATE_DIALOG, ':owner-name="roomName"')
  })
})

describe('设置页的四类操作都有上报', () => {
  it('下载目录变更走 setting:change，且不记路径', () => {
    expectSourceContains(APP_CONFIG, 'trackEvent(\'setting:change\', { key: \'downloadDir\', result: \'ok\' })')
    expectSourceContains(APP_CONFIG, 'trackEvent(\'setting:change\', { key: \'downloadDir\', result: \'fail\' })')
    expectSourceNotContains(APP_CONFIG, 'key: \'downloadDir\', path')
  })

  it('播放窗置顶带具体取值与成败', () => {
    expectSourceContains(SETTING_MEDIA, 'key: \'floatTopmost\'')
    expectSourceContains(SETTING_MEDIA, 'result: floatTopmost.value === value ? \'ok\' : \'fail\'')
  })

  it('设置页解除屏蔽 / 清空名单复用 member:block，并标 from=setting', () => {
    expectSourceContains(SETTING, 'action: \'unblock\', from: \'setting\'')
    expectSourceContains(SETTING, 'action: \'unblock_all\'')
    // 两个出口都必须走带埋点的 handler，不能直接绑 store 方法
    expectSourceContains(SETTING, '@unblock="handleUnblock"')
    expectSourceContains(SETTING, '@clear-all="handleClearBlocked"')
  })

  it('退出登录有独立事件：登录有 pocket:login，登出不能没有', () => {
    expectSourceContains(POCKET_ACCOUNT, 'trackEvent(\'pocket:logout\', { result: \'ok\' })')
    expectSourceContains(POCKET_ACCOUNT, 'trackEvent(\'pocket:logout\', { result: \'fail\' })')
  })
})

describe('登录成功率按方式分开计', () => {
  it('三种登录方式口径一致：method + result，失败分支同样上报', () => {
    for (const method of ['sms', 'password', 'token']) {
      expectSourceContains(POCKET_ACCOUNT, `trackEvent('pocket:login', { method: '${method}', result: 'ok' })`)
      expectSourceContains(POCKET_ACCOUNT, `trackEvent('pocket:login', { method: '${method}', result: 'fail' })`)
    }
  })

  it('登录事件不带账号信息：手机号 / 密码长度只进 debug 日志', () => {
    // method 本身就叫 password / token，只禁具体字段
    for (const key of ['mobile', 'passwordLength', 'tokenLength'])
      expectSourceNotMatch(POCKET_ACCOUNT, new RegExp(`trackEvent\\('pocket:login', \\{[^}]*${key}`))
  })
})

describe('翻牌（付费提问）链路埋点', () => {
  it('四个事件各一处：打开弹窗 / 闸门拦截 / 提交成败 / 价格表拉取失败', () => {
    expect(FANPAI_COMPOSER.match(/trackEvent\('fanpai:compose_open'/g) ?? []).toHaveLength(1)
    expect(FANPAI_COMPOSER.match(/trackEvent\('fanpai:blocked'/g) ?? []).toHaveLength(1)
    expect(FANPAI_COMPOSER.match(/trackEvent\('fanpai:submit'/g) ?? []).toHaveLength(2)
    expect(FANPAI_COMPOSER.match(/trackEvent\('fanpai:costs_fail'/g) ?? []).toHaveLength(1)
  })

  it('每条都带 starName：翻牌是单人付费行为，缺了它没法按成员看转化', () => {
    const calls = FANPAI_COMPOSER.match(/trackEvent\('fanpai:[^)]*\)/g) ?? []
    expect(calls).toHaveLength(5)
    for (const call of calls)
      expect(call).toContain('starName: props.memberName')
  })

  it('闸门拦截带 reason：实名墙 / 禁言 / 资料不全必须分开，否则不知道该先修哪一步', () => {
    expectSourceContains(FANPAI_COMPOSER, 'reason: permission.reason || \'unknown\'')
  })

  it('提交事件只记成败与两个档位枚举，不带提问内容与鸡腿数额', () => {
    const calls = FANPAI_COMPOSER.match(/trackEvent\('fanpai:submit'[^)]*\)/g) ?? []
    expect(calls).toHaveLength(2)
    for (const call of calls) {
      expect(call).toContain('answerType: answerType.value')
      expect(call).toContain('type: type.value')
      // 内容是高基数文本，金额是钱
      expect(call).not.toContain('content')
      expect(call).not.toContain('cost')
    }
  })
})

describe('房间发言墙', () => {
  it('被墙的窗口到不了 room:send：拦截单独上报原因', () => {
    expectSourceContains(ROOMS, 'trackEvent(\'room:send_blocked\', { reason: block })')
    // 不带房间 ID
    const call = ROOMS.match(/trackEvent\('room:send_blocked'[^)]*\)/)?.[0] ?? ''
    expect(call).not.toContain('roomId')
  })

  it('上报与 toast 共用一次节流：一次被拦下的发言意图算一条', () => {
    expectSourceMatch(ROOMS, /speakBlockToastAt = Date\.now\(\)[\s\S]{0,240}trackEvent\('room:send_blocked'/)
  })

  it('被墙状态下敲 Enter 也要走到拦截提示，不能静默丢弃', () => {
    expectSourceMatch(ROOMS, /if \(!composerUsable\.value\) \{[\s\S]{0,200}if \(speakBlock\.value\)\n\s+noticeSpeakBlock\(\)/)
  })
})

describe('房间发送埋点', () => {
  it('hasReply 在发送前取材：发送成功会清空回复态，await 后再读永远是 no', () => {
    // 取值早于 await：否则回复成功的样本全部落成 hasReply=no，只剩失败的带 yes
    expectSourceMatch(ROOMS, /const hasReply = replyTarget\.value \? 'yes' : 'no'[\s\S]{0,120}await sendMessage\(text\)/)
    // 上报用的是快照变量，不是发送后的实时值
    expectSourceMatch(ROOMS, /trackEvent\('room:send', \{[\s\S]{0,160}hasReply,/)
  })
})

describe('b 站直播新增功能埋点', () => {
  it('关注直播入口、列表加载与打开卡片都有低基数上报', () => {
    expectSourceContains(LIVES_BILIBILI, 'trackEvent(\'bilibili:tab_open\')')
    expectSourceContains(LIVES_BILIBILI, 'trackEvent(\'bilibili:follow_open\')')
    expectSourceContains(LIVES_BILIBILI, 'trackEvent(\'bilibili:follow_load\', { result: \'ok\', count: countBucket(roomsList.length) })')
    expectSourceContains(LIVES_BILIBILI, 'trackEvent(\'bilibili:follow_load\', { result: \'fail\', reason: getBilibiliFollowFailReason(message) })')
    const calls = LIVES_BILIBILI.match(/trackEvent\('bilibili:[^)]*\)/g) ?? []
    expect(calls).toHaveLength(4)
    for (const call of calls)
      expect(call).not.toMatch(/roomId|uname|face|cover|title|Cookie/)
  })

  it('b 站直播源区分成功与回落原因，不携带房间号或地址', () => {
    expectSourceContains(LIVE_SESSION, 'trackEvent(\'bilibili:source\', { result: \'ok\' })')
    for (const reason of ['no_hint', 'no_room', 'stream_error', 'api_error'])
      expectSourceContains(LIVE_SESSION, `reason: '${reason}'`)
    expectSourceContains(LIVE_SESSION, 'code: err instanceof BilibiliStreamError ? err.code : \'unknown\'')
    const calls = LIVE_SESSION.match(/trackEvent\('bilibili:source', \{[^}]*\}\)/g) ?? []
    expect(calls.length).toBeGreaterThanOrEqual(4)
    for (const call of calls)
      expect(call).not.toMatch(/roomId|liveId|url|Cookie|title/)
  })

  it('画质切换上报目标/实际档位与成败，播放链路补充实际流来源', () => {
    expect(LIVE_PLAYER.match(/trackEvent\('live:quality'/g) ?? []).toHaveLength(2)
    expectSourceContains(LIVE_PLAYER, 'qn: qn ?? \'auto\'')
    expectSourceContains(LIVE_PLAYER, 'actual: activeBilibiliQn.value')
    expectSourceMatch(LIVE_PLAYER, /trackEvent\('live:play', \{[\s\S]{0,240}stream: activeStreamSource\.value/)
    expectSourceContains(LIVE_PLAYER, 'trackEvent(\'live:load-failed\', { by: resolved, source: options.source() })')
    expectSourceMatch(LIVE_PLAYER, /trackEvent\('player:error', \{[\s\S]{0,240}source: options\.source\(\),[\s\S]{0,80}stream: options\.activeStreamSource\.value/)
    expectSourceContains(LIVE_PLAYER, 'trackEvent(\'live:end\', { by, auth: pocketAuthState.value.loggedIn ? \'in\' : \'guest\', source: props.source })')
  })

  it('设置页 B 站 Cookie 清除失败与校验异常都有终态上报', () => {
    expectSourceContains(SETTING_MEDIA, 'trackEvent(\'setting:change\', { key: \'bilibiliCookie\', result: \'clear-fail\' })')
    expectSourceContains(SETTING_MEDIA, 'key: \'bilibiliCookie\', result: \'verify-fail\'')
    expectSourceContains(SETTING_MEDIA, '? \'verify-ok\' : \'verify-fail\'')
  })
})
