<script setup lang="ts">
// 未登录游客的房间双栏视图：仅在 authReady && !loggedIn 时挂载，避免登录态白实例化 useGuestRooms。
import type { PocketRoom } from '@renderer/composables/use-pocket-rooms'
import { ChatDotRound, Refresh, StarFilled, VideoCamera } from '@element-plus/icons-vue'
import RoomListItem from '@renderer/components/rooms/RoomListItem.vue'
import RoomProfileCard from '@renderer/components/rooms/RoomProfileCard.vue'
import RoomsSectionSwitch from '@renderer/components/rooms/RoomsSectionSwitch.vue'
import TeamBadge from '@renderer/components/rooms/TeamBadge.vue'
import LoginGate from '@renderer/components/ui/LoginGate.vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { useGuestRooms } from '@renderer/composables/use-guest-rooms'
import { useMemberTeamPromotionStore } from '@renderer/stores/member-team-promotion'
import { useRoomPinsStore } from '@renderer/stores/room-pins'
import { computed, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

const emit = defineEmits<{
  togglePin: [userId: number, from: 'menu' | 'header', starName: string]
  openDetail: [userId: number]
  roomContextMenu: [room: PocketRoom, event: MouseEvent]
}>()

const router = useRouter()
const route = useRoute()

const gatePoints = [
  { icon: StarFilled, label: '关注同步' },
  { icon: ChatDotRound, label: '房间消息' },
  { icon: VideoCamera, label: '直播回放' },
]

const {
  loading: guestLoading,
  loaded: guestLoaded,
  directoryFailed: guestDirectoryFailed,
  rooms: guestRooms,
  selectedRoom: guestSelectedRoom,
  followBusy: guestFollowBusy,
  refresh: refreshGuestRooms,
  selectRoom: selectGuestRoom,
  unfollow: unfollowGuest,
} = useGuestRooms()

const { displayTeamOf } = useMemberTeamPromotionStore()
const { isRoomPinned } = useRoomPinsStore()

const guestDisplayRooms = computed(() => guestRooms.value.map(room => ({
  ...room,
  pinned: isRoomPinned(room.userId),
  displayTeam: displayTeamOf(room.userId, room.teamName, room.teamColor),
  unreadText: '',
  hint: `查看「${room.nickname}」的资料与房间登录引导`,
  closed: false,
  official: false,
})))
const guestLiveCount = computed(() => guestDisplayRooms.value.filter(room => room.live).length)
const guestSelectedTeam = computed(() => guestSelectedRoom.value
  ? displayTeamOf(guestSelectedRoom.value.userId, guestSelectedRoom.value.teamName, guestSelectedRoom.value.teamColor)
  : { teamName: '', teamColor: '' })
const guestSelectedPinned = computed(() => !!guestSelectedRoom.value && isRoomPinned(guestSelectedRoom.value.userId))

function onToggleGuestPin(userId: number, from: 'menu' | 'header') {
  const starName = guestRooms.value.find(room => room.userId === userId)?.nickname || ''
  emit('togglePin', userId, from, starName)
}

// 游客不支持房间深链：清掉无意义的 ?member= query
watch(() => route.query.member, (value) => {
  const userId = Number(Array.isArray(value) ? value[0] : value)
  if (Number.isFinite(userId) && userId > 0 && route.path === '/rooms')
    void router.replace({ path: '/rooms' })
}, { immediate: true })
</script>

<template>
  <aside class="chat-shell__side rooms-side">
    <header class="chat-shell__side-head">
      <span class="chat-shell__side-icon icon-tile" :style="{ '--tile-color': 'var(--color-rooms)' }">
        <el-icon :size="18"><ChatDotRound /></el-icon>
      </span>
      <div class="chat-shell__side-text">
        <h2 class="chat-shell__side-title">
          关注房间
        </h2>
        <p class="chat-shell__side-sub ellipsis">
          {{ guestDisplayRooms.length }} 位本机关注<template v-if="guestLiveCount">
            · {{ guestLiveCount }} 直播
          </template>
        </p>
      </div>
      <el-tooltip content="刷新本机关注与直播状态" placement="top">
        <el-button
          class="side-refresh"
          size="small"
          circle
          :loading="guestLoading"
          @click="refreshGuestRooms(true)"
        >
          <el-icon v-if="!guestLoading">
            <Refresh />
          </el-icon>
        </el-button>
      </el-tooltip>
    </header>

    <RoomsSectionSwitch active="rooms" />

    <p v-if="guestDirectoryFailed && guestDisplayRooms.length" class="guest-stale-hint">
      成员名录读取失败，当前显示上次结果，可点右上角刷新重试
    </p>

    <div v-if="guestDisplayRooms.length" class="room-list detail-scroll">
      <RoomListItem
        v-for="room in guestDisplayRooms"
        :key="room.userId"
        :room="room"
        :active="guestSelectedRoom?.userId === room.userId"
        @select="selectGuestRoom(room.userId)"
        @contextmenu="emit('roomContextMenu', room, $event)"
      />
    </div>

    <div v-else-if="guestLoading || !guestLoaded" class="side-loading">
      <el-icon class="is-loading" :size="22">
        <Refresh />
      </el-icon>
    </div>

    <div v-else class="side-empty">
      <el-icon :size="30">
        <StarFilled />
      </el-icon>
      <p v-if="guestDirectoryFailed">
        成员名录读取失败
      </p>
      <p v-else>
        还没有本机关注的在团成员
      </p>
      <p class="side-empty-hint">
        {{ guestDirectoryFailed ? '本机关注仍在，点击右上角刷新重试' : '在成员页点「关注」收藏成员；暂休、退团与荣誉毕业生不显示' }}
      </p>
    </div>
  </aside>

  <main class="chat-shell__main rooms-main">
    <template v-if="guestSelectedRoom">
      <header class="chat-shell__main-head">
        <span class="chat-shell__main-avatar">
          <img v-if="guestSelectedRoom.avatar" :src="guestSelectedRoom.avatar" :alt="guestSelectedRoom.nickname" referrerpolicy="no-referrer">
          <span v-else class="chat-shell__main-avatar-fallback">{{ guestSelectedRoom.nickname.slice(0, 1) }}</span>
        </span>
        <div class="chat-shell__main-text">
          <div class="chat-shell__main-name-row">
            <h3 class="chat-shell__main-name">
              {{ guestSelectedRoom.nickname }}
            </h3>
            <span v-if="guestSelectedTeam.teamName" class="main-head-team">
              <TeamBadge
                :team-name="guestSelectedTeam.teamName"
                :team-color="guestSelectedTeam.teamColor"
              />
            </span>
            <span class="guest-tag">游客</span>
            <span v-if="guestSelectedRoom.live" class="main-live-tag">直播中</span>
          </div>
          <p class="chat-shell__main-sub">
            {{ guestSelectedRoom.live?.title || '本机关注 · 游客模式' }}
          </p>
        </div>

        <button
          type="button"
          class="head-pin-btn"
          :class="{ 'is-on': guestSelectedPinned }"
          :aria-label="guestSelectedPinned ? '取消置顶' : '置顶'"
          :title="guestSelectedPinned ? '取消置顶：不再排在左列最前' : '置顶：把该成员排到左列最前'"
          @click="onToggleGuestPin(guestSelectedRoom.userId, 'header')"
        >
          <MediaIcon name="pushpinFilled" :size="13" />
          <span class="head-pin-label">{{ guestSelectedPinned ? '已置顶' : '置顶' }}</span>
        </button>
      </header>

      <div class="main-body">
        <section class="main-chat guest-chat">
          <LoginGate
            color="var(--color-rooms)"
            :icon="ChatDotRound"
            :title="`登录后查看 ${guestSelectedRoom.nickname} 的房间消息`"
            description="房间频道与最新消息需要登录口袋48账号后才能获取；游客模式可查看本机关注成员、成员资料与直播状态。"
            :points="gatePoints"
            @login="router.push('/setting')"
          />
        </section>

        <aside class="rooms-aside detail-scroll">
          <RoomProfileCard
            guest
            :user-id="guestSelectedRoom.userId"
            :nickname="guestSelectedRoom.nickname"
            :avatar="guestSelectedRoom.avatar"
            :team-name="guestSelectedRoom.teamName"
            :team-color="guestSelectedRoom.teamColor"
            :live="guestSelectedRoom.live"
            :local-followed="true"
            :local-follow-busy="guestFollowBusy"
            @toggle-local-follow="unfollowGuest(guestSelectedRoom.userId)"
            @open-detail="emit('openDetail', guestSelectedRoom.userId)"
          />
        </aside>
      </div>
    </template>

    <div v-else class="main-placeholder">
      <el-icon :size="34">
        <ChatDotRound />
      </el-icon>
      <p>从左侧选择一位本机关注的成员</p>
      <p class="main-placeholder-hint">
        {{ guestLoaded ? '游客模式可查看成员资料与直播状态；登录后可查看房间消息' : '正在读取本机关注…' }}
      </p>
    </div>
  </main>
</template>

<style scoped lang="scss">
@use './room-tokens' as *;

.guest-tag {
  @extend %soft-tag;

  --tag-color: var(--color-rooms);
}

.guest-stale-hint {
  margin: 8px 12px 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--el-color-warning);
}
</style>
