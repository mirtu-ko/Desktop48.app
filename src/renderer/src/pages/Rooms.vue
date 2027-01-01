<script setup lang="ts">
// 口袋「房间」页路由入口：按登录态分别挂载 AuthenticatedRoomsPane / GuestRoomsPane，
// 共享置顶切换、右键菜单 Teleport 浮层、成员详情抽屉与房间双栏布局样式。
import type { RoomMenuItem, RoomMenuTarget } from '@renderer/components/rooms/RoomMessageMenu.vue'
import type { PocketRoom } from '@renderer/composables/use-pocket-rooms'
import { pocketAccountKey } from '@common/pocket-accounts'
import { Check, Refresh } from '@element-plus/icons-vue'
import AuthenticatedRoomsPane from '@renderer/components/rooms/AuthenticatedRoomsPane.vue'
import GuestRoomsPane from '@renderer/components/rooms/GuestRoomsPane.vue'
import RoomMessageMenu from '@renderer/components/rooms/RoomMessageMenu.vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import MemberDetailCard from '@renderer/components/ui/MemberDetailCard.vue'
import { useMemberDetail } from '@renderer/composables/use-member-detail'
import { pocketAuthState, refreshPocketAuthState } from '@renderer/stores/pocket-auth'
import { markRoomRead, unreadChannelOf } from '@renderer/stores/pocket-unread'
import { useRoomPinsStore } from '@renderer/stores/room-pins'
import { trackEvent } from '@renderer/utils/umami'
import { useDocumentVisibility } from '@vueuse/core'
import { computed, h, onActivated, onDeactivated, onMounted, ref, shallowRef, watch } from 'vue'

const loggedIn = computed(() => pocketAuthState.value.loggedIn)
const authReady = ref(pocketAuthState.value.loggedIn)
const pageActive = ref(true)
const docVisibility = useDocumentVisibility()
const pageVisible = computed(() => pageActive.value && docVisibility.value === 'visible')

onMounted(async () => {
  await refreshPocketAuthState()
  authReady.value = true
})
onActivated(() => {
  pageActive.value = true
})
onDeactivated(() => {
  pageActive.value = false
  closeMenu()
})

const { isRoomPinned, toggleRoomPin } = useRoomPinsStore()
const {
  selectedMember,
  detailFollowed,
  detailBlocked,
  openMemberDetail,
  closeMemberDetail,
  toggleFollowMember,
  toggleBlockMember,
} = useMemberDetail()

interface ActiveMenu {
  x: number
  y: number
  target: RoomMenuTarget
}

const menu = shallowRef<ActiveMenu | null>(null)
watch(() => pocketAccountKey(pocketAuthState.value), closeMenu)

/** 全页唯一置顶写入口与埋点 */
function onToggleRoomPin(userId: number, from: 'menu' | 'header', starName: string) {
  const action = isRoomPinned(userId) ? 'unpin' : 'pin'
  toggleRoomPin(userId)
  trackEvent('room:pin', { action, from, starName })
}

const PinIcon = () => h(MediaIcon, { name: 'roomPinFilled' })

function roomMenuItems(room: PocketRoom): RoomMenuItem[] {
  const pinned = isRoomPinned(room.userId)
  const items: RoomMenuItem[] = [{
    key: pinned ? 'unpin' : 'pin',
    label: pinned ? '取消置顶' : '置顶',
    icon: PinIcon,
    run: () => onToggleRoomPin(room.userId, 'menu', room.nickname),
  }]
  if (!loggedIn.value)
    return items
  const unread = unreadChannelOf(room.userId)
  if (unread.big > 0)
    items.push({ key: 'read-room', label: '大房间标为已读', icon: Check, run: () => markRoomRead(room.userId, 'room') })
  if (unread.small > 0)
    items.push({ key: 'read-small', label: '小房间标为已读', icon: Check, run: () => markRoomRead(room.userId, 'small') })
  return items
}

const menuItems = computed<RoomMenuItem[]>(() => {
  const current = menu.value
  if (!current)
    return []
  return current.target.kind === 'message'
    ? current.target.items
    : roomMenuItems(current.target.room)
})

function onOpenMenu(event: MouseEvent, target: ActiveMenu['target']) {
  menu.value = { x: event.clientX, y: event.clientY, target }
}

function onRoomContextMenu(room: PocketRoom, event: MouseEvent) {
  event.preventDefault()
  onOpenMenu(event, { kind: 'room', room })
}

function closeMenu() {
  menu.value = null
}

function onMenuPick(item: RoomMenuItem) {
  closeMenu()
  item.run()
}
</script>

<template>
  <div class="page-root chat-shell rooms-page" :class="{ 'is-paused': !pageVisible }">
    <AuthenticatedRoomsPane
      v-if="authReady && loggedIn"
      @toggle-pin="onToggleRoomPin"
      @open-detail="userId => openMemberDetail(userId, 'room')"
      @open-menu="onOpenMenu"
      @close-menu="closeMenu"
    />

    <GuestRoomsPane
      v-else-if="authReady"
      @toggle-pin="onToggleRoomPin"
      @open-detail="userId => openMemberDetail(userId, 'room')"
      @room-context-menu="onRoomContextMenu"
    />

    <div v-else class="main-placeholder" role="status">
      <el-icon class="is-loading" :size="22">
        <Refresh />
      </el-icon>
    </div>

    <RoomMessageMenu
      v-if="menu"
      :x="menu.x"
      :y="menu.y"
      :items="menuItems"
      @pick="onMenuPick"
      @close="closeMenu"
    />

    <MemberDetailCard
      :member="selectedMember"
      :blocked="detailBlocked"
      :followed="detailFollowed"
      @close="closeMemberDetail"
      @toggle-block="toggleBlockMember"
      @toggle-follow="toggleFollowMember"
    />
  </div>
</template>

<style lang="scss">
@use '../components/rooms/room-layout';
</style>
