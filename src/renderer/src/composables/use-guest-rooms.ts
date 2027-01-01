/**
 * 未登录游客的房间页编排层：只读本机数据（本地关注、本地屏蔽、置顶、成员名录、公共直播状态），
 * 不解析房间频道、不拉预览、不订阅 QChat / 未读，也不读写任何口袋账号态数据。
 *
 * 左列口径：
 * - 只取「本机关注」名单（不合并口袋关注）；
 * - 再按成员名录筛「在团且未毕业」：名录查不到、暂休 / 退团、荣誉毕业生 / 明星殿堂都不展示；
 * - 屏蔽名单照常生效；置顶与直播状态保留（设备级偏好 / 公共读接口）；
 * - 频道解析与最新消息接口必须带有效登录 token，游客阶段不请求，因此条目不携带 preview。
 */
import type { MemberFlag } from '@common/member-flags'
import type { PocketRoom } from '@renderer/composables/use-pocket-rooms'
import EventBus from '@renderer/services/event-bus'
import { useLiveStatusStore } from '@renderer/stores/live-status'
import { useMemberDirectoryStore } from '@renderer/stores/member-directory'
import { useBlockedMembersStore, useFollowedMembersStore } from '@renderer/stores/member-flags'
import { pocketAuthState, refreshPocketAuthState } from '@renderer/stores/pocket-auth'
import { isRoomPinned } from '@renderer/stores/room-pins'
import Constants from '@renderer/utils/constants'
import { debugLog } from '@renderer/utils/debug'
import { isHonoraryMember } from '@renderer/utils/member-stats'
import { ElMessage } from 'element-plus'
import { computed, getCurrentInstance, onActivated, onDeactivated, onMounted, onScopeDispose, ref, watch } from 'vue'

/** 昵称排序用中文 Collator（与登录态列表同口径，只构造一次） */
const zhCollator = new Intl.Collator('zh')

