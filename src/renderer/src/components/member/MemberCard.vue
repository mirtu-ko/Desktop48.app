<script setup lang="ts">
import type { MemberDetail } from '@renderer/utils/member-merge'
import { Hide, Star, StarFilled, User, View } from '@element-plus/icons-vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import MemberAvatar from '@renderer/components/ui/MemberAvatar.vue'
import { followStatus } from '@renderer/composables/use-pocket-follow'
import { pinyinLine } from '@renderer/utils/member-text'
import { segments } from '@renderer/utils/text-highlight'
import Tools from '@renderer/utils/tools'
import { computed } from 'vue'

/** 成员卡片：成员库网格里的单个成员。compact 走 prop，父级 CSS 穿透不进来。 */
const props = defineProps<{
  member: MemberDetail
  /** 网格内序号：驱动入场错峰（--i），封顶 20 */
  index: number
  /** 紧凑档：头像与文案同步收小（网格列宽由父级决定） */
  compact?: boolean
  /** 搜索关键词原文（组件内自行归一化）；用于姓名 / 拼音第二行的命中高亮 */
  keyword?: string
  blocked?: boolean
  followed?: boolean
}>()

const emit = defineEmits<{
  select: [member: MemberDetail]
  toggleFollow: [member: MemberDetail]
  toggleBlock: [member: MemberDetail]
}>()

/** 官网独有的补充成员没有口袋 userId：屏蔽与关注都不可用，快捷操作整块不渲染 */
const actionable = computed(() => typeof props.member.userId === 'number')

/** 卡片内联变量：--avatar-accent 供头像光环 / 皇冠取色 */
const cardStyle = computed(() => {
  const style: Record<string, string | number> = { '--i': Math.min(props.index, 20) }
  const color = Tools.toHex(props.member.ringColor || props.member.teamColor)
  if (color)
    style['--avatar-accent'] = color
  return style
})

/** 卡片第二行：姓名拼音；缺拼音时回退拼音缩写（与搜索共用 pinyinLine，见 member-text） */
const sub = computed(() => pinyinLine(props.member))

/** 总选前三名：皇冠走鎏金呼吸光，其余成员保持队色 */
const topRank = computed(() => {
  const rank = Number(props.member.ranking) || 0
  return rank > 0 && rank <= 3
})

/**
 * 屏蔽优先：已屏蔽时关注按钮按「未关注」呈现。
 * 关注与屏蔽正交（见 composables/use-member-actions），数据上可并存；但两钮同亮会读成「既关注又屏蔽」，
 * 故让更强的负面态盖过关注态，点击语义随之变成「解除屏蔽并关注」。
 */
const followState = computed(() => followStatus(props.member?.userId))
const followOn = computed(() => !!props.followed && !props.blocked)
const followTitle = computed(() => {
  if (followState.value)
    return followState.value
  if (props.blocked)
    return '已屏蔽，点击解除屏蔽并关注'
  return props.followed ? '取消关注' : '关注她'
})

/** 屏蔽钮提示：已屏蔽时切换为解除语义 */
const blockTitle = computed(() => (props.blocked ? '解除屏蔽' : '屏蔽她的直播、回放'))

/** 皇冠边长：紧凑档同步收小（MediaIcon 的 size 走内联 style，CSS 覆盖不了） */
const crownSize = computed(() => (props.compact ? 22 : 30))

const nameSegments = computed(() =>
  props.keyword ? segments(props.member.realName, props.keyword) : [{ text: props.member.realName, hit: false }],
)
const subSegments = computed(() =>
  props.keyword ? segments(sub.value, props.keyword) : [{ text: sub.value, hit: false }],
)
</script>

