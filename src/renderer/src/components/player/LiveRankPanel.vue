<script setup lang="ts">
import type { PocketCohostUser, PocketRankUser } from '@renderer/utils/pocket-chat-message'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { useLivePanelExpansion } from '@renderer/composables/use-live-panel-visibility'
import Tools from '@renderer/utils/tools'
import { formatViewNum } from '@renderer/utils/view-num'
import { computed, reactive, watch } from 'vue'

const props = defineProps<{
  rankUsers: PocketRankUser[]
  cohostUsers: PocketCohostUser[]
  panelSource: 'rank' | 'cohost'
  liveAllMoney: number
  visible: boolean
  position: Record<string, string>
  hasRotateActions: boolean
  hasRecordAction: boolean
}>()

const emit = defineEmits<{
  'labelChange': [label: string]
  'update:panelSource': [source: 'rank' | 'cohost']
}>()

const rankPanel = useLivePanelExpansion()
/** 加载失败的榜单头像（按「数据源:userId」记账）：回退首字母占位 */
const failedRankAvatars = reactive(new Set<string>())

/** 数据源偏好由父组件持有，避免重建流卸载面板时重置用户选择；无连麦数据时回退互动榜 */
const activePanelSource = computed<'rank' | 'cohost'>(() => {
  if (props.panelSource === 'cohost' && props.cohostUsers.length)
    return 'cohost'
  if (props.panelSource === 'rank' && props.rankUsers.length)
    return 'rank'
  return props.cohostUsers.length ? 'cohost' : 'rank'
})
const activePanelLabel = computed(() => activePanelSource.value === 'cohost' ? '连麦榜' : '互动榜')
const canSwitchPanelSource = computed(() => props.cohostUsers.length > 0 && props.rankUsers.length > 0)

watch(activePanelLabel, label => emit('labelChange', label), { immediate: true })

// 换场清榜时一并清头像失败记录（panelSource 复位在父组件监听，避免卸载期间漏接）
watch(() => props.rankUsers.length, (len) => {
  if (!len)
    failedRankAvatars.clear()
})
watch(() => props.cohostUsers.length, (len) => {
  if (!len)
    failedRankAvatars.clear()
})

interface LivePanelUser {
  userId: string
  userName: string
  avatar: string
  level?: number
  money?: number
  score?: number
}

const panelUsers = computed<LivePanelUser[]>(() => {
  if (activePanelSource.value === 'cohost') {
    return props.cohostUsers.map(user => ({
      userId: user.userId,
      userName: user.userName,
      avatar: user.avatar,
      score: user.score,
    }))
  }
  return props.rankUsers.map(user => ({
    userId: user.userId,
    userName: user.userName,
    avatar: user.avatar,
    level: user.level,
    money: user.money,
  }))
})

function selectPanelSource(source: 'rank' | 'cohost') {
  if (props.panelSource === source)
    return
  emit('update:panelSource', source)
  failedRankAvatars.clear()
}

function formatCohostScore(score: number) {
  if (!Number.isFinite(score) || score <= 0)
    return '0'
  return score >= 10000 ? `${(score / 10000).toFixed(1)}w` : String(Math.floor(score))
}

function panelAvatarKey(user: LivePanelUser, index: number) {
  return `${activePanelSource.value}:${user.userId || index}`
}
</script>

