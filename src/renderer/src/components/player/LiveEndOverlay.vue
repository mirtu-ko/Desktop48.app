<script setup lang="ts">
import type { LiveResultView } from '@renderer/services/live-result'
import type { LoadFailureView } from '@renderer/utils/live-stream'
import { formatMediaTime } from '@renderer/utils/time-format'
import Tools from '@renderer/utils/tools'
import { formatViewNum } from '@renderer/utils/view-num'
import { computed, reactive } from 'vue'

const props = defineProps<{
  liveEnded: boolean
  loadFailed: boolean
  loadFailure: LoadFailureView | null
  realName: string
  liveElapsedText: string
  liveAllMoney: number
  liveResult: LiveResultView | null
  compact: boolean
}>()

const emit = defineEmits<{
  close: []
  retry: []
}>()

/** 结束卡头像加载失败记账（按 userId）：回退用户名首字母 */
const failedEndAvatars = reactive(new Set<string>())

/** 本场时长：复盘 liveTime（毫秒）优先，回落本地已播时长 */
const endDurationText = computed(() => {
  const liveTime = props.liveResult?.liveTime ?? 0
  return liveTime > 0 ? formatMediaTime(Math.floor(liveTime / 1000)) : props.liveElapsedText
})
/** 总观看：只有复盘有（0 = 没拉到，不显示该段） */
const endOnline = computed(() => props.liveResult?.liveOnline ?? 0)
/** 总礼物：复盘 totalMoney 优先，回落 LIVEUPDATE 累计流水 */
const endGift = computed(() => props.liveResult?.totalMoney || props.liveAllMoney)
const endTopUsers = computed(() => props.liveResult?.topUsers.slice(0, 3) ?? [])
</script>

<template>
  <!-- 下播结束态：复盘卡盖住画面；没拉到复盘（未登录/接口失败）时退化为简版卡 -->
  <div v-if="liveEnded" class="live-end" :class="{ 'is-compact': compact }">
    <div class="live-end__title">
      直播已结束
    </div>
    <div class="live-end__name" :title="realName">
      {{ realName }}
    </div>
    <div class="live-end__stats">
      <span class="live-end__stat">时长 {{ endDurationText }}</span>
      <span v-if="endOnline > 0" class="live-end__stat">总观看 {{ formatViewNum(endOnline) }}</span>
      <span v-if="endGift > 0" class="live-end__stat">礼物 {{ formatViewNum(endGift) }}</span>
    </div>
    <div v-if="endTopUsers.length" class="live-end__tops">
      <div v-for="(item, index) in endTopUsers" :key="item.user.userId || index" class="live-end__top">
        <img
          v-if="item.user.userAvatar && !failedEndAvatars.has(item.user.userId || String(index))"
          class="live-end__avatar"
          :src="Tools.sourceUrl(item.user.userAvatar)"
          referrerpolicy="no-referrer"
          alt=""
          @error="failedEndAvatars.add(item.user.userId || String(index))"
        >
        <span v-else class="live-end__avatar live-end__avatar--fallback">{{ (item.user.userName || '神')[0] }}</span>
        <span class="live-end__top-name" :title="item.user.userName">{{ item.user.userName }}</span>
        <span class="live-end__top-money">{{ item.money.toLocaleString() }}</span>
      </div>
    </div>
    <button class="live-end__close" @click="emit('close')">
      关闭
    </button>
  </div>

  <!-- 加载失败（流异常 / 详情失败 / 网络断开）：复用结束卡外壳，文案按来源派生 -->
  <div v-else-if="loadFailed" class="live-end live-load-failed" :class="{ 'is-compact': compact }">
    <div class="live-end__title">
      {{ loadFailure?.title }}
    </div>
    <div class="live-end__name" :title="realName">
      {{ realName }}
    </div>
    <div class="live-load-failed__hint">
      {{ loadFailure?.hint }}
    </div>
    <button class="live-end__close" @click="emit('retry')">
      {{ loadFailure?.action }}
    </button>
  </div>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;

/* 实色深底不用磨砂：悬在视频上的 backdrop-filter 每帧成本高 */
.live-end {
  position: absolute;
  inset: 0;
  z-index: 35;
  --le-text: #{fp(12px, 15px)};
  --le-avatar: #{fp(21px, 28px)};
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: calc(var(--fp-gap) * 2);
  padding: fp(13px, 22px);
  background: var(--stage-bg);
  color: #fff;
  text-align: center;
  user-select: none;
}

.live-end__title {
  font-size: fp(16px, 20px);
  font-weight: 700;
  letter-spacing: 1px;
}

.live-end__name {
  max-width: 100%;
  font-size: fp(13px, 16px);
  opacity: 0.85;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.live-end__stats {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: fp(5px, 8px);
}

.live-end__stat {
  padding: fp(3px, 5px) fp(10px, 16px);
  border-radius: var(--radius-pill);
  background: rgba(255, 255, 255, 0.1);
  font-size: var(--le-text);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.live-end__tops {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 100%;
  max-width: fp(230px, 320px);
  margin-top: 2px;
}

.live-end__top {
  display: flex;
  align-items: center;
  gap: calc(var(--fp-gap) * 2);
  font-size: var(--le-text);
}

.live-end__avatar {
  flex: none;
  width: var(--le-avatar);
  height: var(--le-avatar);
  border-radius: 50%;
  object-fit: cover;
}

.live-end__avatar--fallback {
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(255, 255, 255, 0.12);
  color: rgba(255, 255, 255, 0.8);
  font-size: 11px;
  font-weight: 600;
}

.live-end__top-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
  opacity: 0.9;
}

.live-end__top-money {
  flex: none;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: #f7ba2a;
}

.live-end__close {
  margin-top: 4px;
  padding: fp(5px, 8px) fp(17px, 26px);
  border: none;
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: var(--le-text);
  color: #fff;
  background: linear-gradient(135deg, var(--brand-primary-light), var(--brand-primary));
  cursor: pointer;
}

.live-end__close:hover {
  background: var(--gradient-brand-hover);
}

.live-load-failed__hint {
  max-width: fp(240px, 340px);
  font-size: var(--le-text);
  line-height: 1.6;
  opacity: 0.72;
}

.live-end.is-compact {
  gap: 6px;
  padding: 10px;
}

.live-end.is-compact .live-end__title {
  font-size: 16px;
}

.live-end.is-compact .live-end__name {
  font-size: 13px;
}

.live-end.is-compact .live-end__stat {
  padding: 3px 10px;
  font-size: 12px;
}

.live-end.is-compact .live-end__tops {
  gap: 3px;
  max-width: 100%;
}

.live-end.is-compact .live-end__top {
  gap: 6px;
  font-size: 12px;
}

.live-end.is-compact .live-end__avatar {
  width: 20px;
  height: 20px;
}
</style>
