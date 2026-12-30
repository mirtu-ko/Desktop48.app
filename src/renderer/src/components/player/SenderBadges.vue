<script setup lang="ts">
import type { PocketSenderDecorations } from '@renderer/utils/pocket-chat-message'
import { normalizeDanmakuColor, resolveDanmakuBadgePlan } from '@renderer/utils/danmaku-decorations'
import { sourceUrl } from '@renderer/utils/tools'
import { computed, ref } from 'vue'

const props = withDefaults(defineProps<{
  /** 发送者装饰（来自 PocketChatMessage.decorations，随消息快照携带） */
  decorations: PocketSenderDecorations
  /** 是否展示专属/聚聚徽章槽（默认开启，仅普通发言显式关闭） */
  showSpecial?: boolean
}>(), {
  showSpecial: true,
})

const plan = computed(() => resolveDanmakuBadgePlan(props.decorations, { showSpecial: props.showSpecial }))

/** 本组件重算触发器：与模块级 failedBadgeUrls 配合，做到跨行共享失败缓存且触发本行重渲染 */
const failedTick = ref(0)
function hasFailed(url: string) {
  void failedTick.value
  return failedBadgeUrls.has(url)
}
function markBadgeUrlFailed(url: string) {
  if (!url)
    return
  if (!failedBadgeUrls.has(url)) {
    if (failedBadgeUrls.size >= MAX_FAILED_BADGE_URLS) {
      const oldest = failedBadgeUrls.values().next().value
      if (oldest !== undefined)
        failedBadgeUrls.delete(oldest)
    }
    failedBadgeUrls.add(url)
  }
  failedTick.value++
}

const fan = computed(() => plan.value?.fanBadge)
const fanImage = computed(() => {
  const img = fan.value?.img ? sourceUrl(fan.value.img) : ''
  return img && !hasFailed(img) ? img : ''
})
const fanStyle = computed(() => {
  const badge = fan.value
  if (!badge)
    return undefined
  // 底板图通过底层 <img> 渲染以便监听 @error；加载失败时露出纯色胶囊底
  return {
    backgroundColor: fanImage.value ? 'transparent' : normalizeDanmakuColor(badge.levelColor, '#7A6AE4'),
  }
})
const fanTextColor = computed(() => normalizeDanmakuColor(fan.value?.textColor, '#ffffff'))
const fanLevelColor = computed(() => fanImage.value
  ? normalizeDanmakuColor(fan.value?.levelColor, '#7A6AE4')
  : '#ffffff')

const nameplate = computed(() => plan.value?.nameplate)
/** categoryId=2 为等级名牌：纯色底板，需要叠文字/等级图标 */
const isLevelNameplate = computed(() => nameplate.value?.categoryId === 2)
const nameplateImage = computed(() => {
  const img = nameplate.value?.img ? sourceUrl(nameplate.value.img) : ''
  return img && !hasFailed(img) ? img : ''
})
const nameplateIcon = computed(() => {
  const img = nameplate.value?.levelImg ? sourceUrl(nameplate.value.levelImg) : ''
  return img && !hasFailed(img) ? img : ''
})
const nameplateStyle = computed(() => {
  const plate = nameplate.value
  if (!plate || !isLevelNameplate.value)
    return undefined
  return {
    backgroundColor: nameplateImage.value ? 'transparent' : normalizeDanmakuColor(plate.levelColor, '#7A6AE4'),
  }
})
const nameplateTextColor = computed(() => normalizeDanmakuColor(nameplate.value?.textColor, '#ffffff'))
/** 图片名牌（cat1）整块隐藏的条件：图片加载失败（它没有可叠的文字回退，避免空壳） */
const showImageNameplate = computed(() => Boolean(nameplate.value) && !isLevelNameplate.value && Boolean(nameplateImage.value))

function badgeVisible(url: string) {
  const resolved = sourceUrl(url)
  return Boolean(resolved) && !hasFailed(resolved)
}
function onBadgeError(url: string) {
  markBadgeUrlFailed(sourceUrl(url))
}
</script>

<script lang="ts">
const MAX_FAILED_BADGE_URLS = 256
/** 跨弹幕行共享的加载失败图片 URL：同一脏图/404 不必每条弹幕重复请求 */
const failedBadgeUrls = new Set<string>()
</script>