<template>
  <div
    class="member-card card-item"
    :class="{
      'is-blocked': blocked,
      'is-top-rank': topRank,
      'is-compact': compact,
    }"
    :style="cardStyle"
    @click="emit('select', member)"
  >
    <div class="avatar-slot">
      <div class="avatar-wrap">
        <span class="avatar-flow" />
        <!-- 原生 img 懒加载 + 失败占位：不用 el-image，避免成员库近千张卡片各挂一个 IntersectionObserver -->
        <MemberAvatar class="avatar" :src="member.avatar" :alt="member.realName" loading="lazy">
          <div class="media-ph avatar">
            <el-icon :size="30">
              <User />
            </el-icon>
          </div>
        </MemberAvatar>

        <span v-if="member.ranking" class="rank-crown">
          <MediaIcon name="crownFilled" :size="crownSize" />
          <span class="rank-crown__num">{{ member.ranking }}</span>
        </span>

        <!-- 图标尺寸由 .quick-btn 的 font-size 控制，不要写 :size；改用原生 title 避免千卡网格挂载 ~2000 个 el-tooltip 实例 -->
        <div v-if="actionable" class="quick-actions">
          <button
            class="quick-btn quick-btn--follow"
            :disabled="followState === '同步中'"
            :title="followTitle"
            :aria-label="followTitle"
            :class="{ 'is-on': followOn }"
            type="button"
            @click.stop="emit('toggleFollow', member)"
          >
            <el-icon>
              <StarFilled v-if="followOn" />
              <Star v-else />
            </el-icon>
          </button>
          <button
            class="quick-btn quick-btn--block"
            :title="blockTitle"
            :aria-label="blockTitle"
            :class="{ 'is-on': blocked }"
            type="button"
            @click.stop="emit('toggleBlock', member)"
          >
            <el-icon>
              <Hide v-if="blocked" />
              <View v-else />
            </el-icon>
          </button>
        </div>
      </div>
    </div>

    <div class="member-meta">
      <p class="member-name ellipsis" :title="member.realName">
        <span
          v-for="(seg, segIndex) in nameSegments"
          :key="segIndex"
          :class="{ 'is-hit': seg.hit }"
        >{{ seg.text }}</span>
      </p>
      <p
        v-if="sub"
        class="member-sub ellipsis"
        :title="sub"
      >
        <span
          v-for="(seg, segIndex) in subSegments"
          :key="segIndex"
          :class="{ 'is-hit': seg.hit }"
        >{{ seg.text }}</span>
      </p>
    </div>
  </div>
</template>

<style scoped lang="scss">
.member-card {
  /* 卡片皮肤与头像环在全局 .card-item / .avatar-wrap（见 app.scss），这里只补可点击；
     content-visibility 跳过视口外卡片的布局与绘制（成员库退团分区可达数百张卡）。
     占位高度用 auto 档：首帧拿 168px 兜底，渲染过就记住实测高度——紧凑档（头像 60px）卡片明显矮于常规档，
     写死单一高度会让视口外的行按错高度占位，滚动时高度塔陷/滚动条跳变 */
  cursor: pointer;
  content-visibility: auto;
  contain-intrinsic-size: auto 168px;
}

/* 排名皇冠：队色皇冠（MediaIcon 实心壳）+ 内嵌数字 */
.rank-crown {
  position: absolute;
  top: 0;
  left: 0;
  z-index: 3;
  display: inline-flex;
  pointer-events: none;
  transition: opacity 0.15s ease;

  /* 队色皇冠：沿用 avatar-wrap 注入的 --avatar-accent；无队色回退金色 */
  .media-icon {
    color: var(--avatar-accent, var(--color-follow));
    filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.35));
  }

  &__num {
    position: absolute;
    left: 50%;
    bottom: 8px;
    transform: translateX(-50%);
    padding: 0 1px;
    border-radius: var(--radius-xs);
    font-size: 11px;
    font-weight: 800;
    line-height: 1.3;
    text-align: center;
    color: #fff;
    text-shadow: 0 0 2px color-mix(in srgb, var(--avatar-accent, var(--color-follow)) 70%, transparent);
  }
}

/* 总选前三名：皇冠改鎏金并做呼吸光，与队色皇冠拉开层级 */
.member-card.is-top-rank .rank-crown .media-icon {
  color: #f0a020;
  animation: crown-shine 2.4s ease-in-out infinite;
}

