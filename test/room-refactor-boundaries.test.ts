import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { expectSourceContains, expectSourceMatch, expectSourceNotContains, expectSourceNotMatch, normalizeNewlines } from './helpers/source'

function readSource(relativePath: string): string {
  return normalizeNewlines(readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8'))
}

describe('房间模块重构边界守卫', () => {
  it('主进程未读模块拆分为无环单向依赖：pocket-unread → pocket-unread-marks → pocket-room-alert-prefs → pocket-room-registry → pocket-unread-store', () => {
    const store = readSource('../src/main/pocket48/pocket-unread-store.ts')
    const registry = readSource('../src/main/pocket48/pocket-room-registry.ts')
    const alertPrefs = readSource('../src/main/pocket48/pocket-room-alert-prefs.ts')
    const marks = readSource('../src/main/pocket48/pocket-unread-marks.ts')
    const unread = readSource('../src/main/pocket48/pocket-unread.ts')

    expectSourceNotContains(store, './pocket-room-registry')
    expectSourceNotContains(store, './pocket-room-alert-prefs')
    expectSourceNotContains(store, './pocket-unread-marks')
    expectSourceNotContains(store, './pocket-unread\'')
    expectSourceContains(registry, './pocket-unread-store')
    expectSourceNotContains(registry, './pocket-room-alert-prefs')
    expectSourceNotContains(registry, './pocket-unread-marks')
    expectSourceNotContains(registry, './pocket-unread\'')
    expectSourceContains(alertPrefs, './pocket-unread-store')
    expectSourceContains(alertPrefs, './pocket-room-registry')
    expectSourceNotContains(alertPrefs, './pocket-unread-marks')
    expectSourceNotContains(alertPrefs, './pocket-unread\'')
    expectSourceContains(marks, './pocket-unread-store')
    expectSourceContains(marks, './pocket-room-registry')
    expectSourceContains(marks, './pocket-room-alert-prefs')
    expectSourceNotContains(marks, './pocket-unread\'')
    expectSourceContains(unread, './pocket-unread-store')
    expectSourceContains(unread, './pocket-room-registry')
    expectSourceContains(unread, './pocket-room-alert-prefs')
    expectSourceContains(unread, './pocket-unread-marks')
    // pocket-auth 必须走 barrel 运行时导入，保证单测 mock 生效（允许 import type）
    const hasRuntimeImport = (source: string, specifier: string) =>
      source.split('\n').some(line =>
        line.startsWith('import ') && !line.startsWith('import type ') && line.includes(`'${specifier}'`),
      )
    for (const source of [store, registry, alertPrefs, marks, unread]) {
      expect(hasRuntimeImport(source, './pocket-room-api')).toBe(false)
      expect(hasRuntimeImport(source, './pocket-auth-core')).toBe(false)
    }
  })

  it('编排层通过 WritableComputedRef 消除 suppressScopeReload，并使用 ChannelSession 一等对象', () => {
    const facade = readSource('../src/renderer/src/composables/use-pocket-rooms.ts')
    const session = readSource('../src/renderer/src/composables/rooms/use-room-message-session.ts')

    const stripComments = (source: string) =>
      source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    expectSourceNotContains(stripComments(facade), 'suppressScopeReload')
    expectSourceNotContains(stripComments(session), 'suppressScopeReload')
    expectSourceContains(session, 'export interface ChannelSession')
    expectSourceContains(session, 'const activeSession = shallowRef<ChannelSession | null>(null)')
    expectSourceContains(session, 'function setDefaultScope(next: PocketRoomMessageScope)')
    expectSourceMatch(session, /const messageScope = computed<PocketRoomMessageScope>\(\{[\s\S]*set: \(next\) => \{/)
    expectSourceContains(facade, 'session.setDefaultScope(')
  })

  it('弹层共用消息列表区分「房主」与串门「成员」，并按消息 id 索引图片', () => {
    const list = readSource('../src/renderer/src/components/rooms/RoomDialogMessageList.vue')
    const dateDialog = readSource('../src/renderer/src/components/rooms/RoomDateDialog.vue')
    const essenceDialog = readSource('../src/renderer/src/components/rooms/RoomEssenceDialog.vue')

    expectSourceContains(list, 'String(props.ownerUserId) === message.userId ? \'房主\' : \'成员\'')
    expectSourceContains(list, 'imageIndexById.get(item.id) ?? 0')
    expectSourceNotContains(list, 'imageUrls.indexOf(')
    expectSourceContains(dateDialog, '<RoomDialogMessageList')
    expectSourceContains(essenceDialog, '<RoomDialogMessageList')
  })

  it('拆分后的房间视图组件保持顶层解构，且按登录态隔离挂载', () => {
    const roomsPage = readSource('../src/renderer/src/pages/Rooms.vue')
    const authPane = readSource('../src/renderer/src/components/rooms/AuthenticatedRoomsPane.vue')
    const guestPane = readSource('../src/renderer/src/components/rooms/GuestRoomsPane.vue')
    const gateCard = readSource('../src/renderer/src/components/rooms/RoomSmallGateCard.vue')

    expectSourceContains(roomsPage, '<AuthenticatedRoomsPane')
    expectSourceContains(roomsPage, '<GuestRoomsPane')
    expectSourceNotContains(roomsPage, 'usePocketRooms(')
    expectSourceNotContains(roomsPage, 'useGuestRooms(')
    expectSourceContains(authPane, '<RoomSmallGateCard')
    expectSourceNotMatch(authPane, /\b(?:directory|session|gate|qchat)\./)
    expectSourceMatch(guestPane, /const\s+\{[\s\S]*?\}\s*=\s*useGuestRooms\(\)/)
    const guestTemplate = guestPane.slice(guestPane.indexOf('<template>'))
    expectSourceNotMatch(guestTemplate, /\bguestRooms\.value/)
    expectSourceContains(gateCard, 'trackEvent(\'room:unlock_small\'')
  })

  it('room-tokens.scss 收敛共享占位符，RoomListItem 与 RoomMessageRow 不再重复定义', () => {
    const tokens = readSource('../src/renderer/src/components/rooms/room-tokens.scss')
    const listItem = readSource('../src/renderer/src/components/rooms/RoomListItem.vue')
    const messageRow = readSource('../src/renderer/src/components/rooms/RoomMessageRow.vue')

    expectSourceContains(tokens, '%brand-avatar')
    expectSourceContains(tokens, '%soft-tag')
    expectSourceContains(tokens, '%mini-pill')
    expectSourceContains(listItem, '@use \'./room-tokens\' as *;')
    expectSourceNotContains(listItem, '%brand-avatar {')
    expectSourceNotContains(listItem, '%soft-tag {')
    expectSourceContains(messageRow, '@use \'./room-tokens\' as *;')
    expectSourceNotContains(messageRow, '%brand-avatar {')
    expectSourceNotContains(messageRow, '%mini-pill {')
  })
})
