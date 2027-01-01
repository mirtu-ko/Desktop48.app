<script setup lang="ts">
import type { MemberDetail } from '@renderer/utils/member-merge'
import { Loading, StarFilled } from '@element-plus/icons-vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { usePocketFollowSync } from '@renderer/composables/use-pocket-follow'
import EventBus from '@renderer/services/event-bus'
import { useMemberDirectoryStore } from '@renderer/stores/member-directory'
import { useBlockedMembersStore, useFollowedMembersStore } from '@renderer/stores/member-flags'
import { memberCardKey, roomMemberMatches } from '@renderer/utils/member-list'
import { normalizeKeyword } from '@renderer/utils/text-highlight'
import { onClickOutside } from '@vueuse/core'
import { ElMessage } from 'element-plus'
import { computed, onDeactivated, onScopeDispose, ref, shallowRef, watch } from 'vue'

const props = defineProps<{
  openMember: (userId: number, signal: AbortSignal) => Promise<boolean>
}>()

const { listMembers } = useMemberDirectoryStore()
const { ids } = usePocketFollowSync()
const { isFollowed } = useFollowedMembersStore()
const { isBlocked } = useBlockedMembersStore()
const root = ref<HTMLElement>()
const resultsEl = ref<HTMLElement>()
const keyword = ref('')
const query = computed(() => normalizeKeyword(keyword.value))
const members = shallowRef<readonly MemberDetail[]>([])
const loading = ref(false)
const failed = ref(false)
const opening = ref<number>()
const failedAvatars = ref<Set<string>>(new Set())

function markAvatarFailed(src: string) {
  if (!src || failedAvatars.value.has(src))
    return
  const next = new Set(failedAvatars.value)
  next.add(src)
  failedAvatars.value = next
}
let pending: AbortController | undefined
let version = 0

const results = computed(() => roomMemberMatches(
  members.value,
  query.value,
  id => ids.value.has(id) || isFollowed(id),
  isBlocked,
))

async function loadMembers() {
  const request = ++version
  loading.value = true
  failed.value = false
  try {
    const list = await listMembers()
    if (request === version)
      members.value = list
  }
  catch {
    if (request === version)
      failed.value = true
  }
  finally {
    if (request === version)
      loading.value = false
  }
}

// 只在开始搜索或名录更新时读取共享快照，输入过程中只做本地匹配。
watch(() => !!query.value, (active) => {
  if (active)
    void loadMembers()
  else
    members.value = []
})
watch(query, () => {
  if (resultsEl.value)
    resultsEl.value.scrollTop = 0
})
onScopeDispose(EventBus.on('members-updated', () => {
  queueMicrotask(() => {
    if (query.value)
      void loadMembers()
  })
}))

function clearSearch() {
  if (!keyword.value && !pending)
    return
  version++
  pending?.abort()
  pending = undefined
  opening.value = undefined
  keyword.value = ''
}

onClickOutside(root, clearSearch)
onDeactivated(clearSearch)
onScopeDispose(clearSearch)

function onSearchEnter(event: KeyboardEvent) {
  // 输入法确认候选词时也会发出回车，部分环境只标记 keyCode 229。
  if (event.isComposing || event.keyCode === 229 || event.repeat || loading.value || failed.value)
    return
  if (results.value.length === 1) {
    event.preventDefault()
    void choose(results.value[0].member)
  }
}

async function choose(member: MemberDetail) {
  if (pending)
    return
  if (!member.userId) {
    ElMessage.warning('未查询到该成员的大房间')
    return
  }
  const controller = new AbortController()
  pending = controller
  opening.value = member.userId
  try {
    const opened = await props.openMember(member.userId, controller.signal)
    if (opened && !controller.signal.aborted)
      clearSearch()
  }
  catch {
    if (!controller.signal.aborted)
      ElMessage.warning('打开房间失败，请稍后重试')
  }
  finally {
    if (pending === controller) {
      pending = undefined
      opening.value = undefined
    }
  }
}
</script>