@keyframes crown-shine {
  0%,
  100% {
    filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.35)) drop-shadow(0 0 2px rgba(240, 160, 32, 0.5));
  }

  50% {
    filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.35)) drop-shadow(0 0 7px rgba(240, 160, 32, 0.95));
  }
}

/* 关注钮恒为第一个，位置不随屏蔽钮显隐而变 */
.quick-actions {
  position: absolute;
  top: 0;
  right: 0;
  z-index: 4;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.quick-btn {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: 50%;
  font-family: inherit;
  /* el-icon 是 font-size: inherit，图标随按钮一起收放 */
  font-size: 13px;
  color: var(--el-text-color-regular);
  background: color-mix(in srgb, var(--el-bg-color) 92%, transparent);
  box-shadow: var(--shadow-sm);
  cursor: pointer;
  opacity: 0;
  visibility: hidden;
  transition:
    opacity 0.18s ease,
    visibility 0s linear 0.18s,
    color 0.15s ease,
    background-color 0.15s ease,
    transform 0.15s ease;

  /* 命中区外扩 2px（视觉 22px，手感 26px）。不超过 gap 的一半，避免与相邻按钮重叠 */
  &::after {
    content: '';
    position: absolute;
    inset: -2px;
  }

  /* 悬浮整卡时显示；已启用时常驻。用 visibility 而非只靠 opacity：
   * 不可见时同时屏蔽命中与焦点，否则会留下一个点得到的隐形按钮 */
  .member-card:hover &,
  &.is-on {
    opacity: 1;
    visibility: visible;
    transition-delay: 0s;
  }

  &:hover {
    transform: scale(1.1);
  }

  &.is-on {
    color: #fff;
  }

  &--follow.is-on {
    background: var(--color-follow);
  }

  &--block.is-on {
    background: var(--el-color-danger);
  }
}

.member-meta {
  display: flex;
  flex-direction: column;
  gap: 3px;
  align-items: center;
  width: 100%;
  margin-top: 14px;
  padding: 0 4px;
  text-align: center;

  p {
    margin: 0;
  }
}

.member-name {
  width: 100%;
  font-size: 14px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

/* 第二行：姓名拼音（缺拼音时是拼音缩写） */
.member-sub {
  width: 100%;
  font-size: 11px;
  line-height: 1.5;
  color: var(--el-text-color-secondary);
}

/* 搜索命中片段：品牌紫淡底高亮 */
.is-hit {
  padding: 0 1px;
  border-radius: 3px;
  color: var(--brand-ink);
  background: rgba(var(--brand-rgb), 0.16);
}

/* 已屏蔽：头像去色弱化，排名装饰隐藏 */
.member-card.is-blocked {
  .avatar {
    filter: grayscale(1);
    opacity: 0.55;
  }

  .rank-crown {
    display: none;
  }
}

/* 头像环始终是队色，不承担「已关注」—— 该状态由右上角常驻的金星表达 */

/* ===== 紧凑档 ===== */
.member-card.is-compact {
  .avatar-wrap {
    width: 60px;
  }

  .rank-crown__num {
    bottom: 5px;
    font-size: 10px;
  }

  /* 皇冠尺寸不在这里，走 crownSize prop，见 script */
  .quick-btn {
    width: 18px;
    height: 18px;
    font-size: 11px;
  }

  .member-meta {
    gap: 2px;
    margin-top: 10px;
  }

  .member-name {
    font-size: 12px;
  }

  .member-sub {
    font-size: 10px;
  }
}

/* 系统「减少动态效果」下关掉卡片自身的装饰性动画（卡片皮肤与头像环的见 app.scss） */
@media (prefers-reduced-motion: reduce) {
  .member-card.is-top-rank .rank-crown .media-icon {
    animation: none;
  }

  .quick-actions,
  .quick-btn {
    transition: none;
  }
}
</style>
