import type { App, Notification, NotificationConstructorOptions } from 'electron'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { registerNotificationProtocol, RoomNotifications } from '../src/main/room-notifications'

const create = vi.fn((options: NotificationConstructorOptions) => {
  const toast = Object.assign(new EventEmitter(), {
    ...options,
    id: options.id ?? randomUUID(),
    toastXml: '',
    show: vi.fn(),
    close: vi.fn(() => toast.emit('close', { reason: 'applicationHidden' })),
  })
  return toast as unknown as Notification
})

const message = {
  type: 'room' as const,
  kind: 'room' as const,
  account: 'a',
  userId: 1,
  channelId: '42',
  title: 'A & B',
  body: '<图片> 😊',
  msgTime: 100,
}

function setup(scheme?: string, closeReplaced = false) {
  const open = vi.fn()
  const notifications = new RoomNotifications(create, open, scheme, closeReplaced)
  function send(notice: Parameters<RoomNotifications['show']>[0] = message) {
    notifications.show(notice)
    const toast = create.mock.results.at(-1)!.value as Notification
    expect(toast.show).toHaveBeenCalledOnce()
    return toast
  }
  return { notifications, open, send }
}

const live = { userId: 1, liveId: '1999000111222333444', startTime: 1798123456789, liveType: 2 }
const liveNotice = { type: 'live' as const, channelId: '42', title: '开播了', live }

function launchUrl(toast: Notification) {
  return toast.toastXml.match(/launch="([^"]+)"/)![1]
}

it('同一房间 5s 内连发静音原地更新，超时后恢复响铃，并复用通知标识与最新正文', () => {
  vi.useFakeTimers()
  vi.setSystemTime(1_760_000_000_000)
  try {
    const { notifications, open, send } = setup('desktop48-alert-dev')
    const first = send()
    expect(first.title).toBe('A & B')
    expect(first.silent).not.toBe(true)
    expect(first.toastXml).not.toContain('<audio')
    first.emit('close', { reason: 'timedOut' })

    // 5s 冷却内：原地替换（非 Linux 不调用 close），计数递增且静音更新。
    vi.advanceTimersByTime(2_000)
    const second = send({ ...message, body: '第二条', msgTime: 102 })
    expect(first.close).not.toHaveBeenCalled()
    expect(second.title).toBe('A & B（2）')
    expect(second.id).toBe(first.id)
    expect(second.silent).toBe(true)
    expect(second.toastXml).toContain('<audio silent="true"/>')
    first.emit('failed', {}, '旧通知延迟失败')
    first.emit('click')
    expect(open).not.toHaveBeenCalled()

    // 超过 5s 冷却：恢复响铃；支持批量 increment 累计条数。
    vi.advanceTimersByTime(4_000)
    const third = send({ ...message, body: '第三条 <3', msgTime: 103, increment: 2 })
    expect(second.close).not.toHaveBeenCalled()
    expect(third.id).toBe(first.id)
    expect(third.title).toBe('A & B（4）')
    expect(third.body).toBe('第三条 <3')
    expect(third.toastXml).toContain('A &amp; B（4）')
    expect(third.toastXml).toContain('第三条 &lt;3')
    expect(third.toastXml).not.toContain('第二条')
    expect(third.silent).not.toBe(true)
    expect(third.toastXml).not.toContain('<audio')

    const url = launchUrl(first)
    expect(launchUrl(third)).toBe(url)
    notifications.handleLaunch([url])
    expect(open).toHaveBeenCalledExactlyOnceWith({ type: 'room', userId: 1 })
    const next = send()
    expect(next.title).toBe('A & B')
    expect(next.silent).not.toBe(true)
    notifications.handleLaunch([url])
    expect(open).toHaveBeenCalledOnce()
  }
  finally {
    vi.useRealTimers()
  }
})

it('仅 Linux 替换旧通知前主动关闭旧 toast，避免 Windows/macOS 原地替换闪烁', () => {
  const linux = setup(undefined, true)
  const first = linux.send()
  const second = linux.send({ ...message, body: '第二条', msgTime: 102 })
  expect(first.close).toHaveBeenCalledOnce()
  expect(second.title).toBe('A & B（2）')
})