<template>
  <div ref="root" class="member-search">
    <div class="search-field">
      <MediaIcon name="search" :size="15" />
      <input
        v-model="keyword"
        aria-label="搜索成员"
        placeholder="搜索成员、拼音或首字母"
        autocomplete="off"
        :readonly="!!opening"
        @keydown.enter.stop="onSearchEnter"
        @keydown.esc.stop="clearSearch"
      >
      <button v-if="keyword" type="button" class="clear" aria-label="清空搜索" @click="clearSearch">
        <MediaIcon name="close" :size="13" />
      </button>
    </div>
    <div v-if="query" ref="resultsEl" class="results detail-scroll" :aria-busy="loading || !!opening">
      <p v-if="loading" role="status">
        正在读取成员名录…
      </p>
      <p v-else-if="failed" role="status">
        名录读取失败
        <el-button link type="primary" size="small" @click="loadMembers">
          重试
        </el-button>
      </p>
      <p v-else-if="!results.length" role="status">
        未找到匹配的成员
      </p>
      <template v-else>
        <button
          v-for="{ member, followed } in results"
          :key="memberCardKey(member)"
          type="button"
          class="match"
          :disabled="!!opening"
          @click="choose(member)"
        >
          <img v-if="member.avatar && !failedAvatars.has(member.avatar)" class="avatar" :src="member.avatar" alt="" loading="lazy" referrerpolicy="no-referrer" @error="markAvatarFailed(member.avatar)">
          <span v-else class="avatar" aria-hidden="true">{{ (member.realName || member.nickname).slice(0, 1) }}</span>
          <span class="identity">
            <span class="ellipsis">{{ member.realName || member.nickname }}</span>
            <small class="ellipsis">{{ [member.groupName, member.teamName].filter(Boolean).join(' · ') || member.nickname }}</small>
          </span>
          <el-icon v-if="opening && opening === member.userId" class="is-loading" aria-label="正在打开">
            <Loading />
          </el-icon>
          <el-icon
            v-else-if="followed"
            class="follow-star"
            :size="16"
            role="img"
            :aria-label="member.userId && ids.has(member.userId) ? '已关注' : '本机收藏'"
          >
            <StarFilled />
          </el-icon>
        </button>
      </template>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use './room-tokens' as *;

.member-search {
  position: relative;
  flex: none;
  margin: auto 12px 10px;
  padding-top: 6px;
}

.search-field,
.match,
.clear {
  display: flex;
  align-items: center;
  border: none;
  border-radius: 9px;
  color: var(--el-text-color-secondary);
  background: transparent;
}

.search-field {
  gap: 7px;
  padding: 0 9px;
  height: 32px;
  background: var(--el-fill-color-light);

  &:focus-within {
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-rooms) 42%, transparent);
  }

  input {
    flex: 1;
    min-width: 0;
    padding: 0;
    border: none;
    outline: none;
    font-size: 12px;
    color: var(--el-text-color-primary);
    background: transparent;

    &::placeholder {
      color: var(--el-text-color-secondary);
    }
  }
}

.clear {
  padding: 4px;
  cursor: pointer;
}

.results {
  position: absolute;
  z-index: 2;
  bottom: 100%;
  inset-inline: 0;
  max-height: min(310px, 50vh);
  overflow-y: auto;
  padding: 5px;
  border-radius: 12px;
  background: var(--el-bg-color-overlay);
  box-shadow:
    var(--shadow-md),
    inset 0 0 0 1px var(--el-border-color-lighter);

  p {
    margin: 14px 0;
    font-size: 12px;
    text-align: center;
    color: var(--el-text-color-secondary);
  }
}

.match {
  width: 100%;
  gap: 8px;
  padding: 6px 8px;
  text-align: left;
  color: var(--el-text-color-primary);
  cursor: pointer;

  &:disabled {
    cursor: progress;
  }
}

.match:hover,
.clear:hover {
  background: var(--el-fill-color-light);
}

.avatar {
  @extend %brand-avatar;

  flex: none;
  width: 30px;
  height: 30px;
  object-fit: cover;
  font-size: 13px;
}

.identity {
  display: grid;
  flex: 1;
  min-width: 0;
  gap: 2px;
  font-size: 13px;

  small {
    font-size: 11px;
    color: var(--el-text-color-secondary);
  }
}

.follow-star {
  flex: none;
  color: var(--color-follow);
}
</style>
