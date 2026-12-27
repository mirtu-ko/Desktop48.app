<script setup lang="ts">
import type { BilibiliFollowedRoom } from '@common/bilibili-rooms'
import type { OpenLive } from '@renderer/services/api-types'
import BilibiliFollowCard from '@renderer/components/ui/BilibiliFollowCard.vue'
import ShowCard from '@renderer/components/ui/ShowCard.vue'
import { isShowLive, showLockedHint } from '@renderer/composables/use-show-actions'

withDefaults(defineProps<{
  kind: 'shows' | 'bilibili'
  title: string
  moreLabel: string
  shows?: OpenLive[]
  bilibiliRooms?: BilibiliFollowedRoom[]
  /** 空态展示全部近期公演时启用锁定提示 tooltip；列表态仅展示进行中公演无需 tooltip */
  enableShowTooltip?: boolean
}>(), {
  shows: () => [],
  bilibiliRooms: () => [],
  enableShowTooltip: false,
})

const emit = defineEmits<{
  more: []
  selectShow: [show: OpenLive]
  selectBilibiliRoom: [room: BilibiliFollowedRoom]
}>()
</script>

<template>
  <h2 class="section-title" :class="kind === 'bilibili' ? 'section-title--bili' : 'section-title--live'">
    {{ title }}
    <button
      type="button"
      class="section-more"
      :aria-label="moreLabel"
      @click="emit('more')"
    >
      查看全部
    </button>
  </h2>

  <div v-if="kind === 'bilibili'" class="idle-bilibili">
    <div
      v-for="room in bilibiliRooms"
      :key="room.roomId"
      class="idle-bilibili-item lift-card clickable"
      @click="emit('selectBilibiliRoom', room)"
    >
      <BilibiliFollowCard :room="room" />
    </div>
  </div>

  <div v-else class="idle-shows">
    <template v-if="enableShowTooltip">
      <el-tooltip
        v-for="show in shows"
        :key="show.liveId"
        :content="showLockedHint(show)"
        :disabled="isShowLive(show)"
        placement="top"
        :show-after="300"
      >
        <div
          class="idle-show lift-card"
          :class="isShowLive(show) ? 'clickable' : 'is-disabled'"
          @click="emit('selectShow', show)"
        >
          <ShowCard :show="show" :hint="showLockedHint(show)" />
        </div>
      </el-tooltip>
    </template>
    <template v-else>
      <div
        v-for="show in shows"
        :key="show.liveId"
        class="idle-show lift-card clickable"
        @click="emit('selectShow', show)"
      >
        <ShowCard :show="show" hint="" />
      </div>
    </template>
  </div>
</template>

<style scoped lang="scss">
.section-title--live {
  --st-accent: var(--color-lives);
}

/* 公演预告网格：与公演页的卡片网格同口径（16 / 9 封面 + 队伍角标） */
.idle-shows {
  display: grid;
  gap: var(--show-gap);
  grid-template-columns: repeat(auto-fill, minmax(var(--show-min), 1fr));
}

.idle-show {
  min-width: 0;
}

/* B 站关注直播网格：列宽与直播 / 回放列表页的 .card-grid 同口径；
 * 卡片沿用 BilibiliFollowCard 的横向封面（B 站封面原生比例），不硬塞进 1:1 的 LiveItem 壳 */
.idle-bilibili {
  display: grid;
  gap: var(--card-gap);
  grid-template-columns: repeat(auto-fill, minmax(min(var(--card-min), 100%), 1fr));
}

.idle-bilibili-item {
  min-width: 0;
}

/* 分区标题右侧的「查看全部」：.section-title 的 ::after 尾线 flex:1 且 order 为 0，
 * 按钮设 order:1 排到尾线右侧，颜色继承所在分区的 --st-accent */
.section-more {
  order: 1;
  flex: none;
  margin-left: 8px;
  padding: 2px 8px;
  border: none;
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--st-accent);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background-color 0.2s ease,
    box-shadow 0.2s ease;

  &::after {
    content: '→';
    margin-left: 4px;
  }

  &:hover {
    background: color-mix(in srgb, var(--st-accent) 14%, transparent);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--st-accent) 30%, transparent);
  }
}
</style>
