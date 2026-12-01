<script setup lang="ts">
import type { Component } from 'vue'
import { ArrowRight } from '@element-plus/icons-vue'
import { useId } from 'vue'

/**
 * 未登录引导卡片（房间 / 消息两页共用）。
 *
 * 页面差异只有主题色、图标、文案与「登录后能做什么」的三个提要，结构、间距、
 * 入场动效、背景光斑必须一致——它们出现在同一条导航链路上，观感不一致会像两个应用。
 */
const props = defineProps<{
  /** 页面主题色（如 `var(--color-rooms)`）；同时驱动图标砖、药丸与光斑 */
  color: string
  /** 图标砖里的图标 */
  icon: Component
  title: string
  description: string
  /** 功能提要药丸：给用户一眼看出登录后能得到什么 */
  points?: Array<{ icon: Component, label: string }>
  actionLabel?: string
}>()

defineEmits<{ login: [] }>()

const headingId = useId()
</script>

<template>
  <div class="login-gate" :style="{ '--tile-color': props.color }">
    <section class="gate-card frosted-surface" :aria-labelledby="headingId">
      <span class="gate-icon icon-tile">
        <el-icon :size="28">
          <component :is="props.icon" />
        </el-icon>
      </span>
      <h2 :id="headingId" class="gate-title">
        {{ props.title }}
      </h2>
      <p class="gate-sub">
        {{ props.description }}
      </p>
      <div v-if="props.points?.length" class="gate-points">
        <span v-for="point in props.points" :key="point.label" class="gate-point">
          <el-icon><component :is="point.icon" /></el-icon>
          {{ point.label }}
        </span>
      </div>
      <el-button type="primary" round @click="$emit('login')">
        {{ props.actionLabel || '去设置页登录' }}
        <el-icon class="el-icon--right">
          <ArrowRight />
        </el-icon>
      </el-button>
    </section>
  </div>
</template>

<style scoped lang="scss">
.login-gate {
  position: relative;
  display: flex;
  flex: 1;
  align-items: center;
  justify-content: center;
  overflow: hidden;

  /* 背景氛围光斑：弱化空页面的「空」，把视线聚到卡片 */
  &::before,
  &::after {
    content: '';
    position: absolute;
    border-radius: 50%;
    filter: blur(72px);
    opacity: 0.45;
    pointer-events: none;
  }

  &::before {
    top: -70px;
    right: 10%;
    width: 320px;
    height: 320px;
    background: color-mix(in srgb, var(--tile-color) 32%, transparent);
  }

  &::after {
    bottom: -50px;
    left: 10%;
    width: 260px;
    height: 260px;
    background: color-mix(in srgb, var(--el-color-primary) 24%, transparent);
  }
}

.gate-card {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  max-width: 460px;
  padding: 40px 44px 34px;
  border-radius: 22px;
  text-align: center;
  animation: gate-in 0.45s cubic-bezier(0.22, 1, 0.36, 1) both;
}

.gate-icon {
  width: 60px;
  height: 60px;
}

.gate-title {
  margin: 2px 0 0;
  font-size: 18px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.gate-sub {
  max-width: 400px;
  margin: 0;
  font-size: 13px;
  line-height: 1.7;
  color: var(--el-text-color-secondary);
}

/* 功能点提要：小药丸让用户一眼知道登录后能做什么 */
.gate-points {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  margin: 4px 0 8px;
}

.gate-point {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 12px;
  border-radius: var(--radius-pill);
  font-size: 12px;
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-lighter);
  box-shadow: inset 0 0 0 1px var(--el-border-color-lighter);

  .el-icon {
    font-size: 13px;
    color: var(--tile-color);
  }
}

.gate-card .el-button {
  padding: 12px 24px;
  height: auto;
}

@keyframes gate-in {
  from {
    opacity: 0;
    transform: translateY(14px) scale(0.98);
  }

  to {
    opacity: 1;
    transform: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .gate-card {
    animation: none;
  }
}
</style>
