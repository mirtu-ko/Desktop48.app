/**
 * 房间左列名录、快照水合、服务器图标、七级排序、官方号/关闭态与临时房编排。
 */
import type { PocketRoomFollowSource } from '@common/pocket-rooms'
import type { PocketRoomChannel, PocketRoomLastMessage, PocketRoomPermission, PocketServerChannel, PocketServerDetail } from '@preload/ipc-contract'
import type { LiveListItem } from '@renderer/services/api-types'
import type { PocketRoomMessageView } from '@renderer/utils/pocket-room-message'
import type { RoomSnapshotRow } from '@renderer/utils/room-list-snapshot'
import type { PocketRoom, PocketRoomViewMode } from './types'
import { pocketAccountKey } from '@common/pocket-accounts'
import { mergeFollowedIds } from '@common/pocket-rooms'
import { usePocketFollowSync } from '@renderer/composables/use-pocket-follow'
import EventBus from '@renderer/services/event-bus'
import useFloatPlayersStore from '@renderer/stores/float-players'
import { useLiveStatusStore } from '@renderer/stores/live-status'
import { useMemberDirectoryStore } from '@renderer/stores/member-directory'
import { useBlockedMembersStore, useFollowedMembersStore } from '@renderer/stores/member-flags'
import { pocketAuthState, refreshPocketAuthState } from '@renderer/stores/pocket-auth'
import { latestUnreadTimeOf, unreadCountOf, usePocketUnreadStore } from '@renderer/stores/pocket-unread'
import { useRoomPinsStore } from '@renderer/stores/room-pins'
import { debugLog } from '@renderer/utils/debug'
import { pocketAvatarUrl } from '@renderer/utils/pocket-avatar'
import { liveShareTitle, normalizePocketRoomPreview } from '@renderer/utils/pocket-room-message'
import { parseRoomListSnapshot, ROOM_LIST_SNAPSHOT_KEY, serializeRoomListSnapshot } from '@renderer/utils/room-list-snapshot'
import { computed, onScopeDispose, ref, watch } from 'vue'

/** 昵称排序用的中文 Collator（与 localeCompare(x, 'zh') 同口径，但只构造一次） */
const zhCollator = new Intl.Collator('zh')
/** 列表复用窗口：窗口内切回页面不整表重拉（直播 / 预览仍由各自的轮询与镜像维护） */
const LIST_REUSE_MS = 60_000
const TEMPORARY_ROOM_LIMIT = 3

export interface UseRoomDirectoryOptions {
  getSelectedUserId: () => number | null
  getViewMode: () => PocketRoomViewMode
  /** 当前选中成员的小房间所属 server（server/detail 回包允许用于小房间页签/资料卡的判定） */
  getSmallChannelServerId: () => string
  onSelectedRoomRemoved: () => void
  onLoggedOut: () => void
  onAccountChanged: () => void
}