<template>
  <div
    v-if="panelUsers.length"
    class="live-panels"
    :class="{ 'has-rotate-actions': hasRotateActions, 'has-record-action': hasRecordAction }"
    :style="position"
    @dblclick.stop
  >
    <template v-if="visible">
      <button
        v-if="!rankPanel.expanded.value"
        :ref="rankPanel.toggleEl"
        type="button"
        class="live-panel-summary"
        :title="liveAllMoney > 0 ? `展开${activePanelLabel}，本场累计礼物 ${liveAllMoney.toLocaleString()}` : `展开${activePanelLabel}`"
        :aria-label="`展开${activePanelLabel}，共 ${panelUsers.length} 人${liveAllMoney > 0 ? `，本场累计礼物 ${liveAllMoney.toLocaleString()}` : ''}`"
        aria-expanded="false"
        @click="rankPanel.toggle"
      >
        <MediaIcon name="trophy" class="live-panel-summary__icon" />
        <span class="rank-collapsed__avatars" aria-hidden="true">
          <template v-for="(user, index) in panelUsers.slice(0, 3)" :key="panelAvatarKey(user, index)">
            <img
              v-if="user.avatar && !failedRankAvatars.has(panelAvatarKey(user, index))"
              class="rank-panel__avatar rank-collapsed__avatar"
              :src="Tools.sourceUrl(user.avatar)"
              referrerpolicy="no-referrer"
              loading="lazy"
              alt=""
              @error="failedRankAvatars.add(panelAvatarKey(user, index))"
            >
            <span
              v-else
              class="rank-panel__avatar rank-panel__avatar--fallback rank-collapsed__avatar"
            >{{ (user.userName || '神')[0] }}</span>
          </template>
        </span>
        <span v-if="liveAllMoney > 0" class="rank-collapsed__gift">
          {{ formatViewNum(liveAllMoney) }}
        </span>
      </button>

      <div
        v-else
        id="live-rank-panel"
        class="live-panel"
        role="region"
        :aria-label="activePanelLabel"
      >
        <div class="live-panel__title">
          <div
            v-if="canSwitchPanelSource"
            class="live-panel__sources"
            role="tablist"
            aria-label="榜单类型"
          >
            <button
              type="button"
              role="tab"
              class="live-panel__source"
              :class="{ 'is-active': activePanelSource === 'cohost' }"
              :aria-selected="activePanelSource === 'cohost'"
              @click="selectPanelSource('cohost')"
            >
              连麦榜
            </button>
            <span class="live-panel__source-sep" aria-hidden="true">/</span>
            <button
              type="button"
              role="tab"
              class="live-panel__source"
              :class="{ 'is-active': activePanelSource === 'rank' }"
              :aria-selected="activePanelSource === 'rank'"
              @click="selectPanelSource('rank')"
            >
              互动榜
            </button>
          </div>
          <button
            v-else
            type="button"
            class="live-panel__heading"
            :title="`收起${activePanelLabel}`"
            :aria-label="`收起${activePanelLabel}`"
            aria-expanded="true"
            @click="rankPanel.toggle"
          >
            <MediaIcon name="trophy" />
            <span>{{ activePanelLabel }}</span>
          </button>
          <button
            :ref="rankPanel.toggleEl"
            type="button"
            class="live-panel__collapse"
            :title="`收起${activePanelLabel}`"
            :aria-label="`收起${activePanelLabel}`"
            aria-expanded="true"
            @click="rankPanel.toggle"
          >
            <span class="live-panel__end">
              <span v-if="liveAllMoney > 0" class="live-panel__meta" :title="`本场累计礼物 ${liveAllMoney.toLocaleString()}`">
                礼物 {{ formatViewNum(liveAllMoney) }}
              </span>
              <MediaIcon name="chevronDown" class="live-panel__chevron is-open" />
            </span>
          </button>
        </div>
        <div class="live-panel__body">
          <div
            v-for="(user, index) in panelUsers.slice(0, 10)"
            :key="panelAvatarKey(user, index)"
            class="rank-panel__row"
          >
            <span class="rank-panel__index" :class="{ 'is-top': index < 3 }">{{ index + 1 }}</span>
            <img
              v-if="user.avatar && !failedRankAvatars.has(panelAvatarKey(user, index))"
              class="rank-panel__avatar"
              :src="Tools.sourceUrl(user.avatar)"
              referrerpolicy="no-referrer"
              loading="lazy"
              alt=""
              @error="failedRankAvatars.add(panelAvatarKey(user, index))"
            >
            <span v-else class="rank-panel__avatar rank-panel__avatar--fallback">{{ (user.userName || '神')[0] }}</span>
            <span class="rank-panel__name" :title="user.userName || '神秘用户'">{{ user.userName || '神秘用户' }}</span>
            <span v-if="user.level || user.money || user.score !== undefined" class="rank-panel__meta">
              <span v-if="user.level" class="rank-panel__level">Lv.{{ user.level }}</span>
              <span v-if="user.money" class="rank-panel__money">{{ user.money.toLocaleString() }}</span>
              <span v-if="user.score !== undefined" class="rank-panel__money" :title="`连麦贡献值 ${user.score.toLocaleString()}`">{{ formatCohostScore(user.score) }}</span>
            </span>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;

