import type { PocketRoomAlerts } from '@preload/ipc-contract'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import { useRoomAlertManager } from '../src/renderer/src/composables/use-room-alert-manager'
import { pocketAuthState } from '../src/renderer/src/stores/pocket-auth'
import { usePocketUnreadStore } from '../src/renderer/src/stores/pocket-unread'

vi.mock('element-plus', () => ({ ElMessage: { error: vi.fn() } }))

const { roomAlerts } = usePocketUnreadStore()
const member = { userId: 1, name: '成员甲', smallUnlocked: true }
const list = vi.fn(async () => roomAlerts.value[1] ? [member] : [])
const save = vi.fn(async (_key: string, id: number, prefs: PocketRoomAlerts) => {
  roomAlerts.value = prefs.room || prefs.live || prefs.small ? { [id]: prefs } : {}
})
let scope: ReturnType<typeof effectScope>

beforeEach(() => {
  scope = effectScope()
  vi.stubGlobal('window', { mainAPI: { pocketRoomAlertMembers: list, pocketSetRoomAlerts: save } })
  pocketAuthState.value = { ...pocketAuthState.value, loggedIn: true, accountId: 'a' }
  roomAlerts.value = { 1: { room: true, live: false } }
})

afterEach(() => {
  scope.stop()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe('设置中的成员消息通知', () => {
  it('取消最后一项立即保存，本次保留原行，能勾回，关闭再打开才过滤', async () => {
    const manager = scope.run(useRoomAlertManager)!
    await manager.open()
    expect(list).toHaveBeenCalledExactlyOnceWith()
    await manager.toggle(member, 'room')
    expect(roomAlerts.value).toEqual({})
    expect(manager.members.value).toEqual([member])
    await manager.toggle(member, 'small')
    await manager.toggle(member, 'live')
    expect(roomAlerts.value[1]).toEqual({ room: false, small: true, live: true })
    await manager.toggle(member, 'live')
    await manager.toggle(member, 'small')
    expect(manager.members.value).toEqual([member])
    expect(list).toHaveBeenCalledTimes(1)
    manager.visible.value = false
    await manager.open()
    expect(manager.members.value).toEqual([])
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('未解锁时仍能关闭已保存的小房间提醒，不能重新开启', async () => {
    const locked = { ...member, smallUnlocked: false }
    list.mockResolvedValueOnce([locked])
    roomAlerts.value[1].small = true
    const manager = scope.run(useRoomAlertManager)!
    await manager.open()
    await manager.toggle(locked, 'small')
    await manager.toggle(locked, 'small')
    expect(save).toHaveBeenCalledTimes(1)
    expect(roomAlerts.value[1]).toEqual({ room: true, live: false, small: false })
  })

  it('保存失败保持原勾选并释放行锁，换号后清掉名单并丢弃旧请求', async () => {
    const manager = scope.run(useRoomAlertManager)!
    await manager.open()
    save.mockRejectedValueOnce(new Error('保存失败'))
    await Promise.all([manager.toggle(member, 'room'), manager.toggle(member, 'live')])
    expect(save).toHaveBeenCalledTimes(1)
    expect(roomAlerts.value[1].room).toBe(true)
    expect(manager.saving.size).toBe(0)
    pocketAuthState.value.accountId = 'b'
    expect(manager.visible.value).toBe(false)
    expect(manager.members.value).toEqual([])
    const pending = manager.open()
    pocketAuthState.value.accountId = 'c'
    await pending
    expect(manager.visible.value).toBe(false)
    expect(manager.members.value).toEqual([])
  })
})
