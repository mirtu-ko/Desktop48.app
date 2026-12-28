import type { PocketRoomQChatMessage } from '@preload/ipc-contract'
import type { AlertPorts } from '../src/main/pocket48/room-alerts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { liveAlertTitle, RoomAlerts } from '../src/main/pocket48/room-alerts'

const target = { kind: 'room' as const, serverId: '1', channelId: '2', userId: 100, visitor: false, room: true, live: true }
function push(extra: Partial<PocketRoomQChatMessage> = {}): PocketRoomQChatMessage {
  return {
    serverId: '1',
    channelId: '2',
    fromAccount: 'acc',
    fromClientType: 0,
    fromNick: '成员',
    type: 0,
    body: '文字',
    attachment: '',
    ext: '{"user":{"userId":100}}',
    msgIdClient: 'client',
    msgIdServer: 'server',
    time: Date.now(),
    ...extra,
  }
}

function setup(mainWindowFocused = () => false) {
  const stop = vi.fn()
  const verifySmall = vi.fn(async () => true)
  const ports = {
    watch: vi.fn<AlertPorts['watch']>(async () => stop),
    show: vi.fn(),
    allowed: vi.fn<AlertPorts['allowed']>(() => true),
    verifySmall,
    prepare: vi.fn<AlertPorts['prepare']>(entry => entry.kind === 'small' ? verifySmall() : true),
    preview: vi.fn(),
    hint: vi.fn(),
    clear: vi.fn(),
  }
  const alerts = new RoomAlerts(ports, mainWindowFocused)
  return { alerts, ports, stop }
}