.live-panel-summary {
  flex: none;
  display: flex;
  align-items: center;
  gap: fp(4px, 6px);
  box-sizing: border-box;
  max-width: min(100%, #{fp(232px, 288px)});
  padding: fp(4px, 7px) fp(8px, 11px);
  border: 0;
  border-radius: fp(9px, 13px);
  background: rgba(0, 0, 0, 0.72);
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.1);
  color: #fff;
  font: inherit;
  font-size: var(--fp-font);
  line-height: 1.4;
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  transition:
    background-color 0.15s ease,
    box-shadow 0.15s ease;

  &:hover {
    background: rgba(0, 0, 0, 0.8);
    box-shadow: inset 0 0 0 1px rgba(247, 186, 42, 0.36);
  }
}

.live-panel-summary__icon {
  flex: none;
  font-size: fp(16px, 20px);
  color: #f7ba2a;
}

.rank-collapsed__gift {
  flex: none;
  font-size: var(--fp-font-sm);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: #f7ba2a;
}

.rank-collapsed__avatars {
  display: flex;
  align-items: center;
}

.rank-collapsed__avatar {
  flex: none;
  margin-left: fp(-6px, -8px);
  box-shadow: 0 0 0 2px rgba(0, 0, 0, 0.78);

  &:first-child {
    margin-left: 0;
  }
}

.live-panels {
  --panel-action-reserve: 0px;

  position: absolute;
  right: var(--fp-inset);
  bottom: calc(var(--fp-control-gap) + var(--dm-compose-clearance));
  z-index: 29;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--fp-gap);
  pointer-events: none;

  > * {
    max-width: min(calc(100% - var(--panel-action-reserve)), #{fp(232px, 288px)});
    pointer-events: auto;
  }

  &.has-rotate-actions {
    --panel-action-reserve: calc(3 * var(--fp-btn) + 4px + var(--fp-gap));
  }

  &.has-record-action {
    --panel-action-reserve: calc(var(--fp-btn) + var(--fp-gap));
  }

  &.has-rotate-actions.has-record-action {
    --panel-action-reserve: calc(4 * var(--fp-btn) + 4px + 2 * var(--fp-gap));
  }
}