it('迟到的补漏只累计条数，不回退最新消息，时间相同时显示后到的一条', () => {
  const { send } = setup()
  send({ ...message, msgTime: 110, body: '最新' })
  send({ ...message, msgTime: 90 })
  const next = send({ ...message, msgTime: 100 })
  expect(next.title).toBe('A & B（3）')
  expect(next.body).toBe('最新')
  expect(send({ ...message, msgTime: 110, body: '同毫秒' }).body).toBe('同毫秒')
})

it('不同账号、成员、大小房间、频道、试发、开播分别计数', () => {
  const { send } = setup()
  const first = send()
  const others = [
    { ...message, account: 'b' },
    { ...message, userId: 2 },
    { ...message, kind: 'small' as const },
    { ...message, channelId: '43' },
    { ...message, test: true },
    liveNotice,
    liveNotice,
  ].map(notice => send(notice))
  expect(send().title).toBe('A & B（2）')
  expect(first.close).not.toHaveBeenCalled()
  for (const toast of others) {
    expect(toast.title).toMatch(/^(?:A & B|开播了)$/)
    expect(toast.id).not.toBe(first.id)
    expect(toast.close).not.toHaveBeenCalled()
  }
})

it('点击、系统关闭和标记已读各自终止本轮，旧事件不能清掉新一轮', () => {
  const { notifications, send } = setup()
  const first = send()
  first.emit('click')
  const second = send()
  expect(second.title).toBe('A & B')
  second.emit('close', { reason: 'userCanceled' })
  const third = send()
  expect(third.title).toBe('A & B')
  notifications.clear('42', 'room')
  const next = send()
  expect(next.title).toBe('A & B')
  third.emit('close', { reason: 'userCanceled' })
  expect(send().title).toBe('A & B（2）')
})

it.each(['room', 'live'] as const)('%s 横幅超时后仍可从 Windows 通知中心点击一次', (type) => {
  const { open, send } = setup()
  const toast = send(type === 'room' ? message : liveNotice)
  toast.emit('close', { reason: 'timedOut' })
  expect(open).not.toHaveBeenCalled()
  toast.emit('click')
  toast.emit('click')
  expect(open).toHaveBeenCalledOnce()
})

it('即时点击横幅后不再保留历史记录', () => {
  const { notifications, open, send } = setup()
  const toast = send()
  toast.emit('click')
  toast.emit('close', { reason: 'timedOut' })
  notifications.clear('42')
  expect(open).toHaveBeenCalledOnce()
  expect(toast.close).not.toHaveBeenCalled()
})

it.each(['userCanceled', 'applicationHidden', undefined])('关闭原因 %s 时不再跳转', (reason) => {
  const { open, send } = setup()
  const toast = send()
  toast.emit('close', { reason })
  toast.emit('click')
  expect(open).not.toHaveBeenCalled()
})

it('撤销房间提醒后旧通知失效，同频道开播提醒仍可点击', () => {
  const { notifications, open, send } = setup()
  const room = send()
  const radio = send(liveNotice)
  for (const toast of [room, radio])
    toast.emit('close', { reason: 'timedOut' })
  notifications.clear('42', 'room')
  expect(room.close).toHaveBeenCalledOnce()
  room.emit('click')
  radio.emit('click')
  expect(open).toHaveBeenCalledExactlyOnceWith({ type: 'live', live })
})

it('历史记录达到上限只淘汰最早超时的通知', () => {
  const { send } = setup()
  const banner = send()
  const history = Array.from({ length: 129 }, () => {
    const toast = send(liveNotice)
    toast.emit('close', { reason: 'timedOut' })
    return toast
  })
  expect(history[0].close).toHaveBeenCalledOnce()
  expect(history[1].close).not.toHaveBeenCalled()
  expect(banner.close).not.toHaveBeenCalled()
})

it('开发版注册协议带项目路径，打包版使用独立协议', () => {
  const app = {
    isPackaged: false,
    getAppPath: () => 'C:/Dev Projects/Desktop48.app',
    isDefaultProtocolClient: vi.fn(() => false),
    setAsDefaultProtocolClient: vi.fn(() => true),
  }
  expect(registerNotificationProtocol(app as unknown as App)).toBe('desktop48-alert-dev')
  expect(app.setAsDefaultProtocolClient).toHaveBeenCalledWith('desktop48-alert-dev', process.execPath, [app.getAppPath()])
  app.isPackaged = true
  expect(registerNotificationProtocol(app as unknown as App)).toBe('desktop48-alert')
  expect(app.setAsDefaultProtocolClient).toHaveBeenLastCalledWith('desktop48-alert', process.execPath, [])
})