describe('主进程房间提醒', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(1760000000000)
  })
  afterEach(() => {
    vi.useRealTimers()
  })
  it('开播提醒带成员和标题，没有直播标题时省略冒号', () => {
    expect(liveAlertTitle('成员甲', '  一起聊聊天  ')).toBe('成员甲开播了：一起聊聊天')
    expect(liveAlertTitle('成员甲', '  ')).toBe('成员甲开播了')
    expect(liveAlertTitle('成员甲')).toBe('成员甲开播了')
  })

  it('按关注订阅，限速两次每秒，最多 95 个频道，开启提醒时抢占未开启提醒的名额', async () => {
    const { alerts, ports, stop } = setup()
    alerts.sync([])
    await vi.advanceTimersByTimeAsync(3600_000)
    expect(ports.watch).not.toHaveBeenCalled()
    const targets = Array.from({ length: 110 }, (_, i) => ({ ...target, room: false, live: false, channelId: String(i + 1), userId: i + 1 }))
    alerts.sync(targets)
    await vi.advanceTimersByTimeAsync(999)
    expect(ports.watch).toHaveBeenCalledTimes(2)
    alerts.sync(targets)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(ports.watch).toHaveBeenCalledTimes(95)
    expect(alerts.isRealtime('95')).toBe(true)
    expect(alerts.isRealtime('96')).toBe(false)
    // 开启超额频道的提醒时，替换末尾一个未开启提醒的订阅。
    targets[95] = { ...targets[95], room: true }
    alerts.sync(targets)
    await vi.advanceTimersByTimeAsync(1)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(alerts.isRealtime('96')).toBe(true)
    expect(alerts.isRealtime('95')).toBe(false)
    expect(ports.watch).toHaveBeenCalledTimes(96)
    alerts.sync([])
    expect(stop).toHaveBeenCalledTimes(96)
  })

  it('95 个名额全被已开启提醒的频道占满时，超额频道不抢占并保留 HTTP 补漏与递补', async () => {
    const { alerts, ports, stop } = setup()
    const targets = Array.from({ length: 96 }, (_, i) => ({ ...target, room: true, live: false, channelId: String(i + 1), userId: i + 1 }))
    alerts.sync(targets)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(ports.watch).toHaveBeenCalledTimes(95)
    expect(alerts.isRealtime('95')).toBe(true)
    expect(alerts.isRealtime('96')).toBe(false)
    alerts.reconcile('96', [{ userId: '96', msgIdClient: 'x', msgIdServer: 'y', msgTime: Date.now(), msgType: 'TEXT', bodys: '补漏', extInfo: '' }])
    expect(ports.show).toHaveBeenCalledExactlyOnceWith(targets[95], '补漏', Date.now())
    expect(stop).not.toHaveBeenCalled()
    alerts.sync(targets.slice(1))
    await vi.advanceTimersByTimeAsync(1)
    expect(alerts.isRealtime('96')).toBe(true)
    expect(ports.watch).toHaveBeenCalledTimes(96)
    alerts.sync([])
    expect(stop).toHaveBeenCalledTimes(96)
  })

  it('初始同步超过 95 个频道时，靠后的已开启提醒频道优先订阅', async () => {
    const { alerts, ports } = setup()
    const targets = Array.from({ length: 100 }, (_, i) => ({
      ...target,
      room: i >= 97,
      live: false,
      channelId: String(i + 1),
      userId: i + 1,
    }))
    alerts.sync(targets)
    await vi.advanceTimersByTimeAsync(1000)
    expect(ports.watch.mock.calls.slice(0, 3).map(call => call[1])).toEqual(['98', '99', '100'])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(ports.watch).toHaveBeenCalledTimes(95)
    expect(alerts.isRealtime('98')).toBe(true)
    expect(alerts.isRealtime('99')).toBe(true)
    expect(alerts.isRealtime('100')).toBe(true)
  })

  it('满额抢占时，优先频道已失效或订阅失败不会误踢末尾健康频道', async () => {
    const { alerts, ports, stop } = setup()
    const targets = Array.from({ length: 96 }, (_, i) => ({ ...target, room: false, live: false, channelId: String(i + 1), userId: i + 1 }))
    alerts.sync(targets)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(alerts.isRealtime('95')).toBe(true)
    expect(alerts.isRealtime('96')).toBe(false)

    // 1) 优先频道在订阅前已不满足 allowed，不淘汰 95。
    ports.allowed.mockImplementation(t => t.channelId !== '96')
    targets[95] = { ...targets[95], room: true }
    alerts.sync(targets)
    await vi.advanceTimersByTimeAsync(1)
    expect(stop).not.toHaveBeenCalled()
    expect(alerts.isRealtime('95')).toBe(true)
    expect(ports.watch).toHaveBeenCalledTimes(95)

    // 2) 恢复允许但本次 watch 失败，仍不淘汰 95，避免失败重试反复抖动。
    ports.allowed.mockReturnValue(true)
    ports.watch.mockRejectedValueOnce(new Error('网络波动'))
    alerts.sync([...targets.slice(0, 95), { ...targets[95], visitor: true }])
    await vi.advanceTimersByTimeAsync(1)
    expect(stop).not.toHaveBeenCalled()
    expect(alerts.isRealtime('95')).toBe(true)
    expect(alerts.isRealtime('96')).toBe(false)
  })

  it('95 后台 + 5 前台占满 100 槽位时，优先频道触发上限后可腾槽抢占，重试失败则立即恢复原频道', async () => {
    const active = new Set<string>(['fg-1', 'fg-2', 'fg-3', 'fg-4', 'fg-5'])
    let failChannel97 = false
    const { alerts, ports } = setup()
    ports.watch.mockImplementation(async (_serverId, channelId) => {
      if (active.size >= 100 && !active.has(channelId))
        throw new Error('云信频道订阅数已达上限')
      if (failChannel97 && channelId === '97')
        throw new Error('网络抖动')
      active.add(channelId)
      return () => {
        active.delete(channelId)
      }
    })
    const targets = Array.from({ length: 97 }, (_, i) => ({ ...target, room: false, live: false, channelId: String(i + 1), userId: i + 1 }))
    alerts.sync(targets)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(active.size).toBe(100)
    expect(alerts.isRealtime('95')).toBe(true)
    expect(alerts.isRealtime('96')).toBe(false)

    // 1) 满 100 槽位时开启 96 提醒：命中上限后腾出 95 并重试成功，不误踢 94。
    targets[95] = { ...targets[95], room: true }
    alerts.sync(targets)
    await vi.advanceTimersByTimeAsync(1)
    expect(active.size).toBe(100)
    expect(alerts.isRealtime('96')).toBe(true)
    expect(alerts.isRealtime('95')).toBe(false)
    expect(alerts.isRealtime('94')).toBe(true)

    // 2) 满 100 槽位时开启 97 提醒但重试失败：腾出的 94 应立即重连恢复，不留空窗。
    await vi.advanceTimersByTimeAsync(500)
    failChannel97 = true
    targets[96] = { ...targets[96], room: true }
    alerts.sync(targets)
    await vi.advanceTimersByTimeAsync(1)
    expect(alerts.isRealtime('97')).toBe(false)
    expect(alerts.isRealtime('94')).toBe(false)
    await vi.advanceTimersByTimeAsync(600)
    expect(active.size).toBe(100)
    expect(alerts.isRealtime('94')).toBe(true)
    expect(alerts.isRealtime('96')).toBe(true)
  })

  it('排除粉丝、旧消息、礼物并按双 ID 去重，连续发言逐条立即提醒', async () => {
    const { alerts, ports } = setup()
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(0)
    const { receive } = ports.watch.mock.calls[0][3]
    receive(push({ time: Date.now() - 100 }))
    receive(push({ ext: '{"user":{"userId":101}}' }))
    receive(push({ type: 100, attachment: '{"messageType":"GIFT_TEXT"}' }))
    expect(ports.preview).not.toHaveBeenCalled()
    receive(push({ body: '第一条[爱心]' }))
    expect(ports.show).toHaveBeenCalledExactlyOnceWith(target, '第一条❤️', Date.now())
    receive(push({ msgIdServer: 'different' }))
    receive(push({ msgIdClient: 'client2', msgIdServer: 'server2', body: '第二条' }))
    expect(ports.show.mock.calls).toEqual([[target, '第一条❤️', Date.now()], [target, '第二条', Date.now()]])
    expect(ports.preview).toHaveBeenCalledTimes(2)
    alerts.reconcile('2', [{ userId: '100', msgIdClient: '', msgIdServer: 'server', msgTime: Date.now(), msgType: 'TEXT', bodys: '', extInfo: '' }])
    alerts.reset()
    receive(push({ msgIdClient: 'new', msgIdServer: 'new' }))
    await vi.advanceTimersByTimeAsync(5000)
    expect(ports.show).toHaveBeenCalledTimes(2)
  })

  it('房主分享、投票和动态只更新一次预览，实时和补拉都不弹窗', async () => {
    const { alerts, ports } = setup()
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(0)
    const { receive } = ports.watch.mock.calls[0][3]
    const types = ['SHARE_WEB', 'VOTE', 'POST_INFO', 'SHARE_LIVE', 'SHARE_PLAYBACK', 'PLAYBACK_SHARE', 'OPEN_LIVE']
    for (const messageType of types) {
      const attachment = JSON.stringify({ messageType, text: '房主消息' })
      const card = push({ type: 100, attachment, msgIdServer: messageType, msgIdClient: `c-${messageType}` })
      receive({ ...card, ext: '{"user":{"userId":101}}', msgIdServer: `fan-${messageType}`, msgIdClient: '' })
      receive(card)
      receive(card)
      alerts.reconcile('2', [{
        userId: '100',
        msgIdClient: '',
        msgIdServer: `http-${messageType}`,
        msgTime: Date.now(),
        msgType: messageType,
        bodys: attachment,
        extInfo: '',
      }])
    }
    expect(ports.preview.mock.calls.map(([, msg]) => msg.msgType)).toEqual(types)
    expect(ports.show).not.toHaveBeenCalled()
    expect(ports.hint).not.toHaveBeenCalled()
  })

  it('系统操作、开播卡片和未知类型不增加房间未读', async () => {
    const { alerts, ports } = setup()
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(0)
    const { receive } = ports.watch.mock.calls[0][3]
    for (const messageType of ['DISABLE_SPEAK', 'CLOSE_ROOM_CHAT', 'LIVEPUSH', 'LIVE_PUSH', 'UNKNOWN']) {
      receive(push({ type: 100, attachment: JSON.stringify({ messageType, liveId: '123' }), msgIdServer: messageType, msgIdClient: '' }))
    }
    expect(ports.preview).not.toHaveBeenCalled()
    expect(ports.show).not.toHaveBeenCalled()
    expect(ports.hint).toHaveBeenCalledExactlyOnceWith(100, '123')
  })

  it('回复只显示房主正文，媒体不显示 URL，HTTP 补漏同轮合并为一次通知更新', async () => {
    const { alerts, ports } = setup()
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(0)
    const { receive } = ports.watch.mock.calls[0][3]
    receive(push({ type: 100, attachment: JSON.stringify({ messageType: 'REPLY', replyInfo: { text: '好的[微笑]', replyText: '粉丝的原话' } }) }))
    receive(push({ type: 1, msgIdServer: 'photo', msgIdClient: 'photo1', attachment: '{"url":"https://example.org/photo"}' }))
    const base = { userId: '100', msgIdClient: '', msgTime: Date.now(), extInfo: '' }
    alerts.reconcile('2', [
      { ...base, msgIdServer: '4', msgType: 'TEXT', bodys: '{"text":"晚安"}' },
      { ...base, msgIdServer: '3', msgType: 'AUDIO', bodys: '{}' },
    ])
    expect(ports.show.mock.calls).toEqual([
      [target, '好的🙂', Date.now()],
      [target, '[图片消息]', Date.now()],
      [target, '晚安', Date.now(), 2],
    ])
  })

  it('阅读大房间只清大房间，取消准备中的旧提醒，全部已读保留开播', async () => {
    const { alerts, ports } = setup()
    const small = { ...target, kind: 'small' as const, channelId: '3', live: false }
    alerts.sync([target, small])
    await vi.advanceTimersByTimeAsync(500)
    const { receive } = ports.watch.mock.calls[0][3]
    ports.prepare.mockResolvedValueOnce(true)
    receive(push())
    alerts.markRead(100, 'room')
    await vi.advanceTimersByTimeAsync(1)
    expect(ports.clear).toHaveBeenCalledExactlyOnceWith(target, 'room')
    expect(ports.show).not.toHaveBeenCalled()
    receive(push({ msgIdClient: 'new', msgIdServer: 'new', body: '新消息' }))
    expect(ports.show).toHaveBeenCalledExactlyOnceWith(target, '新消息', Date.now())
    ports.clear.mockClear()
    alerts.markRead()
    expect(ports.clear.mock.calls).toEqual([[target, 'room'], [small, 'room']])
    const live = { userId: 100, liveId: '101', startTime: Date.now(), liveType: 1 }
    alerts.confirm(live)
    expect(ports.show).toHaveBeenLastCalledWith(target, live)
  })

  it('主窗口在前台时只提醒开播，房间消息更新预览且切到后台不补弹', async () => {
    let focused = true
    const { alerts, ports } = setup(() => focused)
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(0)
    const { receive } = ports.watch.mock.calls[0][3]
    receive(push())
    expect(ports.preview).toHaveBeenCalledTimes(1)
    const live = { userId: 100, liveId: '888', title: '晚上好', startTime: Date.now(), liveType: 1 }
    alerts.confirm(live)
    expect(ports.show).toHaveBeenCalledWith(target, live)
    focused = false
    alerts.reconcile('2', [{ userId: '100', msgIdClient: '', msgIdServer: 'server', msgTime: Date.now(), msgType: 'TEXT', bodys: '', extInfo: '' }])
    await vi.advanceTimersByTimeAsync(5000)
    expect(ports.show).toHaveBeenCalledTimes(1)
  })

  it('后台立即弹出，回到前台后静默，再次切到后台能提醒新消息', async () => {
    let focused = false
    const { alerts, ports } = setup(() => focused)
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(0)
    const { receive } = ports.watch.mock.calls[0][3]
    receive(push())
    expect(ports.show).toHaveBeenCalledExactlyOnceWith(target, '文字', Date.now())
    focused = true
    receive(push({ msgIdServer: 'seen', msgIdClient: 'seen-client' }))
    expect(ports.show).toHaveBeenCalledTimes(1)
    focused = false
    receive(push({ msgIdServer: 'new', msgIdClient: 'new-client' }))
    expect(ports.show).toHaveBeenCalledTimes(2)
  })

  it('仅接受开播卡片，保留长整型 ID，排除回放、旧场次和重复确认', async () => {
    const { alerts, ports } = setup()
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(0)
    const { receive } = ports.watch.mock.calls[0][3]
    const liveId = '1234567890123456789'
    for (const messageType of ['SHARE_LIVE', 'OPEN_LIVE', 'LIVE_PUSH', 'LIVEPUSH']) {
      receive(push({ type: 100, attachment: `{"messageType":"${messageType}","livePushInfo":{"liveId":${liveId}}}` }))
    }
    receive(push({ type: 100, attachment: '{"messageType":"LIVEPUSH","liveId":"555","review":1}' }))
    expect(ports.hint).toHaveBeenCalledTimes(1)
    expect(ports.hint).toHaveBeenCalledWith(100, liveId)
    expect(ports.show).not.toHaveBeenCalled()
    const live = { userId: 100, liveId, startTime: Date.now(), liveType: 1 }
    alerts.confirm({ ...live, startTime: Date.now() - 1000 })
    alerts.confirm({ ...live, userId: 55 })
    alerts.confirm(live)
    alerts.confirm(live)
    await vi.advanceTimersByTimeAsync(6000)
    expect(ports.show).toHaveBeenCalledTimes(1)
    expect(ports.show).toHaveBeenCalledWith(target, live)
  })

  it('关闭发言只撤销发言通知，保留在途的开播确认和迟到的开播卡片', async () => {
    const { alerts, ports, stop } = setup()
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(5000)
    const { receive } = ports.watch.mock.calls[0][3]
    const startTime = Date.now()
    const live = { userId: 100, liveId: '101', startTime, liveType: 1 }
    receive(push({ type: 100, attachment: '{"messageType":"LIVEPUSH","liveId":"101"}' }))
    await vi.advanceTimersByTimeAsync(1500)
    const liveOnly = { ...target, room: false }
    alerts.sync([liveOnly])
    expect(ports.clear).toHaveBeenCalledExactlyOnceWith(target, 'room')
    receive(push({ type: 100, time: startTime, attachment: '{"messageType":"LIVEPUSH","liveId":"102"}' }))
    expect(ports.hint.mock.calls).toEqual([[100, '101'], [100, '102']])
    await vi.advanceTimersByTimeAsync(3000)
    alerts.confirm(live)
    expect(ports.show).toHaveBeenCalledExactlyOnceWith(liveOnly, live)
    alerts.sync([target])
    alerts.confirm(live)
    receive(push({ time: startTime }))
    expect(ports.clear).toHaveBeenCalledTimes(1)
    expect(ports.show).toHaveBeenCalledTimes(1)
    expect(ports.watch).toHaveBeenCalledTimes(1)
    expect(stop).not.toHaveBeenCalled()
  })

  it('关闭开播保留发言补漏和待补名的消息，重开不补弹旧场次，移除关注释放频道', async () => {
    const { alerts, ports, stop } = setup()
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(0)
    const { receive } = ports.watch.mock.calls[0][3]
    const time = Date.now()
    await vi.advanceTimersByTimeAsync(1000)
    ports.prepare.mockResolvedValueOnce(true)
    receive(push())
    const roomOnly = { ...target, live: false }
    alerts.sync([roomOnly])
    expect(ports.clear).toHaveBeenCalledExactlyOnceWith(target, 'live')
    await vi.advanceTimersByTimeAsync(0)
    const base = { userId: '100', msgTime: time, msgType: 'TEXT', bodys: '补漏', extInfo: '' }
    alerts.reconcile('2', [
      { ...base, msgIdServer: 'server', msgIdClient: 'changed' },
      { ...base, msgIdServer: 'changed', msgIdClient: 'client' },
      { ...base, msgIdServer: 'fresh', msgIdClient: 'fresh-client' },
    ])
    expect(ports.show.mock.calls).toEqual([[roomOnly, '文字', Date.now()], [roomOnly, '补漏', time]])
    alerts.sync([target])
    alerts.confirm({ userId: 100, liveId: '123', startTime: time, liveType: 1 })
    receive(push({ time, type: 100, attachment: '{"messageType":"LIVEPUSH","liveId":"123"}' }))
    expect(ports.hint).not.toHaveBeenCalled()
    expect(ports.show).toHaveBeenCalledTimes(2)
    expect(ports.clear).toHaveBeenCalledTimes(1)
    const silent = { ...roomOnly, room: false }
    alerts.sync([silent])
    expect(stop).not.toHaveBeenCalled()
    expect(alerts.isRealtime('2')).toBe(true)
    alerts.sync([])
    expect(ports.clear).toHaveBeenLastCalledWith(silent)
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('同一毫秒内关闭再开启发言，先前的异步准备结果也不能补弹', async () => {
    const { alerts, ports } = setup()
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(0)
    const { receive } = ports.watch.mock.calls[0][3]
    ports.prepare.mockResolvedValue(true)
    receive(push())
    alerts.sync([{ ...target, room: false }])
    alerts.sync([target])
    receive(push({ msgIdServer: 'second', msgIdClient: 'second', body: '新发言' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(ports.show).toHaveBeenCalledExactlyOnceWith(target, '新发言', Date.now())
  })

  it('房主礼物回复、语音回复和翻牌使用房间原文，HTTP 缺类型时从正文识别', async () => {
    const { alerts, ports } = setup()
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(0)
    const { receive } = ports.watch.mock.calls[0][3]
    receive(push({ type: 100, attachment: '{"messageType":"GIFTREPLY","giftReplyInfo":{"text":"谢谢","replyText":"引用"}}' }))
    receive(push({ type: 100, msgIdClient: 'v1', msgIdServer: 'v2', attachment: '{"messageType":"AUDIO_REPLY"}' }))
    alerts.reconcile('2', [{
      userId: '100',
      msgTime: Date.now(),
      msgIdClient: 'f1',
      msgIdServer: 'f2',
      msgType: '',
      bodys: '{"messageType":"FLIPCARD","flipCardInfo":{"answer":"答好了"}}',
      extInfo: '',
    }])
    expect(ports.show.mock.calls.map(call => call[1])).toEqual(['谢谢', '[语音回复消息]', '答好了'])
  })

  it('小房间订阅被拒绝时 HTTP 消息也不能触发提醒', async () => {
    const { alerts, ports } = setup()
    ports.watch.mockRejectedValueOnce(new Error('403 无权限'))
    alerts.sync([{ ...target, kind: 'small', live: false }])
    await vi.advanceTimersByTimeAsync(0)
    alerts.reconcile('2', [{ userId: '100', msgIdClient: 'a', msgIdServer: 'b', msgTime: Date.now(), msgType: 'TEXT', bodys: '内容', extInfo: '' }])
    await vi.advanceTimersByTimeAsync(0)
    expect(ports.show).not.toHaveBeenCalled()
  })

  it('前后台共享频道重连被拒，停止补漏和开播，订阅复核通过后只通知新消息', async () => {
    const { alerts, ports } = setup()
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(1000)
    const interest = ports.watch.mock.calls[0][3]
    interest.lost(true)
    const notify = () => {
      alerts.reconcile('2', [{ userId: '100', msgIdClient: 'a', msgIdServer: 'b', msgTime: Date.now(), msgType: 'TEXT', bodys: '发言', extInfo: '' }])
      alerts.confirm({ userId: 100, liveId: '121', startTime: Date.now(), liveType: 1 })
    }
    notify()
    expect(ports.show).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(299_000)
    expect(ports.watch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5000)
    expect(ports.watch).toHaveBeenCalledTimes(2)
    notify()
    expect(ports.show).toHaveBeenCalledTimes(2)
  })

  it('被拒绝的频道移除后重新加入仍要等待复核，换账号不继承冷却', async () => {
    const { alerts, ports } = setup()
    ports.watch.mockRejectedValueOnce(new Error('403'))
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(1000)
    alerts.sync([])
    alerts.sync([target])
    alerts.confirm({ userId: 100, liveId: '101', startTime: Date.now(), liveType: 1 })
    expect(ports.show).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(ports.watch).toHaveBeenCalledTimes(1)
    alerts.reset()
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(1000)
    expect(ports.watch).toHaveBeenCalledTimes(2)
    alerts.confirm({ userId: 100, liveId: '101', startTime: Date.now(), liveType: 1 })
    expect(ports.show).toHaveBeenCalledTimes(1)
  })

  it.each(['重新开启前', '重新开启后'])('已关闭频道的订阅拒绝在%s到达，仍在同账号下生效', async (when) => {
    const { alerts, ports } = setup()
    const pending = Promise.withResolvers<() => void>()
    ports.watch.mockReturnValueOnce(pending.promise)
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(1)
    alerts.sync([])
    if (when === '重新开启后')
      alerts.sync([target])
    pending.reject(new Error('403'))
    await vi.advanceTimersByTimeAsync(1)
    if (when === '重新开启前')
      alerts.sync([target])
    alerts.confirm({ userId: 100, liveId: '121', startTime: Date.now(), liveType: 1 })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(ports.show).not.toHaveBeenCalled()
    expect(ports.watch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(ports.watch).toHaveBeenCalledTimes(2)
    alerts.reset()
  })

  it('切号后不等旧账号订阅，旧请求结束也不能打断新队列', async () => {
    const { alerts, ports } = setup()
    const first = Promise.withResolvers<() => void>()
    const second = Promise.withResolvers<() => void>()
    ports.watch.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(1)
    alerts.reset()
    alerts.sync([target, { ...target, userId: 200, channelId: '3' }])
    await vi.advanceTimersByTimeAsync(1000)
    expect(ports.watch).toHaveBeenCalledTimes(2)
    const release = vi.fn()
    first.resolve(release)
    await vi.advanceTimersByTimeAsync(1000)
    expect(release).toHaveBeenCalledTimes(1)
    expect(ports.watch).toHaveBeenCalledTimes(2)
    second.resolve(vi.fn<() => void>())
    await vi.advanceTimersByTimeAsync(1000)
    expect(ports.watch).toHaveBeenCalledTimes(3)
    alerts.reset()
  })

  it('频道被拒后低频退避，重复同步和网络错误都不能解除禁用，重订阅成功才恢复提醒', async () => {
    const { alerts, ports } = setup()
    ports.watch.mockRejectedValueOnce(new Error('订阅房间频道被拒（403）')).mockRejectedValueOnce(new Error('超时'))
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(1000)
    alerts.sync([{ ...target }])
    await vi.advanceTimersByTimeAsync(298_999)
    expect(ports.watch).toHaveBeenCalledTimes(1)
    const notify = () => {
      alerts.reconcile('2', [{ userId: '100', msgIdClient: 'a', msgIdServer: 'b', msgTime: Date.now(), msgType: 'TEXT', bodys: '补漏', extInfo: '' }])
      alerts.confirm({ userId: 100, liveId: '121', startTime: Date.now(), liveType: 1 })
    }
    notify()
    await vi.advanceTimersByTimeAsync(5000)
    expect(ports.watch).toHaveBeenCalledTimes(2)
    notify()
    await vi.advanceTimersByTimeAsync(590_000)
    expect(ports.watch).toHaveBeenCalledTimes(2)
    expect(ports.show).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(ports.watch).toHaveBeenCalledTimes(3)
    const old = ports.watch.mock.calls[0][3]
    expect(old.wanted()).toBe(false)
    old.receive(push())
    old.lost()
    await vi.advanceTimersByTimeAsync(2000)
    expect(ports.watch).toHaveBeenCalledTimes(3)
    notify()
    expect(ports.show.mock.calls.map(call => call[1])).toEqual(['补漏', expect.objectContaining({ liveId: '121' })])
  })

  it('被拒后关注身份变化按新身份复核，小房间仍须等订阅成功并复核门禁', async () => {
    const { alerts, ports, stop } = setup()
    const small = { ...target, kind: 'small' as const, live: false }
    ports.watch.mockRejectedValueOnce(Object.assign(new Error('订阅失败'), { code: 403 }))
    const pending = Promise.withResolvers<() => void>()
    ports.watch.mockReturnValueOnce(pending.promise)
    alerts.sync([small])
    await vi.advanceTimersByTimeAsync(0)
    alerts.sync([{ ...small, visitor: true }])
    await vi.advanceTimersByTimeAsync(499)
    expect(ports.watch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(ports.watch.mock.calls[1][2]).toBe(true)
    const retry = ports.watch.mock.calls[1][3]
    expect(retry.wanted()).toBe(true)
    retry.receive(push())
    alerts.reconcile('2', [{ userId: '100', msgIdClient: 'a', msgIdServer: 'b', msgTime: Date.now(), msgType: 'TEXT', bodys: '内容', extInfo: '' }])
    expect(ports.verifySmall).not.toHaveBeenCalled()
    const beforeRecovery = Date.now()
    await vi.advanceTimersByTimeAsync(1000)
    pending.resolve(stop)
    await vi.advanceTimersByTimeAsync(0)
    retry.receive(push({ time: beforeRecovery }))
    expect(ports.verifySmall).not.toHaveBeenCalled()
    ports.verifySmall.mockResolvedValueOnce(false)
    retry.receive(push({ msgIdServer: 'c', msgIdClient: 'd' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(ports.show).not.toHaveBeenCalled()
    retry.receive(push({ msgIdServer: 'e', msgIdClient: 'f' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(ports.verifySmall).toHaveBeenCalledTimes(2)
    expect(ports.show).toHaveBeenCalledExactlyOnceWith({ ...small, visitor: true }, '文字', Date.now())
  })

  it('复核中关注身份再次变化，旧订阅成功也不能提前放行', async () => {
    const { alerts, ports } = setup()
    const pending = Promise.withResolvers<() => void>()
    const release = vi.fn()
    ports.watch.mockRejectedValueOnce(new Error('403')).mockReturnValueOnce(pending.promise)
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(0)
    alerts.sync([{ ...target, visitor: true }])
    await vi.advanceTimersByTimeAsync(500)
    const stale = ports.watch.mock.calls[1][3]
    alerts.sync([target])
    expect(stale.wanted()).toBe(false)
    pending.resolve(release)
    await vi.advanceTimersByTimeAsync(0)
    expect(release).toHaveBeenCalledTimes(1)
    alerts.confirm({ userId: 100, liveId: '101', startTime: Date.now(), liveType: 1 })
    expect(ports.show).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(500)
    expect(ports.watch.mock.calls.map(call => call[2])).toEqual([false, true, false])
    stale.receive(push())
    ports.watch.mock.calls[2][3].receive(push({ body: '新订阅' }))
    expect(ports.show).toHaveBeenCalledExactlyOnceWith(target, '新订阅', Date.now())
  })

  it('首次排队时本地权限已失效，恢复后可重试，移除后不再重试', async () => {
    const { alerts, ports } = setup()
    ports.allowed.mockReturnValue(false)
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(299_999)
    expect(ports.watch).not.toHaveBeenCalled()
    ports.allowed.mockReturnValue(true)
    ports.watch.mockRejectedValueOnce(new Error('暂无权限'))
    await vi.advanceTimersByTimeAsync(5000)
    expect(ports.watch).toHaveBeenCalledTimes(1)
    alerts.reset()
    await vi.advanceTimersByTimeAsync(3600_000)
    expect(ports.watch).toHaveBeenCalledTimes(1)
  })

  it('大房间等待房名期间切到前台或关闭提醒，结果回来时不再弹出', async () => {
    let focused = false
    const { alerts, ports } = setup(() => focused)
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(0)
    const { receive } = ports.watch.mock.calls[0][3]
    ports.prepare.mockResolvedValue(true)
    receive(push())
    focused = true
    await vi.advanceTimersByTimeAsync(0)
    focused = false
    receive(push({ msgIdServer: 'next', msgIdClient: 'nextClient' }))
    alerts.sync([{ ...target, room: false }])
    await vi.advanceTimersByTimeAsync(0)
    expect(ports.prepare).toHaveBeenCalledTimes(2)
    expect(ports.show).not.toHaveBeenCalled()
  })

  it('同一成员的两个频道分别去重、释放，小房间不发送开播线索', async () => {
    const { alerts, ports, stop } = setup()
    const small = { ...target, kind: 'small' as const, channelId: '3', live: false }
    alerts.sync([target, small])
    await vi.advanceTimersByTimeAsync(500)
    const big = ports.watch.mock.calls[0][3]
    const other = ports.watch.mock.calls[1][3]
    big.receive(push())
    other.receive(push({ channelId: '3', body: '小房间' }))
    other.receive(push({ channelId: '3', type: 100, attachment: '{"messageType":"LIVEPUSH","liveId":"88"}' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(ports.show.mock.calls).toEqual([[target, '文字', Date.now()], [small, '小房间', Date.now()]])
    expect(ports.hint).not.toHaveBeenCalled()
    alerts.reconcile('3', [{ userId: '100', msgIdClient: 'client', msgIdServer: 'server', msgTime: Date.now(), msgType: 'TEXT', bodys: '小房间', extInfo: '' }])
    expect(ports.verifySmall).toHaveBeenCalledTimes(1)
    alerts.sync([target])
    expect(stop).toHaveBeenCalledTimes(1)
    expect(ports.clear).toHaveBeenCalledExactlyOnceWith(small)
    expect(other.wanted()).toBe(false)
    expect(big.wanted()).toBe(true)
  })

  it('小房间门禁复核失败、回到前台、取消或换号时不弹出，前台不发起复核', async () => {
    let focused = true
    const { alerts, ports } = setup(() => focused)
    alerts.sync([{ ...target, kind: 'small', live: false }])
    await vi.advanceTimersByTimeAsync(0)
    const { receive } = ports.watch.mock.calls[0][3]
    const send = (id: string) => receive(push({ msgIdClient: id, msgIdServer: id }))
    send('1')
    expect(ports.verifySmall).not.toHaveBeenCalled()
    focused = false
    ports.verifySmall.mockRejectedValueOnce(new Error('网络异常')).mockResolvedValueOnce(false)
    send('2')
    send('3')
    await vi.advanceTimersByTimeAsync(0)
    send('4')
    focused = true
    await vi.advanceTimersByTimeAsync(0)
    focused = false
    send('5')
    alerts.reset()
    await vi.advanceTimersByTimeAsync(0)
    expect(ports.verifySmall).toHaveBeenCalledTimes(4)
    expect(ports.show).not.toHaveBeenCalled()
  })

  it('单频道失败不阻断其他订阅，断线后按需恢复，取消后释放', async () => {
    const { alerts, ports, stop } = setup()
    ports.watch.mockRejectedValueOnce(new Error('超时'))
    alerts.sync([target, { ...target, userId: 200, channelId: '4' }])
    await vi.advanceTimersByTimeAsync(500)
    expect(ports.watch.mock.calls.map(c => c[1])).toEqual(['2', '4'])
    await vi.advanceTimersByTimeAsync(9000)
    expect(ports.watch).toHaveBeenCalledTimes(3)
    ports.watch.mock.calls[1][3].lost()
    await vi.advanceTimersByTimeAsync(1200)
    expect(ports.watch).toHaveBeenCalledTimes(4)
    alerts.reset()
    expect(stop).toHaveBeenCalledTimes(2)
  })
})