.live-panel {
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  width: min(100%, #{fp(232px, 288px)});
  max-height: 45%;
  min-height: 0;
  padding: fp(7px, 12px) fp(8px, 14px);
  border-radius: fp(9px, 13px);
  background: rgba(0, 0, 0, 0.72);
  color: #fff;
  font-size: var(--fp-font);
  line-height: 1.4;
  user-select: none;
}

.live-panel__title {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: var(--fp-gap);
  width: 100%;
  padding: 0 0 fp(5px, 8px);
  margin: 0 0 fp(3px, 6px);
  border-bottom: 1px solid rgba(255, 255, 255, 0.14);
  font-weight: 600;
  color: #f7ba2a;
  transition:
    color 0.15s ease,
    border-color 0.15s ease;

  &:hover {
    color: #ffd166;
    border-bottom-color: rgba(247, 186, 42, 0.42);
  }
}

.live-panel__heading,
.live-panel__collapse {
  display: inline-flex;
  align-items: center;
  gap: var(--fp-gap);
  min-width: 0;
  padding: 0;
  margin: 0;
  border: 0;
  border-radius: fp(2px, 4px);
  font: inherit;
  color: inherit;
  background: transparent;
  cursor: pointer;
}

.live-panel__collapse {
  flex-shrink: 0;
  margin-left: auto;
}

.live-panel__sources {
  display: inline-flex;
  align-items: center;
  gap: fp(2px, 4px);
  min-width: 0;
}

.live-panel__source {
  padding: 0;
  border: 0;
  border-radius: fp(2px, 4px);
  font: inherit;
  font-weight: 500;
  line-height: inherit;
  color: rgba(255, 255, 255, 0.52);
  background: transparent;
  cursor: pointer;
  transition: color 0.15s ease;

  &:hover {
    color: rgba(255, 255, 255, 0.88);
  }

  &.is-active {
    color: #f7ba2a;
    font-weight: 600;
    cursor: default;
  }

  &:focus-visible {
    outline: 2px solid #f7ba2a;
    outline-offset: 2px;
  }
}

.live-panel__source-sep {
  color: rgba(255, 255, 255, 0.32);
  font-weight: 400;
}

.live-panel__end {
  display: inline-flex;
  align-items: center;
  gap: var(--fp-gap);
  min-width: 0;
  margin-left: auto;
}

.live-panel__meta {
  margin-left: auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fp-font-sm);
  font-variant-numeric: tabular-nums;
}

.live-panel__body {
  overflow-x: hidden;
  overflow-y: auto;
  padding-block: fp(1.5px, 3px);
}

.live-panel__chevron {
  flex: none;
  color: rgba(255, 255, 255, 0.68);
  transition:
    color 0.15s ease,
    transform 0.15s ease;

  &.is-open {
    transform: rotate(180deg);
  }
}

.live-panel__title:hover .live-panel__chevron {
  color: #fff;
}

.live-panel-summary:focus-visible,
.live-panel__heading:focus-visible,
.live-panel__collapse:focus-visible {
  outline: 2px solid #f7ba2a !important;
  outline-offset: 2px;
}

@media (prefers-reduced-motion: reduce) {
  .live-panel-summary,
  .live-panel__chevron {
    transition: none;
  }
}

.rank-panel__row {
  display: flex;
  align-items: center;
  gap: fp(5px, 8px);

  & + & {
    margin-top: fp(3px, 6px);
  }
}

.rank-panel__index {
  flex: none;
  min-width: 1.35em;
  text-align: center;
  font-variant-numeric: tabular-nums;
  opacity: 0.7;
}

.rank-panel__index.is-top {
  font-weight: 700;
  color: #f7ba2a;
  opacity: 1;
}

.rank-panel__avatar {
  flex: none;
  width: fp(18px, 24px);
  height: fp(18px, 24px);
  border-radius: 50%;
  object-fit: cover;
}

.rank-panel__avatar--fallback {
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(255, 255, 255, 0.12);
  color: rgba(255, 255, 255, 0.8);
  font-size: var(--fp-font-sm);
  font-weight: 600;
}

.rank-panel__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rank-panel__meta {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: var(--fp-gap);
}

.rank-panel__level {
  flex: none;
  min-width: 3.2em;
  padding: 0 4px;
  box-sizing: border-box;
  border-radius: 999px;
  font-size: var(--fp-font-sm);
  font-weight: 600;
  line-height: 1.5;
  text-align: center;
  color: #fff;
  background: var(--brand-primary);
}

.rank-panel__money {
  flex: none;
  min-width: 3.1em;
  font-size: var(--fp-font-sm);
  font-weight: 600;
  line-height: 1.36;
  color: #f7ba2a;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

@media (width < 340px) {
  .live-panels.has-rotate-actions {
    .rank-panel__row .rank-panel__avatar,
    .rank-panel__level {
      display: none;
    }

    .rank-panel__money {
      min-width: 0;
    }
  }
}

@media (width < 280px) {
  .live-panels {
    .rank-panel__row .rank-panel__avatar,
    .rank-panel__level {
      display: none;
    }

    .rank-panel__money {
      min-width: 0;
    }
  }
}
</style>
