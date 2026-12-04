<script setup lang="ts">
import { Refresh } from '@element-plus/icons-vue'
import useMinVisibleLoading from '@renderer/composables/use-min-visible-loading'

/**
 * 右上角浮动操作条 + 圆形刷新按钮。
 * 直播/公演/专辑/成员/回放页同构的浮动工具条收敛于此，
 * 补充控件放默认插槽（在刷新按钮之前）。
 */
const props = withDefaults(defineProps<{
  /** 刷新进行中，转圈时长由 displayLoading 兜底 */
  loading?: boolean
  /** 按钮 title */
  title?: string
  /**
   * 默认 true = 右上角浮层；false 改为普通流内胶囊，由外层工具行定位与对齐。
   */
  floating?: boolean
}>(), {
  loading: false,
  title: '刷新',
  floating: true,
})

const emit = defineEmits<{ refresh: [] }>()

/** 各页指示时长统一兜底（机制见 useMinVisibleLoading） */
const displayLoading = useMinVisibleLoading(() => props.loading)
</script>

<template>
  <div class="floating-dock frosted-surface no-scrollbar" :class="{ 'is-flow': !floating }">
    <slot />
    <el-button
      circle
      type="primary"
      :icon="Refresh"
      :loading="displayLoading"
      :title="title"
      @click="emit('refresh')"
    />
  </div>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;

.floating-dock {
  position: absolute;
  right: 8px;
  top: var(--float-top);
  z-index: 6;
  display: flex;
  align-items: center;
  gap: fluid(8px, 12px);
  max-width: calc(100% - 40px);
  padding: fluid(3px, 4px);
  border-radius: var(--radius-pill);
  overflow-x: auto;

  /* 并排组成页首工具行时不再自行定位，宽度随内容，贴哪侧交给外层
   * （回放页把它与关注条一起推向右端） */
  &.is-flow {
    position: static;
    flex: none;
    max-width: none;
  }
}

/* 圆钮 32 → 28 与同排 tab 栏、关注条同步连续收：三者「内距 + 内容」走同一条曲线，
 * 工具行才不会在某个高度被最高项撑住 */
.floating-dock :deep(.el-button.is-circle) {
  width: fluid(28px, 32px);
  height: fluid(28px, 32px);
}
</style>
