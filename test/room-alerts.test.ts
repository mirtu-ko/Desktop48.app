import type { PocketRoomQChatMessage } from '@preload/ipc-contract'
import type { AlertPorts } from '../src/main/pocket48/room-alerts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RoomAlerts } from '../src/main/pocket48/room-alerts'

const target = { kind: 'room' as const, serverId: '1', channelId: '2', userId: 100, visitor: false }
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

function setup() {
  const stop = vi.fn()
  const ports = {
    watch: vi.fn<AlertPorts['watch']>(async () => stop),
    allowed: vi.fn(() => true),
    preview: vi.fn(),
  }
  const alerts = new RoomAlerts(ports)
  return { alerts, ports, stop }
}

describe('主进程房间订阅', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(1760000000000)
  })
  afterEach(() => {
    vi.useRealTimers()
  })
  it('按关注订阅，限速两次每秒，保持已有订阅，最多 95 个频道', async () => {
    const { alerts, ports, stop } = setup()
    alerts.sync([])
    await vi.advanceTimersByTimeAsync(3600_000)
    expect(ports.watch).not.toHaveBeenCalled()
    const targets = Array.from({ length: 110 }, (_, i) => ({ ...target, channelId: String(i + 1), userId: i + 1 }))
    alerts.sync(targets)
    await vi.advanceTimersByTimeAsync(999)
    expect(ports.watch).toHaveBeenCalledTimes(2)
    alerts.sync(targets)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(ports.watch).toHaveBeenCalledTimes(95)
    expect(alerts.isRealtime('95')).toBe(true)
    expect(alerts.isRealtime('96')).toBe(false)
    expect(stop).not.toHaveBeenCalled()
    alerts.sync(targets.slice(1))
    await vi.advanceTimersByTimeAsync(1)
    expect(alerts.isRealtime('96')).toBe(true)
    expect(ports.watch).toHaveBeenCalledTimes(96)
    alerts.sync([])
    expect(stop).toHaveBeenCalledTimes(96)
  })

  it('排除粉丝、旧消息、礼物并按双 ID 去重', async () => {
    const { alerts, ports } = setup()
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(0)
    const { receive } = ports.watch.mock.calls[0][3]
    receive(push({ time: Date.now() - 100 }))
    receive(push({ ext: '{"user":{"userId":101}}' }))
    receive(push({ type: 100, attachment: '{"messageType":"GIFT_TEXT"}' }))
    expect(ports.preview).not.toHaveBeenCalled()
    receive(push({ body: '第一条[爱心]' }))
    receive(push({ msgIdServer: 'different' }))
    receive(push({ msgIdClient: 'client2', msgIdServer: 'server2', body: '第二条' }))
    expect(ports.preview).toHaveBeenCalledTimes(2)
    alerts.reconcile('2', [{ userId: '100', msgIdClient: '', msgIdServer: 'server', msgTime: Date.now(), msgType: 'TEXT', bodys: '', extInfo: '' }])
    alerts.reset()
    receive(push({ msgIdClient: 'new', msgIdServer: 'new' }))
    await vi.advanceTimersByTimeAsync(5000)
  })

  it('房主分享、投票和动态只更新一次预览，HTTP 补拉不重复计数', async () => {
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
  })

  it('被拒绝的频道移除后重新加入仍要等待复核，换账号不继承冷却', async () => {
    const { alerts, ports } = setup()
    ports.watch.mockRejectedValueOnce(new Error('403'))
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(1000)
    alerts.sync([])
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(ports.watch).toHaveBeenCalledTimes(1)
    alerts.reset()
    alerts.sync([target])
    await vi.advanceTimersByTimeAsync(1000)
    expect(ports.watch).toHaveBeenCalledTimes(2)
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
    await vi.advanceTimersByTimeAsync(10_000)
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