<template>
  <span v-if="plan" class="sender-badges">
    <span
      v-if="plan.rankLabel"
      class="sender-rank"
      :title="plan.rankLabel === '榜' ? '互动榜 Top3' : `互动榜第 ${plan.rankLabel.slice(1)} 名`"
    >{{ plan.rankLabel }}</span>

    <span
      v-if="fan"
      class="sender-fan"
      :style="fanStyle"
      :title="fan.level > 0 ? `粉丝牌 · ${fan.text} Lv${fan.level}` : `粉丝牌 · ${fan.text}`"
    >
      <img
        v-if="fanImage"
        class="sender-fan__bg"
        :src="fanImage"
        alt=""
        draggable="false"
        referrerpolicy="no-referrer"
        @error="markBadgeUrlFailed(fanImage)"
      >
      <span class="sender-fan__text" :style="{ color: fanTextColor }">{{ fan.text }}</span>
      <span v-if="fan.level > 0" class="sender-fan__level" :style="{ color: fanLevelColor }">{{ fan.level }}</span>
    </span>

    <span
      v-if="nameplate && (isLevelNameplate || showImageNameplate)"
      class="sender-nameplate"
      :class="{ 'is-level': isLevelNameplate }"
      :style="nameplateStyle"
      :title="nameplate.text"
    >
      <template v-if="isLevelNameplate">
        <img
          v-if="nameplateImage"
          class="sender-nameplate__bg"
          :src="nameplateImage"
          alt=""
          draggable="false"
          referrerpolicy="no-referrer"
          @error="markBadgeUrlFailed(nameplateImage)"
        >
        <img
          v-if="nameplateIcon"
          class="sender-nameplate__icon"
          :src="nameplateIcon"
          alt=""
          draggable="false"
          referrerpolicy="no-referrer"
          @error="markBadgeUrlFailed(nameplateIcon)"
        >
        <span class="sender-nameplate__text" :style="{ color: nameplateTextColor }">{{ nameplate.text }}</span>
        <span
          v-if="nameplate.level > 0"
          class="sender-nameplate__level"
          :style="{ color: nameplateTextColor }"
        >{{ nameplate.level }}</span>
      </template>
      <img
        v-else
        class="sender-nameplate__img"
        :src="nameplateImage"
        :alt="nameplate.text"
        draggable="false"
        referrerpolicy="no-referrer"
        @error="markBadgeUrlFailed(nameplateImage)"
      >
    </span>

    <template v-for="badge in plan.imageBadges" :key="badge.url">
      <img
        v-if="badgeVisible(badge.url)"
        class="sender-badge-img"
        :class="`sender-badge-img--${badge.kind}`"
        :src="sourceUrl(badge.url)"
        alt=""
        draggable="false"
        referrerpolicy="no-referrer"
        @error="onBadgeError(badge.url)"
      >
    </template>
  </span>
</template>

<style scoped lang="scss">
/* 徽章条：与名字/正文同一行的前缀簇。全部尺寸用 em，跟随弹幕字号（含紧凑档）缩放 */
.sender-badges {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 0.2em;
  max-width: 100%;
  white-space: nowrap;
}

/* 榜单身份小标：与等级胶囊同色系（金色）；「榜」= Top3，「榜1」= 榜一 */
.sender-rank {
  flex: none;
  display: inline-flex;
  align-items: center;
  box-sizing: border-box;
  height: 1.7em;
  padding: 0 0.5em;
  border-radius: 0.85em;
  background: rgba(255, 212, 121, 0.16);
  box-shadow: inset 0 0 0 1px rgba(255, 212, 121, 0.45);
  color: #ffd479;
  font-size: 0.62em;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  line-height: 1;
}

/* 粉丝牌：底图 145×37（左图标 / 中姓名 / 右白底等级区），按 1.2em 高等比 4.7em 宽 */
.sender-fan {
  position: relative;
  flex: none;
  display: inline-flex;
  align-items: center;
  box-sizing: border-box;
  width: 4.7em;
  height: 1.2em;
  padding: 0 0.04em 0 1.1em;
  border-radius: 0.6em;
  background-color: #7a6ae4;
  line-height: 1;
  overflow: hidden;
  text-shadow: 0 1px 1px rgba(0, 0, 0, 0.25);
}

.sender-fan__bg,
.sender-nameplate__bg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: fill;
  pointer-events: none;
}

.sender-fan__text {
  position: relative;
  z-index: 1;
  flex: 1;
  min-width: 0;
  overflow: hidden;
  font-size: 0.7em;
  font-weight: 600;
  text-align: center;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sender-fan__level {
  position: relative;
  z-index: 1;
  flex: none;
  width: 1.94em;
  font-size: 0.62em;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  text-align: center;
  text-shadow: none;
}

/* 名牌：cat1 图片自带文字只渲图；cat2 纯色底板 + 等级图标 + 姓名 + 等级 */
.sender-nameplate {
  flex: none;
  display: inline-flex;
  align-items: center;
  min-width: 0;
  max-width: 7.5em;
}

.sender-nameplate__img {
  display: block;
  width: auto;
  height: 1.1em;
}

.sender-nameplate.is-level {
  position: relative;
  box-sizing: border-box;
  gap: 0.15em;
  height: 1.25em;
  padding: 0 0.42em;
  border-radius: 0.625em;
  background-color: #7a6ae4;
  overflow: hidden;
  text-shadow: 0 1px 1px rgba(0, 0, 0, 0.25);
}

.sender-nameplate__icon {
  position: relative;
  z-index: 1;
  flex: none;
  display: block;
  width: auto;
  height: 0.72em;
}

.sender-nameplate__text {
  position: relative;
  z-index: 1;
  min-width: 0;
  overflow: hidden;
  font-size: 0.68em;
  font-weight: 600;
  line-height: 1;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sender-nameplate__level {
  position: relative;
  z-index: 1;
  flex: none;
  font-size: 0.6em;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  opacity: 0.92;
}

/* 只渲图的徽章：专属徽章是自带文字的宽图（186×57），通用徽章是方形小图标（24~30px） */
.sender-badge-img {
  flex: none;
  display: block;
  width: auto;
  height: 1.08em;
}

.sender-badge-img--special {
  height: 1.1em;
}
</style>