export function useGuestRooms() {
  const { followedMembers, ensureFollowedLoaded, refreshFollowedMembers, unfollowMember } = useFollowedMembersStore()
  const { blockedMembers, ensureBlockedLoaded, isBlocked } = useBlockedMembersStore()
  const { findMemberByUserId } = useMemberDirectoryStore()
  const { liveByUserId, ensureLiveStatusFresh, refreshLiveStatus, acquireLiveStatusPolling } = useLiveStatusStore()

  /** 已通过名录筛选的本地关注成员条目（不含直播与置顶派生态） */
  const baseRooms = ref<PocketRoom[]>([])
  /** 首灌 / 手动刷新中 */
  const loading = ref(false)
  /** 是否已完成过一次首灌（空列表也是有效结果） */
  const loaded = ref(false)
  const loadFailed = ref(false)
  /** 成员名录反查失败：与「没有在团成员」区分，避免把名录故障误报成空列表 */
  const directoryFailed = ref(false)
  /** 页面激活态：决定是否持有共享直播轮询 */
  const pageActive = ref(false)
  /** 当前持有的共享直播轮询释放函数 */
  let releaseLiveStatusPolling: (() => void) | null = null
  /** 反查序号：关注/屏蔽名单连续变化时只认最后一次结果 */
  let rebuildSeq = 0
  /** 首灌与刷新共用序号：旧请求后到不覆盖新状态 */
  let loadSeq = 0
  /** 登录态是否已核对过：核对前不跑游客侧重建，避免把已登录用户当游客拉名录 */
  let authChecked = false

  const loggedIn = computed(() => pocketAuthState.value.loggedIn)

  /** 当前选中的游客成员（独立于账号侧 selectedUserId） */
  const selectedUserId = ref<number | null>(null)

  /** 游客左列条目：叠加实时直播状态与置顶偏好后统一排序 */
  const rooms = computed<PocketRoom[]>(() => {
    const liveMap = liveByUserId.value
    const list = baseRooms.value.map(room => ({
      ...room,
      live: liveMap.get(room.userId) ?? null,
    }))
    return list.sort((a, b) =>
      Number(isRoomPinned(b.userId)) - Number(isRoomPinned(a.userId))
      || Number(!!b.live) - Number(!!a.live)
      || zhCollator.compare(a.nickname, b.nickname))
  })

  const selectedRoom = computed(() =>
    rooms.value.find(room => room.userId === selectedUserId.value) ?? null)

  /** 把一条本地关注反查成房间条目；不符合「在团且未毕业」或查不到返回 null，名录请求失败向上抛 */
  async function resolveEntry(item: MemberFlag): Promise<PocketRoom | null> {
    const userId = Number(item.userId)
    if (!Number.isFinite(userId))
      return null
    const member = await findMemberByUserId(userId)
    // 「在团且未毕业」：必须查得到成员，状态为在团，且不是荣誉毕业生 / 明星殿堂
    if (!member || member.status !== Constants.MemberStatus.Active || isHonoraryMember(member))
      return null
    return {
      userId,
      nickname: member.realName || member.nickname || item.realName || `口袋用户 ${userId}`,
      avatar: member.avatar || '',
      teamName: member.teamName || '',
      teamColor: member.teamColor || '',
      // 游客不解析房间频道、不拉预览：频道与最新消息接口均要求有效登录 token
      serverId: '',
      channelId: '',
      preview: '',
      previewTime: 0,
      live: null,
      followSource: 'local',
    }
  }

  /** 按本地关注 + 屏蔽 + 成员名录重建左列（只读本地/名录，不发房间接口） */
  async function rebuild() {
    const seq = ++rebuildSeq
    const flags = followedMembers.value.filter(item => !isBlocked(item.userId))
    try {
      const resolved = await Promise.all(flags.map(item => resolveEntry(item)))
      if (seq !== rebuildSeq)
        return
      baseRooms.value = resolved.filter((room): room is PocketRoom => room !== null)
      directoryFailed.value = false
      // 选中项已不在列表（取关 / 屏蔽 / 状态变化）：清空中间区
      if (selectedUserId.value !== null && !baseRooms.value.some(room => room.userId === selectedUserId.value))
        selectedUserId.value = null
    }
    catch (error) {
      if (seq !== rebuildSeq)
        return
      // 名录失败不能当成「成员都不在团」：保留上一次成功的列表，用错误态提示重试
      directoryFailed.value = true
      debugLog('guest-rooms', '成员名录反查失败', error)
    }
  }

  /** 首灌：等本地名单就位 → 重建列表；直播状态后台刷新，不阻塞左列 */
  async function load() {
    if (loggedIn.value || loading.value)
      return
    const seq = ++loadSeq
    loading.value = true
    loadFailed.value = false
    try {
      // 先等登录态落库：冷启动首帧 loggedIn 还是 false，避免已登录用户被当成游客读取本机名单
      await refreshPocketAuthState()
      authChecked = true
      if (loggedIn.value)
        return
      if (seq !== loadSeq)
        return
      const results = await Promise.all([ensureFollowedLoaded(), ensureBlockedLoaded()])
      if (seq !== loadSeq)
        return
      if (results.includes(false)) {
        loadFailed.value = true
        return
      }
      await rebuild()
      if (seq !== loadSeq)
        return
      loaded.value = true
    }
    catch (error) {
      if (seq === loadSeq)
        loadFailed.value = true
      debugLog('guest-rooms', '游客关注列表加载失败', error)
    }
    finally {
      if (seq === loadSeq)
        loading.value = false
    }
    void ensureLiveStatusFresh().catch(error => debugLog('guest-rooms', '直播状态拉取失败（无开播标记降级）', error))
  }

  /** 手动刷新：重读本地名单并强制刷新直播状态 */
  async function refresh(forceLive = true) {
    if (loggedIn.value || loading.value)
      return
    const seq = ++loadSeq
    loading.value = true
    loadFailed.value = false
    try {
      const results = await Promise.all([refreshFollowedMembers(), ensureBlockedLoaded()])
      if (seq !== loadSeq)
        return
      if (results.includes(false)) {
        loadFailed.value = true
        return
      }
      await rebuild()
      if (seq !== loadSeq)
        return
      loaded.value = true
      if (forceLive)
        await refreshLiveStatus(true).catch(error => debugLog('guest-rooms', '直播状态刷新失败', error))
    }
    catch (error) {
      if (seq === loadSeq)
        loadFailed.value = true
      debugLog('guest-rooms', '游客关注列表刷新失败', error)
    }
    finally {
      if (seq === loadSeq)
        loading.value = false
    }
  }

  /** 点击左列：仅切换选中，不进入账号侧房间流程 */
  function selectRoom(userId: number) {
    if (rooms.value.some(room => room.userId === userId))
      selectedUserId.value = userId
  }

  const followBusy = ref(false)
  /** 资料卡「移出本机」：成功后列表自动重建；若移出的正是当前选中项，中间区回到占位态 */
  async function unfollow(userId: number) {
    if (followBusy.value)
      return
    const target = rooms.value.find(room => room.userId === userId)
    followBusy.value = true
    try {
      const ok = await unfollowMember(userId)
      if (!ok) {
        ElMessage.error('移出本机失败，请稍后重试')
        return
      }
      if (selectedUserId.value === userId)
        selectedUserId.value = null
      if (target)
        ElMessage.success(`已从本机收藏移出 ${target.nickname}`)
    }
    finally {
      followBusy.value = false
    }
  }

  /** 可见且未登录时持有共享直播轮询；切到登录态 / 离开页面即释放 */
  function syncLiveStatusPolling() {
    const shouldPoll = pageActive.value && !loggedIn.value && rooms.value.length > 0
    if (shouldPoll && !releaseLiveStatusPolling) {
      releaseLiveStatusPolling = acquireLiveStatusPolling()
    }
    else if (!shouldPoll && releaseLiveStatusPolling) {
      releaseLiveStatusPolling()
      releaseLiveStatusPolling = null
    }
  }

  watch([followedMembers, blockedMembers], () => {
    if (authChecked && loaded.value && !loggedIn.value)
      void rebuild()
  }, { immediate: true })

  // 成员名录同步后状态 / 队伍可能变化；游客列表按在团口径筛选，必须跟着重建（seq 保证旧结果不覆盖）
  const onMembersUpdated = () => {
    if (authChecked && loaded.value && !loggedIn.value)
      void rebuild()
  }
  EventBus.on('members-updated', onMembersUpdated)

  watch(loggedIn, (value) => {
    if (value) {
      selectedUserId.value = null
    }
  })

  watch([pageActive, loggedIn, () => rooms.value.length], () => {
    syncLiveStatusPolling()
  }, { immediate: true })

  if (getCurrentInstance()) {
    onActivated(() => {
      pageActive.value = true
    })
    onDeactivated(() => {
      pageActive.value = false
    })
    onMounted(() => {
      if (!pageActive.value)
        pageActive.value = true
    })
  }

  // 页面激活且未登录时首灌一次（keep-alive 下首次进入也会触发 onActivated）
  watch([pageActive, loggedIn], ([active, isLoggedIn], previous) => {
    if (!active)
      return
    if (isLoggedIn) {
      return
    }
    // 未登录态进入页面、或刚从登录态退出：重新读取本机名单
    const wasLoggedIn = previous?.[1] === true
    if (!loaded.value || wasLoggedIn)
      void load()
  }, { immediate: true })

  onScopeDispose(() => {
    loadSeq++
    rebuildSeq++
    EventBus.off('members-updated', onMembersUpdated)
    if (releaseLiveStatusPolling) {
      releaseLiveStatusPolling()
      releaseLiveStatusPolling = null
    }
  })

  return {
    loading,
    loaded,
    loadFailed,
    directoryFailed,
    rooms,
    selectedUserId,
    selectedRoom,
    followBusy,
    pageActive,
    load,
    refresh,
    selectRoom,
    unfollow,
  }
}