it('通过 Windows 协议只消费对应的通知一次，撤销后的链接失效', () => {
  const { notifications, send, open } = setup('desktop48-alert-dev')
  const room = send()
  const radio = send(liveNotice)
  expect(room.toastXml).toContain('activationType="protocol"')
  expect(room.toastXml).toContain('A &amp; B')
  expect(room.toastXml).toContain('&lt;图片&gt; 😊')
  const url = launchUrl(room)
  room.emit('close', { reason: 'timedOut' })
  notifications.handleLaunch([`${url}x`])
  expect(open).not.toHaveBeenCalled()
  notifications.handleLaunch(['electron.exe', '.', url])
  notifications.handleLaunch([url])
  room.emit('click')
  notifications.clear('42')
  notifications.handleLaunch([launchUrl(radio)])
  expect(open).toHaveBeenCalledExactlyOnceWith({ type: 'room', userId: 1 })
})

it('房间原生点击后的协议唤起只补聚焦一次，不消费同一成员的新一轮', () => {
  const { notifications, send, open } = setup('desktop48-alert')
  const first = send()
  first.emit('close', { reason: 'timedOut' })
  first.emit('click')
  const next = send()
  expect(launchUrl(next)).not.toBe(launchUrl(first))
  notifications.handleLaunch([launchUrl(first)])
  notifications.handleLaunch([launchUrl(first)])
  expect(open.mock.calls).toEqual([[{ type: 'room', userId: 1 }], [{ type: 'main' }]])
  notifications.handleLaunch([launchUrl(next)])
  expect(open).toHaveBeenCalledTimes(3)
  expect(open).toHaveBeenLastCalledWith({ type: 'room', userId: 1 })
})

it('通用测试通知在本次运行和重启后都只唤起主窗口', () => {
  const { send, open } = setup('desktop48-alert')
  const toast = send({ type: 'test', title: 'Desktop48', body: 'test', channelId: 'dev-test' })
  toast.emit('click')
  expect(open).toHaveBeenCalledExactlyOnceWith({ type: 'main' })
  const current = setup('desktop48-alert')
  current.notifications.handleLaunch([launchUrl(toast)])
  expect(current.open).toHaveBeenCalledExactlyOnceWith({ type: 'main' })
})

it('重启后从命令行恢复大小房间和电台，链接不带账号、标题或消息内容', () => {
  const previous = setup('desktop48-alert')
  const channelId = '1999000111222333555'
  const urls = [
    previous.send({ ...message, account: 'private-account' }),
    previous.send({ ...message, kind: 'small', channelId, test: true }),
    previous.send({ ...liveNotice, live: { ...live, nickname: '甲', title: '晚间电台' } }),
  ].map(launchUrl)
  expect(urls[0]).toMatch(/^desktop48-alert:\/\/open\/room\/1\?t=\d+$/)
  expect(urls[1]).toContain(`/room/1/${channelId}?`)
  expect(urls[2]).toMatch(/^desktop48-alert:\/\/open\/live\/1\/1999000111222333444\/1798123456789\/2\?t=\d+$/)
  const { notifications, open } = setup('desktop48-alert')
  for (const url of urls) {
    notifications.handleLaunch(['Desktop48.exe', url])
    notifications.handleLaunch(['Desktop48.exe', url])
  }
  expect(open.mock.calls).toEqual([
    [{ type: 'room', userId: 1 }],
    [{ type: 'room', userId: 1, smallChannelId: channelId }],
    [{ type: 'live', live }],
  ])
  expect(previous.open).not.toHaveBeenCalled()
})

it('忽略旧版随机编号和非法参数，普通启动单独处理', () => {
  const { notifications, open } = setup('desktop48-alert')
  const invalid = [
    randomUUID(),
    `live/${randomUUID()}`,
    'room/0',
    'room/9007199254740993',
    'room/1/2?userId=1',
    'room/1/../3',
    'room/4/0',
    'live/1/0/100/1',
    'live/1/2/0/1',
    'live/1/2/100/3',
    'live/1/2/100/1#x',
    'live/1/2/100/1?t=abc',
  ]
  for (const path of invalid)
    expect(notifications.handleLaunch([`desktop48-alert://open/${path}`])).toBe(true)
  expect(notifications.handleLaunch(['Desktop48.exe'])).toBe(false)
  expect(open).not.toHaveBeenCalled()
})

