<script setup lang="ts">
import Tools from '@renderer/utils/tools'
import { computed } from 'vue'

/**
 * 队伍徽标：左列条目、右栏头部、资料卡三处共用的唯一实现。
 *
 * 此前三份各写一套（两份 @extend %soft-tag 的淡底版本、资料卡一份渐变实底），
 * 圆角 / 内边距 / 字距都不一致，改一处忘一处。样式只在这里定义，
 * 调用方传队伍与队色即可，不再各自 @extend 或覆写。
 *
 * 队色是识别队伍的标识（与队徽、队名同源于成员树的 teamColor），原样作为色相使用；
 * 不做混白 / 压暗 / 渐变——改了色相就不是那支队了。
 */
const props = defineProps<{
  /** 服务端队名（可带 TEAM 前缀，组件内统一剥掉） */
  teamName?: string
  /** 队色，裸 HEX 或 #HEX 均可；空值回退品牌主色 */
  teamColor?: string
  /** 官方频道（袋王 / 各团官方号）无队伍归属：徽标文案固定「官方」，底色走品牌主色 */
  official?: boolean
}>()

/** 文案：官方号固定「官方」，成员队伍剥掉 TEAM 前缀；都没有则整枚不渲染 */
const label = computed(() => {
  if (props.official)
    return '官方'
  return Tools.shortTeamName(props.teamName || '').trim()
})

/** 色相：官方号与缺队色时取品牌主色，其余原样使用队伍提供的确切色值 */
const badgeColor = computed(() => {
  const hex = props.official ? '' : Tools.toHex(props.teamColor)
  return hex || 'var(--brand-primary)'
})
</script>

<template>
  <span
    v-if="label"
    class="team-badge"
    :class="{ 'is-official': official }"
    :title="official ? '官方频道' : `队伍：${label}`"
  >{{ label }}</span>
</template>

<style scoped lang="scss">
/* 淡底 + 淡描边：与 %soft-tag（本地 / 临时 / 已关闭）同规格，队色只作色相不铺满面积。
 * 队伍是身份标识而非状态，故不加描边以外的投影，深度交给页面本身的分层 */
.team-badge {
  --tag-color: v-bind(badgeColor);

  flex: none;
  padding: 0 6px;
  border-radius: 8px;
  font-size: 10px;
  font-weight: 600;
  line-height: 16px;
  color: var(--tag-color);
  background: color-mix(in srgb, var(--tag-color) 12%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--tag-color) 30%, transparent);
  white-space: nowrap;
}
</style>
