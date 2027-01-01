<script setup lang="ts">
// 未登录游客的房间双栏视图：仅在 authReady && !loggedIn 时挂载，避免登录态白实例化 useGuestRooms。
import type { PocketRoom } from '@renderer/composables/use-pocket-rooms'
import { ChatDotRound, Refresh, StarFilled, VideoCamera } from '@element-plus/icons-vue'
import RoomDirectoryList from '@renderer/components/rooms/RoomDirectoryList.vue'
import RoomListItem from '@renderer/components/rooms/RoomListItem.vue'
import RoomProfileCard from '@renderer/components/rooms/RoomProfileCard.vue'
import RoomWorkspace from '@renderer/components/rooms/RoomWorkspace.vue'
import TeamBadge from '@renderer/components/rooms/TeamBadge.vue'
import LoginGate from '@renderer/components/ui/LoginGate.vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { useGuestRooms } from '@renderer/composables/use-guest-rooms'
import { useMemberTeamPromotionStore } from '@renderer/stores/member-team-promotion'
import { useRoomPinsStore } from '@renderer/stores/room-pins'
import { ElMessage } from 'element-plus'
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
  loadFailed: guestLoadFailed,
  load: loadGuestRooms,
  directoryFailed: guestDirectoryFailed,
  rooms: guestRooms,
  selectedRoom: guestSelectedRoom,
  followBusy: guestFollowBusy,
  refresh: refreshGuestRooms,
  selectRoom: selectGuestRoom,
  unfollow: unfollowGuest,
} = useGuestRooms()

const guestError = computed(() => guestLoadFailed.value ? '本机关注读取失败' : guestDirectoryFailed.value ? '成员名录读取失败' : '')
const guestPending = computed(() => guestLoading.value || (!guestLoaded.value && !guestLoadFailed.value))
function reloadGuestRooms() {
  if (guestLoaded.value)
    void refreshGuestRooms(true)
  else
    void loadGuestRooms()
}

const { displayTeamOf } = useMemberTeamPromotionStore()
const { isRoomPinned } = useRoomPinsStore()

const guestDisplayRooms = computed(() => guestRooms.value.map(room => ({
  ...room,
  pinned: isRoomPinned(room.userId),
  displayTeam: displayTeamOf(room.userId, room.teamName, room.teamColor),
  unreadText: '',
  closed: false,
  official: false,
})))
const guestLiveCount = computed(() => guestDisplayRooms.value.filter(room => room.live).length)
const guestSelectedTeam = computed(() => guestSelectedRoom.value
  ? displayTeamOf(guestSelectedRoom.value.userId, guestSelectedRoom.value.teamName, guestSelectedRoom.value.teamColor)
  : { teamName: '', teamColor: '' })
const guestSelectedPinned = computed(() => !!guestSelectedRoom.value && isRoomPinned(guestSelectedRoom.value.userId))

async function openGuestMember(userId: number) {
  if (!guestRooms.value.some(room => room.userId === userId)) {
    ElMessage.info('登录口袋48账号后才能打开临时房间')
    return false
  }
  selectGuestRoom(userId)
  return true
}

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
    <RoomDirectoryList :rooms="guestDisplayRooms" :open-member="openGuestMember">
      <template #heading>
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
      </template>
      <template #actions>
        <el-tooltip content="刷新本机关注与直播状态" placement="top">
          <el-button
            class="side-refresh"
            size="small"
            circle
            :loading="guestLoading"
            aria-label="刷新本机关注与直播状态"
            @click="reloadGuestRooms"
          >
            <el-icon v-if="!guestLoading">
              <Refresh />
            </el-icon>
          </el-button>
        </el-tooltip>
      </template>
      <template #notice>
        <p v-if="guestError && guestDisplayRooms.length" class="guest-stale-hint">
          {{ guestError }}，当前显示上次结果，可刷新重试
        </p>
      </template>
      <template #default="{ room }">
        <RoomListItem
          :room="room"
          :active="guestSelectedRoom?.userId === room.userId"
          @select="selectGuestRoom(room.userId)"
          @contextmenu="emit('roomContextMenu', room, $event)"
        />
      </template>
      <template #empty>
        <div v-if="guestPending" class="side-loading">
          <el-icon class="is-loading" :size="22">
            <Refresh />
          </el-icon>
        </div>

        <div v-else class="side-empty">
          <el-icon :size="30">
            <StarFilled />
          </el-icon>
          <template v-if="guestError">
            <p>{{ guestError }}</p>
            <el-button size="small" @click="reloadGuestRooms">
              重新加载
            </el-button>
          </template>
          <template v-else>
            <p>暂无可显示的本机关注</p>
            <p class="side-empty-hint">
              游客模式仅显示本机关注的在团成员
            </p>
          </template>
        </div>
      </template>
    </RoomDirectoryList>
  </aside>

  <main class="chat-shell__main rooms-main">
    <RoomWorkspace
      v-if="guestSelectedRoom"
      :user-id="guestSelectedRoom.userId"
      :nickname="guestSelectedRoom.nickname"
      :avatar="guestSelectedRoom.avatar"
      :subtitle="guestSelectedRoom.live?.title || '本机关注 · 游客模式'"
    >
      <template #badges>
        <span v-if="guestSelectedTeam.teamName" class="main-head-team">
          <TeamBadge
            :team-name="guestSelectedTeam.teamName"
            :team-color="guestSelectedTeam.teamColor"
          />
        </span>
        <span class="guest-tag">游客</span>
        <span v-if="guestSelectedRoom.live" class="main-live-tag">直播中</span>
      </template>

      <template #header>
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
      </template>

      <template #chat="{ drawerOpen }">
        <section :inert="drawerOpen" class="main-chat guest-chat">
          <LoginGate
            color="var(--color-rooms)"
            :icon="ChatDotRound"
            :title="`登录后查看 ${guestSelectedRoom.nickname} 的房间消息`"
            description="房间频道与最新消息需要登录口袋48账号后才能获取；游客模式可查看本机关注成员、成员资料与直播状态。"
            :points="gatePoints"
            @login="router.push('/setting')"
          />
        </section>
      </template>

      <template #details>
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
      </template>
    </RoomWorkspace>

    <div v-else class="main-placeholder">
      <el-icon :size="34">
        <ChatDotRound />
      </el-icon>
      <p v-if="!guestDisplayRooms.length && guestPending" role="status">
        正在读取本机关注…
      </p>
      <template v-else>
        <p v-if="guestDisplayRooms.length">
          从左侧选择成员，查看资料与直播状态
        </p>
        <p v-else-if="guestError">
          {{ guestError }}，请在左侧重试
        </p>
        <p v-else>
          浏览成员资料，或登录后查看房间消息
        </p>
        <div>
          <el-button v-if="!guestDisplayRooms.length && !guestError" size="small" @click="router.push('/members')">
            浏览成员
          </el-button>
          <el-button size="small" @click="router.push('/setting')">
            去设置登录
          </el-button>
        </div>
      </template>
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