export function useRoomDirectory(options: UseRoomDirectoryOptions) {
  const { refreshFollowedMembers, followedMembers } = useFollowedMembersStore()
  const { blockedMembers, ensureBlockedLoaded, isBlocked } = useBlockedMembersStore()
  const { findMemberByUserId, findOfficialAccount } = useMemberDirectoryStore()
  const { unreadRooms, closedChannels, roomPreviews } = usePocketUnreadStore()
  const { pinnedIds, isRoomPinned } = useRoomPinsStore()
  const {
    liveByUserId,
    liveIdSet,
    refreshLiveStatus,
    ensureLiveStatusFresh,
    acquireLiveStatusPolling,
  } = useLiveStatusStore()

  const rooms = ref<PocketRoom[]>([])
  const loading = ref(false)
  const loadError = ref('')
  const pocketFollowError = ref('')
  const hiddenRoomCount = ref(0)
  // Map 保留首次打开顺序，左列按直播、昵称等重排或重新选中时不改变淘汰顺序。
  const temporaryRooms = new Map<number, PocketRoom>()
  const { ids: pocketFollowIds, sync: syncFollows, syncError: followSyncError } = usePocketFollowSync()

  /** userId → 频道缓存：首灌批量解析后写入（懒解析 / 临时房间单发补入），选中/切回不重复解析 */
  const channelCache = new Map<number, { serverId: string, channelId: string }>()
  /** 进房 room/info 的实时关闭结论，按 channelId 存（大小房间互不污染） */
  const closureOverrides = ref<Record<string, 'open' | 'closed'>>({})
  /** 官方账号 userId：无留言板，jump 退到的直播频道 hasMsgBoard=0 不按关闭判据处理 */
  const officialIds = ref<Set<number>>(new Set())

  /** 频道与 server 元数据（tab 频道名/图标 + 右侧频道资料卡），连同所属 serverId 一起存 */
  const channelMeta = ref<{ serverId: string, detail: PocketServerDetail | null, byId: Map<string, PocketServerChannel> }>({
    serverId: '',
    detail: null,
    byId: new Map(),
  })
  const channelMetaLoading = ref(false)
  /** 每个 server 的详情请求序号：同 server 强制刷新与旧回包交错时，只允许最新请求写入 */
  const channelMetaRequestSeq = new Map<string, number>()

  let loadRequestId = 0
  let lastAccountKey = ''
  let listSignature = ''
  let listLoadedAt = 0
  let sortedUnreadIds = new Set<number>()

  async function loadOfficialIds() {
    try {
      const payload = await window.mainAPI.getAllMembers()
      officialIds.value = new Set((payload?.officials ?? [])
        .map(item => Number(item.userId))
        .filter(id => Number.isFinite(id)))
    }
    catch {
      // 名录读不到就按普通成员处理（宁可显示「已关闭」，也不把真关掉的房间误放出来）
    }
  }
  void loadOfficialIds()
  const onMembersUpdated = () => void loadOfficialIds()
  EventBus.on('members-updated', onMembersUpdated)
  onScopeDispose(() => {
    loadRequestId++
    EventBus.off('members-updated', onMembersUpdated)
  })

  const isOfficialAccount = (userId: number | null): boolean => userId !== null && officialIds.value.has(userId)

  /** 选中中的房间；null = 未选中或已不在列表 */
  const selectedRoom = computed<PocketRoom | null>(
    () => rooms.value.find(room => room.userId === options.getSelectedUserId()) ?? null,
  )

  /** 主进程关闭频道快照 → userId → 关闭前的留言频道 */
  const snapshotClosed = computed(() => {
    const byServer = new Map<string, PocketRoomChannel>()
    for (const item of closedChannels.value) {
      if (!byServer.has(item.serverId))
        byServer.set(item.serverId, { serverId: item.serverId, channelId: item.channelId })
    }
    const byUser = new Map<number, PocketRoomChannel>()
    for (const room of rooms.value) {
      const archive = byServer.get(room.serverId)
      if (archive && archive.channelId !== room.channelId)
        byUser.set(room.userId, archive)
    }
    return byUser
  })

  /** 成员主频道对应的 room/info 实时关闭结论 */
  const bigRoomClosureOverrides = computed(() => {
    const byUser = new Map<number, 'open' | 'closed'>()
    for (const room of rooms.value) {
      const override = closureOverrides.value[room.channelId]
      if (override)
        byUser.set(room.userId, override)
    }
    return byUser
  })

  /** 成员大房间关闭态：undefined = 未关闭，null = 已关闭但还没解析到存档频道 */
  function closureOf(userId: number | null): PocketRoomChannel | null | undefined {
    if (userId === null || isOfficialAccount(userId))
      return undefined
    const override = bigRoomClosureOverrides.value.get(userId)
    if (override === 'open')
      return undefined
    const archive = snapshotClosed.value.get(userId)
    if (archive)
      return archive
    return override === 'closed' ? null : undefined
  }

  function archiveChannelOf(userId: number | null): PocketRoomChannel | null {
    return closureOf(userId) ?? null
  }

  function isRoomClosedOf(userId: number): boolean {
    return closureOf(userId) !== undefined
  }

  function applyRoomClosure(userId: number, channelId: string, closed: boolean): void {
    if (options.getSelectedUserId() !== userId)
      return
    closureOverrides.value = { ...closureOverrides.value, [channelId]: closed ? 'closed' : 'open' }
  }

  function getClosureOverride(channelId: string): 'open' | 'closed' | undefined {
    return closureOverrides.value[channelId]
  }

  function selectedServerMetaOf(): PocketServerDetail | null {
    const room = selectedRoom.value
    if (!room || channelMeta.value.serverId !== room.serverId)
      return null
    return channelMeta.value.detail
  }

  const selectedServerMeta = computed<PocketServerDetail | null>(selectedServerMetaOf)

  function roomChannelNameOf(permission: PocketRoomPermission | null): string {
    const room = selectedRoom.value
    if (!room)
      return ''
    if (channelMeta.value.serverId === room.serverId) {
      const name = channelMeta.value.byId.get(room.channelId)?.channelName
      if (name)
        return name
    }
    if (permission?.channelId === room.channelId && permission.channelName)
      return permission.channelName
    return ''
  }

  function smallChannelNameOf(small: PocketRoomChannel | null, permission: PocketRoomPermission | null): string {
    if (!small)
      return ''
    if (channelMeta.value.serverId === small.serverId) {
      const name = channelMeta.value.byId.get(small.channelId)?.channelName
      if (name)
        return name
    }
    if (permission?.channelId === small.channelId && permission.channelName)
      return permission.channelName
    return small.channelName || ''
  }

  function roomChannelIconOf(): string {
    const room = selectedRoom.value
    if (!room || channelMeta.value.serverId !== room.serverId)
      return ''
    const channel = channelMeta.value.byId.get(room.channelId)
    return channel?.channelCustom?.channelIcon || channel?.icon || ''
  }

  function smallChannelIconOf(small: PocketRoomChannel | null): string {
    if (!small || channelMeta.value.serverId !== small.serverId)
      return ''
    const channel = channelMeta.value.byId.get(small.channelId)
    return channel?.channelCustom?.channelIcon || channel?.icon || ''
  }

  function followSignature(): string {
    const ids = (values: Iterable<number>) => [...values].sort((a, b) => a - b).join(',')
    return [
      pocketAuthState.value.userId,
      ids(followedMembers.value.map(entry => Number(entry.userId))),
      ids(blockedMembers.value.map(entry => Number(entry.userId))),
      ids(pocketFollowIds.value),
    ].join('|')
  }

  function listNeedsReload(): boolean {
    if (loading.value)
      return false
    return rooms.value.length === 0
      || Date.now() - listLoadedAt > LIST_REUSE_MS
      || followSignature() !== listSignature
  }

  function collectUnreadIds(list: PocketRoom[]): Set<number> {
    const ids = new Set<number>()
    for (const room of list) {
      if (unreadCountOf(room.userId) > 0)
        ids.add(room.userId)
    }
    return ids
  }

  /**
   * 左列排序，七级判据：
   * 1. 临时房间；2. 手动置顶；3. 已关闭沉底；4. 在直播；5. 有未读；6. 最新未读时刻降序；7. 中文昵称。
   */
  function sortRooms(list: PocketRoom[]) {
    const keyed = list.map(room => ({
      room,
      temp: Number(!!room.temporary),
      pinned: Number(isRoomPinned(room.userId)),
      closed: Number(isRoomClosedOf(room.userId)),
      live: Number(!!room.live),
      unread: Number(unreadCountOf(room.userId) > 0),
      latest: latestUnreadTimeOf(room.userId),
    }))
    keyed.sort((a, b) =>
      b.temp - a.temp
      || b.pinned - a.pinned
      || a.closed - b.closed
      || b.live - a.live
      || b.unread - a.unread
      || b.latest - a.latest
      || zhCollator.compare(a.room.nickname, b.room.nickname))
    list.splice(0, list.length, ...keyed.map(item => item.room))
    sortedUnreadIds = collectUnreadIds(list)
  }

  function ownsBatchPreview(room: PocketRoom): boolean {
    return !(room.userId === options.getSelectedUserId() && options.getViewMode() === 'room' && !isRoomClosedOf(room.userId))
  }

  function toLastMessageMap(items: PocketRoomLastMessage[]): Map<string, PocketRoomLastMessage> {
    const map = new Map<string, PocketRoomLastMessage>()
    for (const item of items) {
      if (item.channelId)
        map.set(item.channelId, item)
    }
    return map
  }

  async function fetchLastMessageMap(serverIds: string[]): Promise<Map<string, PocketRoomLastMessage>> {
    if (!serverIds.length)
      return new Map<string, PocketRoomLastMessage>()
    try {
      return toLastMessageMap(await window.mainAPI.pocketGetRoomLastMessages(serverIds))
    }
    catch (error) {
      debugLog('pocket-rooms', '房间最新消息拉取失败（无预览降级）', error)
      return new Map<string, PocketRoomLastMessage>()
    }
  }

  function applyRoomPreview(room: PocketRoom, map: Map<string, PocketRoomLastMessage>): void {
    const channelId = archiveChannelOf(room.userId)?.channelId ?? room.channelId
    const last = map.get(channelId)
    if (!last)
      return
    if (last.msgTime > 0) {
      if (last.msgTime < room.previewTime)
        return
      room.previewTime = last.msgTime
    }
    const nextPreview = normalizePocketRoomPreview(last.msgContent)
    if (nextPreview !== room.preview)
      room.preview = nextPreview
  }

  function applyMirrorPreviews(): void {
    if (!rooms.value.length)
      return
    for (const room of rooms.value) {
      if (!ownsBatchPreview(room))
        continue
      applyRoomPreview(room, roomPreviews.value)
    }
  }

  function updateSelectedRoomPreview(userId: number | null, text: string, msgTime: number): void {
    if (userId === null)
      return
    const selected = rooms.value.find(room => room.userId === userId)
    if (selected && msgTime >= selected.previewTime) {
      selected.preview = text
      selected.previewTime = msgTime
    }
  }

  function readSnapshotRows(): RoomSnapshotRow[] {
    try {
      return parseRoomListSnapshot(globalThis.localStorage?.getItem(ROOM_LIST_SNAPSHOT_KEY) ?? null, pocketAccountKey(pocketAuthState.value))
    }
    catch {
      return []
    }
  }

  function saveSnapshotRooms(): void {
    const ownerId = pocketAccountKey(pocketAuthState.value)
    if (!ownerId || !pocketAuthState.value.loggedIn)
      return
    try {
      globalThis.localStorage?.setItem(
        ROOM_LIST_SNAPSHOT_KEY,
        serializeRoomListSnapshot(ownerId, rooms.value.filter(room => !room.temporary)),
      )
    }
    catch {
      // 写不进去（配额 / 隐私模式）只丢持久化：本次会话的列表照常
    }
  }

  function clearSnapshotRooms(): void {
    try {
      globalThis.localStorage?.removeItem(ROOM_LIST_SNAPSHOT_KEY)
    }
    catch {
      // 清不掉也不影响本次会话：水合还要过 ownerId 校验
    }
  }

  function applyRoomAvatar(userId: number, avatar: string): boolean {
    if (!avatar)
      return false
    const room = rooms.value.find(item => item.userId === userId)
    if (!room || room.avatar === avatar)
      return false
    room.avatar = avatar
    return true
  }

  function rememberServerIcon(serverId: string, detail: PocketServerDetail): void {
    const raw = detail.serverIcon || detail.serverDefaultIcon
    if (!raw)
      return
    const avatar = pocketAvatarUrl(raw)
    let changed = false
    for (const room of rooms.value) {
      if (room.serverId === serverId && applyRoomAvatar(room.userId, avatar))
        changed = true
    }
    if (changed)
      saveSnapshotRooms()
  }

  async function refreshRoomAvatars(targetRooms: readonly PocketRoom[], persist: boolean): Promise<void> {
    const candidates = targetRooms.filter(room => !!room.serverId)
    if (!candidates.length)
      return
    const serverIds = [...new Set(candidates.map(room => room.serverId))]
    try {
      const icons = await window.mainAPI.pocketGetRoomServerIcons(serverIds)
      const rawByServer = new Map(icons.map(item => [item.serverId, item.avatar]))
      let changed = false
      for (const room of candidates) {
        const raw = rawByServer.get(room.serverId) ?? ''
        if (!raw)
          continue
        if (applyRoomAvatar(room.userId, pocketAvatarUrl(raw)))
          changed = true
      }
      if (changed && persist)
        saveSnapshotRooms()
    }
    catch (error) {
      debugLog('pocket-rooms', '房间服务器图标获取失败（保留头像兜底）', error)
    }
  }

  function hydrateRoomsFromSnapshot(): void {
    if (rooms.value.length)
      return
    const hydrated: PocketRoom[] = readSnapshotRows()
      .filter(row => !isBlocked(row.userId))
      .map(row => ({ ...row, previewTime: 0, live: null }))
    if (!hydrated.length)
      return
    for (const room of hydrated) {
      if (room.serverId && room.channelId && !channelCache.has(room.userId))
        channelCache.set(room.userId, { serverId: room.serverId, channelId: room.channelId })
    }
    rooms.value = hydrated
    sortedUnreadIds = collectUnreadIds(hydrated)
    debugLog('pocket-rooms', `首帧水合：${hydrated.length} 个房间（快照）`)
  }

  function clearAccountCaches(): void {
    temporaryRooms.clear()
    closureOverrides.value = {}
    channelMeta.value = { serverId: '', detail: null, byId: new Map() }
    channelMetaLoading.value = false
    channelMetaRequestSeq.clear()
  }

  async function ensureChannelMeta(
    serverId: string,
    force = false,
  ): Promise<void> {
    if (!serverId)
      return
    const seq = (channelMetaRequestSeq.get(serverId) ?? 0) + 1
    channelMetaRequestSeq.set(serverId, seq)
    const isLatest = () => channelMetaRequestSeq.get(serverId) === seq
    const apply = (entry: { detail: PocketServerDetail, byId: Map<string, PocketServerChannel> }) => {
      // 完成时重新读取当前归属：不能信任请求发起时捕获的 serverId（快速切房时旧回包会串 server）
      if (!isLatest()
        || (selectedRoom.value?.serverId !== serverId && options.getSmallChannelServerId() !== serverId)) {
        return
      }
      channelMeta.value = { serverId, ...entry }
      channelMetaLoading.value = false
    }
    if (selectedRoom.value?.serverId === serverId)
      channelMetaLoading.value = true
    try {
      const detail = await window.mainAPI.pocketGetServerDetail(serverId, force)
      const byId = new Map(
        detail.channels.filter(item => item.channelId).map(item => [item.channelId, item]),
      )
      apply({ detail, byId })
      if (isLatest())
        rememberServerIcon(serverId, detail)
    }
    catch (error) {
      if (isLatest() && selectedRoom.value?.serverId === serverId)
        channelMetaLoading.value = false
      debugLog('pocket-rooms', '频道资料拉取失败（页签回退通用名）', error)
    }
  }

  function invalidateChannelMeta(serverId: string): void {
    if (!serverId)
      return
    channelMetaRequestSeq.set(serverId, (channelMetaRequestSeq.get(serverId) ?? 0) + 1)
    if (channelMeta.value.serverId === serverId) {
      channelMeta.value = { serverId: '', detail: null, byId: new Map() }
      channelMetaLoading.value = false
    }
  }

  async function loadPocketFollowedIds(fresh: boolean): Promise<number[]> {
    if (await syncFollows(fresh))
      return [...pocketFollowIds.value]
    pocketFollowError.value = followSyncError.value
    return []
  }

  async function loadFollowedIds(fresh: boolean): Promise<{ ids: number[], followSourceOf: Map<number, PocketRoomFollowSource> }> {
    await ensureBlockedLoaded()
    const [pocketIds, localEntries] = await Promise.all([
      loadPocketFollowedIds(fresh),
      refreshFollowedMembers().then(() => followedMembers.value),
    ])
    return mergeFollowedIds(pocketIds, localEntries.map(entry => entry.userId), isBlocked)
  }

  async function fetchLiveMap(force = false): Promise<Map<number, LiveListItem>> {
    await (force ? refreshLiveStatus(true) : ensureLiveStatusFresh())
    return liveByUserId.value
  }

  async function resolveRooms(entries: PocketRoom[]): Promise<Array<{ entry: PocketRoom, channel: PocketRoomChannel }>> {
    const results = await window.mainAPI.pocketGetRoomChannels(entries.map(entry => entry.userId))
    const channelByUser = new Map(results.map(item => [item.userId, item.channel]))
    const resolved: Array<{ entry: PocketRoom, channel: PocketRoomChannel }> = []
    for (const entry of entries) {
      const channel = channelByUser.get(entry.userId)
      if (!channel?.serverId || !channel?.channelId)
        continue
      channelCache.set(entry.userId, channel)
      resolved.push({ entry, channel })
    }
    return resolved
  }

  function removeTemporaryRoom(userId: number): boolean {
    if (!temporaryRooms.delete(userId))
      return false
    channelCache.delete(userId)
    rooms.value = rooms.value.filter(room => room.userId !== userId)
    return true
  }

  function insertTemporaryRoom(room: PocketRoom): void {
    if (rooms.value.some(item => item.userId === room.userId))
      return
    if (temporaryRooms.size >= TEMPORARY_ROOM_LIMIT) {
      const oldest = temporaryRooms.keys().next().value
      // 新房间紧接着会被选中，由正常切房流程统一交接订阅。
      if (oldest !== undefined)
        removeTemporaryRoom(oldest)
    }
    temporaryRooms.set(room.userId, room)
    channelCache.set(room.userId, { serverId: room.serverId, channelId: room.channelId })
    rooms.value.unshift(room)
    sortRooms(rooms.value)
    void refreshRoomAvatars([room], false)
  }

  function closeTemporaryRoom(userId: number): void {
    if (removeTemporaryRoom(userId) && options.getSelectedUserId() === userId)
      options.onSelectedRoomRemoved()
  }

  function dropRoom(userId: number): void {
    const room = rooms.value.find(item => item.userId === userId)
    if (!room || room.temporary)
      return
    rooms.value = rooms.value.filter(item => item.userId !== userId)
    sortedUnreadIds = collectUnreadIds(rooms.value)
    if (options.getSelectedUserId() === userId)
      options.onSelectedRoomRemoved()
    saveSnapshotRooms()
  }

  function setFollowSource(room: PocketRoom, source: PocketRoomFollowSource): void {
    if (temporaryRooms.delete(room.userId))
      room.temporary = false
    room.followSource = source
  }

  function applyRoomFollowSource(userId: number, source: PocketRoomFollowSource | undefined): void {
    const room = rooms.value.find(item => item.userId === userId)
    if (!room)
      return
    if (!source) {
      dropRoom(userId)
      return
    }
    setFollowSource(room, source)
    saveSnapshotRooms()
  }

  async function load(force = false) {
    const requestId = ++loadRequestId
    loading.value = true
    loadError.value = ''
    pocketFollowError.value = ''
    hiddenRoomCount.value = 0
    try {
      await refreshPocketAuthState()
      if (requestId !== loadRequestId)
        return
      if (!pocketAuthState.value.loggedIn) {
        rooms.value = []
        clearAccountCaches()
        options.onLoggedOut()
        lastAccountKey = ''
        clearSnapshotRooms()
        return
      }
      const currentAccountKey = pocketAccountKey(pocketAuthState.value)
      if (lastAccountKey && currentAccountKey !== lastAccountKey) {
        clearAccountCaches()
        options.onAccountChanged()
      }
      lastAccountKey = currentAccountKey
      await ensureBlockedLoaded()
      if (requestId !== loadRequestId)
        return
      hydrateRoomsFromSnapshot()

      const livePromise = fetchLiveMap(force).catch((error) => {
        debugLog('pocket-rooms', '直播状态拉取失败（无开播标记降级）', error)
        return liveByUserId.value
      })
      const { ids, followSourceOf } = await loadFollowedIds(force)
      if (requestId !== loadRequestId)
        return
      const usedSignature = followSignature()
      const liveMap = await livePromise
      if (requestId !== loadRequestId)
        return

      const entries: PocketRoom[] = await Promise.all(ids.map(async (userId): Promise<PocketRoom> => {
        const live = liveMap.get(userId) ?? null
        const member = await findMemberByUserId(userId)
        const official = member ? null : await findOfficialAccount(userId)
        return {
          userId,
          nickname: member?.realName || member?.nickname || official?.name || live?.userInfo?.nickname || `口袋用户 ${userId}`,
          avatar: member?.avatar || official?.avatar || '',
          teamName: member?.teamName || '',
          teamColor: member?.teamColor || '',
          followSource: followSourceOf.get(userId),
          serverId: '',
          channelId: '',
          preview: '',
          previewTime: 0,
          live,
        }
      }))
      if (requestId !== loadRequestId)
        return

      const resolved = await resolveRooms(entries)
      if (requestId !== loadRequestId)
        return
      hiddenRoomCount.value = entries.length - resolved.length

      const persistedByUser = new Map(readSnapshotRows().map(row => [row.userId, row]))
      const nextRooms = resolved.map(({ entry, channel }) => {
        entry.serverId = channel.serverId
        entry.channelId = channel.channelId
        const persisted = persistedByUser.get(entry.userId)
        if (persisted && persisted.serverId === channel.serverId && persisted.avatar)
          entry.avatar = persisted.avatar
        return entry
      })

      for (const room of nextRooms)
        temporaryRooms.delete(room.userId)
      rooms.value = [...temporaryRooms.values(), ...nextRooms]
      sortRooms(rooms.value)
      void refreshRoomAvatars(nextRooms, true)
      const selectedId = options.getSelectedUserId()
      const stillSelected = rooms.value.some(room => room.userId === selectedId)
      if (!stillSelected && selectedId !== null)
        options.onSelectedRoomRemoved()

      // 主进程已有的频道预览可直接复用，缺少首屏数据时再按 server 批量补齐。
      const missingServers = resolved.filter(item => !roomPreviews.value.has(item.channel.channelId))
        .map(item => item.channel.serverId)
      const lastMessageMap = await fetchLastMessageMap([...new Set(missingServers)])
      if (requestId !== loadRequestId)
        return
      for (const room of rooms.value) {
        if (ownsBatchPreview(room)) {
          applyRoomPreview(room, lastMessageMap)
          applyRoomPreview(room, roomPreviews.value)
        }
      }
      saveSnapshotRooms()
      listSignature = usedSignature
      listLoadedAt = Date.now()
      if (force) {
        const serverId = selectedRoom.value?.serverId
        if (serverId)
          void ensureChannelMeta(serverId, true)
      }
    }
    catch (error) {
      if (requestId === loadRequestId) {
        loadError.value = error instanceof Error ? error.message : String(error)
        listLoadedAt = 0
      }
      debugLog('pocket-rooms', '房间列表加载失败', error)
    }
    finally {
      if (requestId === loadRequestId)
        loading.value = false
    }
  }

  function isSharedLiveOnAir(liveId: string): boolean | null {
    if (!liveId || liveIdSet.value === null)
      return null
    return liveIdSet.value.has(liveId)
  }

  function openSharedLive(message: PocketRoomMessageView) {
    if (!message.liveId)
      return
    const { openLive, openPlayback } = useFloatPlayersStore()
    const payload = {
      liveId: message.liveId,
      nickname: message.nick,
      title: liveShareTitle(message.text) || '直播分享',
      startTime: message.liveStartTime || Date.now(),
      liveType: message.liveType || 1,
    }
    if (message.liveIsPlayback || isSharedLiveOnAir(message.liveId) !== true)
      openPlayback(payload)
    else
      openLive(payload)
  }

  watch(liveByUserId, (liveMap) => {
    if (!rooms.value.length || liveIdSet.value === null)
      return
    for (const room of rooms.value)
      room.live = liveMap.get(room.userId) ?? null
    sortRooms(rooms.value)
  }, { immediate: true })

  watch(pinnedIds, () => {
    if (rooms.value.length)
      sortRooms(rooms.value)
  })

  watch(unreadRooms, (snapshot, prevSnapshot) => {
    if (!rooms.value.length)
      return
    const next = collectUnreadIds(rooms.value)
    const bumped = [...next].some((userId) => {
      const key = String(userId)
      return (snapshot[key]?.latestTime ?? 0) > (prevSnapshot?.[key]?.latestTime ?? 0)
    })
    if (bumped || [...next].some(userId => !sortedUnreadIds.has(userId)))
      sortRooms(rooms.value)
    else
      sortedUnreadIds = next
  })

  watch(blockedMembers, () => {
    if (!rooms.value.length)
      return
    const next = rooms.value.filter(room => room.temporary || !isBlocked(room.userId))
    if (next.length === rooms.value.length)
      return
    rooms.value = next
    sortedUnreadIds = collectUnreadIds(next)
    const selectedId = options.getSelectedUserId()
    if (selectedId !== null && !next.some(room => room.userId === selectedId))
      options.onSelectedRoomRemoved()
  })

  watch([followedMembers, () => [...pocketFollowIds.value]], () => {
    if (loading.value || !rooms.value.length || lastAccountKey !== pocketAccountKey(pocketAuthState.value))
      return
    const localIds = new Set(followedMembers.value.map(entry => Number(entry.userId)))
    let changed = false
    for (const room of rooms.value) {
      const inPocket = pocketFollowIds.value.has(room.userId)
      const inLocal = localIds.has(room.userId)
      const source: PocketRoomFollowSource | undefined
        = inPocket && inLocal ? 'both' : inPocket ? 'pocket' : inLocal ? 'local' : undefined
      if (source === room.followSource)
        continue
      changed = true
      if (source)
        setFollowSource(room, source)
      else
        dropRoom(room.userId)
    }
    if (changed)
      saveSnapshotRooms()
  })

  watch(roomPreviews, () => applyMirrorPreviews())

  watch(
    () => closedChannels.value.map(item => `${item.serverId}:${item.channelId}`).join(','),
    () => {
      if (rooms.value.length)
        sortRooms(rooms.value)
      applyMirrorPreviews()
    },
  )

  return {
    rooms,
    loading,
    loadError,
    pocketFollowError,
    hiddenRoomCount,
    selectedRoom,
    selectedServerMeta,
    channelMetaLoading,
    channelCache,
    liveByUserId,
    acquireLiveStatusPolling,
    isOfficialAccount,
    applyRoomClosure,
    getClosureOverride,
    closureOf,
    archiveChannelOf,
    isRoomClosedOf,
    roomChannelNameOf,
    roomChannelIconOf,
    smallChannelNameOf,
    smallChannelIconOf,
    ensureChannelMeta,
    invalidateChannelMeta,
    load,
    listNeedsReload,
    insertTemporaryRoom,
    closeTemporaryRoom,
    applyRoomFollowSource,
    refreshRoomAvatars,
    updateSelectedRoomPreview,
    isSharedLiveOnAir,
    openSharedLive,
    clearAccountCaches,
  }
}