it('本次运行已读或撤销的房间通知不能把主窗口从托盘拉回', () => {
  const { notifications, open, send } = setup('desktop48-alert')
  const toast = send()
  toast.emit('close', { reason: 'timedOut' })
  notifications.clear(message.channelId)
  notifications.handleLaunch([launchUrl(toast)])
  toast.emit('click')
  expect(open).not.toHaveBeenCalled()
})

it.each(['click', 'protocol'])('开播通知先收到 %s 时，统一用链接定位，仅打开一次直播', (first) => {
  const { notifications, open, send } = setup('desktop48-alert')
  const toast = send({ ...liveNotice, live: { ...live, nickname: '甲', title: '仅供显示' } })
  const launch = () => notifications.handleLaunch(['Desktop48.exe', '--allow-file-access-from-files', launchUrl(toast)])
  if (first === 'click')
    toast.emit('click')
  else
    launch()
  expect(open).toHaveBeenCalledExactlyOnceWith({ type: 'live', live })
  launch()
  toast.emit('click')
  expect(open).toHaveBeenCalledOnce()
})

it('macOS 同房间原地替换后，click 命中旧同 id 实例仍能跳转并清理同轮其余实例', () => {
  const { open, send } = setup()
  const first = send()
  const second = send({ ...message, body: '第二条', msgTime: 102 })
  const third = send({ ...message, body: '第三条', msgTime: 103 })
  expect(second.id).toBe(first.id)
  expect(third.id).toBe(first.id)

  // macOS NotificationPresenterMac 按 id 查找可能命中最早的未关闭实例。
  first.emit('click')
  expect(open).toHaveBeenCalledExactlyOnceWith({ type: 'room', userId: 1 })
  expect(first.close).not.toHaveBeenCalled()
  expect(second.close).toHaveBeenCalledOnce()
  expect(third.close).toHaveBeenCalledOnce()

  // 同轮后续重复点击不再重复触发，新一轮重新从 1 计数。
  third.emit('click')
  expect(open).toHaveBeenCalledOnce()
  expect(send().title).toBe('A & B')
})

it('无协议原地替换后，旧实例收到非顶替类 close 终止本轮，applicationHidden 不影响新通知', () => {
  const { notifications, open, send } = setup()
  const first = send()
  const second = send({ ...message, body: '第二条', msgTime: 102 })
  first.emit('close', { reason: 'applicationHidden' })
  // Windows 无协议回退下顶替发出的 applicationHidden 不应终止本轮。
  expect(second.close).not.toHaveBeenCalled()

  const third = send({ ...message, body: '第三条', msgTime: 103 })
  expect(third.title).toBe('A & B（3）')
  // 防御性清理：旧同 id 实例若收到非 applicationHidden / timedOut 的 close（如外部调用 close()），应结束本轮并清理其余实例。
  second.emit('close', {})
  expect(third.close).toHaveBeenCalledOnce()
  third.emit('click')
  expect(open).not.toHaveBeenCalled()
  expect(send().title).toBe('A & B')

  // clear 撤销本轮时应关闭同轮所有未关闭的同 id 实例。
  const a = send()
  const b = send({ ...message, body: '新二条', msgTime: 104 })
  notifications.clear('42', 'room')
  expect(a.close).toHaveBeenCalledOnce()
  expect(b.close).toHaveBeenCalledOnce()
})

it('macOS 同轮原地替换达到上限时换新 id 轮转并回收旧批次，延续计数与点击跳转', () => {
  const { open, send } = setup()
  const batch = Array.from({ length: 64 }, (_, i) =>
    send({ ...message, body: `第 ${i + 1} 条`, msgTime: 100 + i }))
  expect(batch.every(item => item.id === batch[0].id)).toBe(true)
  expect(batch.every(item => (item.close as ReturnType<typeof vi.fn>).mock.calls.length === 0)).toBe(true)

  const rotated = send({ ...message, body: '第 65 条', msgTime: 200 })
  expect(rotated.id).not.toBe(batch[0].id)
  expect(rotated.title).toBe('A & B（65）')
  expect(rotated.body).toBe('第 65 条')
  for (const item of batch)
    expect(item.close).toHaveBeenCalledOnce()

  // 旧批次迟到事件不能影响新批次，新批次点击正常跳转。
  batch[0].emit('click')
  expect(open).not.toHaveBeenCalled()
  rotated.emit('click')
  expect(open).toHaveBeenCalledExactlyOnceWith({ type: 'room', userId: 1 })
})
