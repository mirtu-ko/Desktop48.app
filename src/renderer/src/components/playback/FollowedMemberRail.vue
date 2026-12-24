<script setup lang="ts">
import type { FollowedMemberEntry } from '@renderer/composables/use-followed-member-entries'
import { ArrowDown, Close, StarFilled } from '@element-plus/icons-vue'
import { parseRecentUserIds, QUICK_FILTER_RECENT_KEY, rememberRecentUserId, sortByRecent } from '@renderer/utils/quick-filter-recent'
import { readStoredRaw, writeStoredRaw } from '@renderer/utils/storage'
import Tools from '@renderer/utils/tools'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

/**
 * 回放页的关注成员快速筛选条：一排圆形头像，点击只看某人的回放，再次点击同一项取消筛选。
 *
 * 纯展示组件：成员条目由 useFollowedMemberEntries 提供，选中态由父级持有
 * （与右上角级联筛选共用同一个筛选轴，见 pages/Playbacks.vue）。
 *
 * 版式：与右侧筛选 / 刷新控件同组贴右，自身也是一枚磨砂胶囊（共用 .frosted-surface）；
 * 宽度自适应：内容短时贴合内容；显示不下时把溢出条目收进「+N」第二排浮窗，
 * 不再把第一条撑宽或依赖横向滚动。
 *
 * 排序：在役分组在前、非现役分组在后；最近选过的成员只在各自分组内优先，
 * 选择记录按 userId 持久化。条目只留头像，姓名放进 title / aria-label。
 */
const props = withDefaults(defineProps<{
  members: FollowedMemberEntry[]
  /** 当前生效的筛选成员（null = 未筛选） */
  activeUserId?: string | null
}>(), {
  activeUserId: null,
})

const emit = defineEmits<{ select: [userId: string] }>()

const rootRef = ref<HTMLElement>()
const trackRef = ref<HTMLElement>()
const markRef = ref<HTMLElement>()
const chipMeasureRef = ref<HTMLElement>()
const toggleMeasureRef = ref<HTMLElement>()

/** 第二排浮窗是否展开（默认收起） */
const expanded = ref(false)

const recentIds = ref<string[]>(parseRecentUserIds(readStoredRaw(QUICK_FILTER_RECENT_KEY)))

function recordRecent(userId: string | null | undefined) {
  const id = userId?.trim()
  if (!id || recentIds.value[0] === id)
    return
  recentIds.value = rememberRecentUserId(recentIds.value, id)
  writeStoredRaw(QUICK_FILTER_RECENT_KEY, JSON.stringify(recentIds.value))
}

watch(() => props.activeUserId, recordRecent, { immediate: true })

const activeMembers = computed(() =>
  sortByRecent(props.members.filter(member => member.active), recentIds.value),
)
const restMembers = computed(() =>
  sortByRecent(props.members.filter(member => !member.active), recentIds.value),
)

/** 默认排序：在役分组整体在前，非现役分组在后；组内最近选过优先 */
const orderedMembers = computed(() => [...activeMembers.value, ...restMembers.value])

/** 当前宽度下第一条实际能展示的成员数；其余收进第二排浮窗 */
const visibleCount = ref(orderedMembers.value.length)
const visibleMembers = computed(() => orderedMembers.value.slice(0, visibleCount.value))
const hiddenMembers = computed(() => orderedMembers.value.slice(visibleCount.value))

function toItems(list: FollowedMemberEntry[]) {
  return list.map((member, index) => ({
    member,
    divider: index > 0 && !member.active && !!list[index - 1]?.active,
  }))
}

const items = computed(() => toItems(visibleMembers.value))
const hiddenItems = computed(() => toItems(hiddenMembers.value))

/** 轨道分隔线占位宽度（width 1px + 左右 margin 各 2px），须与 .follow-strip__divider 保持一致 */
const TRACK_DIVIDER_WIDTH = 5

function flexGap(style: CSSStyleDeclaration) {
  return Number.parseFloat(style.columnGap || style.gap || '0') || 0
}

function paddingX(style: CSSStyleDeclaration) {
  return (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0)
}

function getAvailableRootWidth(): number | null {
  const root = rootRef.value
  const trail = root?.parentElement
  const toolbar = trail?.parentElement
  if (!root || !trail || !toolbar || !toolbar.clientWidth)
    return null
  const toolbarGap = flexGap(getComputedStyle(toolbar))
  const trailGap = flexGap(getComputedStyle(trail))
  const tab = trail.previousElementSibling as HTMLElement | null
  const dock = root.nextElementSibling as HTMLElement | null
  return Math.max(
    0,
    toolbar.clientWidth - (tab?.offsetWidth ?? 0) - toolbarGap - (dock?.offsetWidth ?? 0) - trailGap,
  )
}

function trackContentWidth(count: number, chipWidth: number, gap: number, padX: number) {
  const dividerCount = activeMembers.value.length > 0 && count > activeMembers.value.length ? 1 : 0
  return padX
    + count * chipWidth
    + dividerCount * TRACK_DIVIDER_WIDTH
    + (count + dividerCount) * gap
}

function measure() {
  const root = rootRef.value
  const track = trackRef.value
  const total = orderedMembers.value.length
  if (!root || !track || !total || !chipMeasureRef.value) {
    visibleCount.value = total
    return
  }
  const available = getAvailableRootWidth()
  const chipWidth = chipMeasureRef.value.offsetWidth
  // 尚未布局（隐藏/宽度未就绪）时保留上次结果；可用宽度为 0 则走正常溢出计算，
  // 把条目收进 +N，而不是全部铺开导致溢出。
  if (available === null || !chipWidth) {
    visibleCount.value = Math.min(visibleCount.value, total)
    return
  }
  const rootStyle = getComputedStyle(root)
  const trackStyle = getComputedStyle(track)
  const rootPaddingX = paddingX(rootStyle)
  const rootGap = flexGap(rootStyle)
  const trackPaddingX = paddingX(trackStyle)
  const trackGap = flexGap(trackStyle)
  const markWidth = markRef.value?.offsetWidth ?? 0
  const allWidth = rootPaddingX + markWidth + rootGap
    + trackContentWidth(total, chipWidth, trackGap, trackPaddingX)
  if (allWidth <= available + 0.5) {
    visibleCount.value = total
    return
  }
  const toggleWidth = toggleMeasureRef.value?.offsetWidth ?? 46
  const maxTrackWidth = Math.max(
    0,
    available - rootPaddingX - markWidth - rootGap * 2 - toggleWidth,
  )
  let count = 0
  for (let candidate = 1; candidate < total; candidate++) {
    if (trackContentWidth(candidate, chipWidth, trackGap, trackPaddingX) <= maxTrackWidth + 0.5)
      count = candidate
    else
      break
  }
  visibleCount.value = count
}

let measureFrame: number | null = null
function scheduleMeasure() {
  if (measureFrame !== null)
    cancelAnimationFrame(measureFrame)
  measureFrame = requestAnimationFrame(() => {
    measureFrame = null
    measure()
  })
}

/** 无头像时的兜底字：姓名首字（官方号 / 名录未同步的账号走这条） */
function initial(name: string) {
  return (name || '?').slice(0, 1)
}

/** 在团是默认状态不展示，只标注暂休 / 退团 / 荣誉毕业生 */
function statusSuffix(member: FollowedMemberEntry) {
  if (member.active || !member.statusLabel)
    return ''
  return `（${member.statusLabel}）`
}

/** 无障碍标签保留动作说明；hover 提示只留姓名与非现役状态 */
function chipLabel(member: FollowedMemberEntry) {
  if (member.userId === props.activeUserId)
    return `取消筛选：${member.name}`
  return `只看 ${member.name} 的回放${statusSuffix(member)}`
}

function chipTitle(member: FollowedMemberEntry) {
  return `${member.name}${statusSuffix(member)}`
}

function selectMember(userId: string) {
  expanded.value = false
  emit('select', userId)
}

function toggleExpanded() {
  expanded.value = !expanded.value
}

function onDocumentPointerDown(event: PointerEvent) {
  if (!expanded.value)
    return
  if (!rootRef.value?.contains(event.target as Node))
    expanded.value = false
}

function onDocumentKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && expanded.value)
    expanded.value = false
}

/**
 * 条目增减 / 在役分组人数变化后重算第一条可容纳数量。
 * 最近选择的排序只改顺序、不改轨道总宽，不触发 measure（避免每次点选都同步量一遍布局）
 */
watch([() => orderedMembers.value.length, () => activeMembers.value.length], scheduleMeasure, { flush: 'post' })
watch(() => hiddenItems.value.length, (length) => {
  if (!length)
    expanded.value = false
})

let resizeObserver: ResizeObserver | undefined

onMounted(() => {
  document.addEventListener('pointerdown', onDocumentPointerDown, true)
  document.addEventListener('keydown', onDocumentKeydown)
  window.addEventListener('resize', scheduleMeasure)
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(scheduleMeasure)
    const trail = rootRef.value?.parentElement
    const toolbar = trail?.parentElement
    if (toolbar) {
      resizeObserver.observe(toolbar)
      if (toolbar.firstElementChild)
        resizeObserver.observe(toolbar.firstElementChild)
    }
    if (trail)
      resizeObserver.observe(trail)
    if (rootRef.value?.nextElementSibling)
      resizeObserver.observe(rootRef.value.nextElementSibling)
  }
  scheduleMeasure()
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  if (measureFrame !== null)
    cancelAnimationFrame(measureFrame)
  document.removeEventListener('pointerdown', onDocumentPointerDown, true)
  document.removeEventListener('keydown', onDocumentKeydown)
  window.removeEventListener('resize', scheduleMeasure)
})
</script>

<template>
  <div ref="rootRef" class="follow-strip frosted-surface" data-title-delay="250">
    <!-- 隐藏量具：测量头像按钮与 +N 按钮的真实宽度，供溢出收起计算使用 -->
    <span ref="chipMeasureRef" class="follow-chip follow-chip--measure" aria-hidden="true" />
    <button
      ref="toggleMeasureRef"
      type="button"
      class="follow-toggle follow-toggle--measure"
      tabindex="-1"
      aria-hidden="true"
    >
      <span>+{{ orderedMembers.length || 1 }}</span>
      <el-icon :size="9" class="follow-toggle__arrow">
        <ArrowDown />
      </el-icon>
    </button>

    <!-- 语义锚点：一枚鎏金星标（不带文案）。整条只有头像，若无标记就只剩一排人脸 -->
    <span ref="markRef" class="follow-strip__mark" title="已关注成员">
      <el-icon :size="12">
        <StarFilled />
      </el-icon>
    </span>

    <div ref="trackRef" class="follow-strip__track">
      <template v-for="item in items" :key="item.member.userId">
        <span v-if="item.divider" class="follow-strip__divider" aria-hidden="true" />
        <button
          type="button"
          class="follow-chip"
          :class="{ 'is-active': item.member.userId === activeUserId }"
          :aria-pressed="item.member.userId === activeUserId"
          :aria-label="chipLabel(item.member)"
          :title="chipTitle(item.member)"
          @click="selectMember(item.member.userId)"
        >
          <span class="follow-chip__avatar" :style="Tools.colorVarStyle('--chip-color', item.member.color)">
            <el-image class="follow-chip__img" :src="item.member.avatar" fit="cover" lazy>
              <template #placeholder>
                <span class="follow-chip__letter">{{ initial(item.member.name) }}</span>
              </template>
              <template #error>
                <span class="follow-chip__letter">{{ initial(item.member.name) }}</span>
              </template>
            </el-image>
            <!-- 选中角标：没有姓名可加粗，靠这枚小叉同时承担「已选中」与「再点取消」 -->
            <span v-if="item.member.userId === activeUserId" class="follow-chip__clear">
              <el-icon :size="8">
                <Close />
              </el-icon>
            </span>
          </span>
        </button>
      </template>
    </div>

    <!-- 溢出入口在轨道外：显示不下时把剩余成员收进第二排浮窗 -->
    <button
      v-if="hiddenItems.length"
      type="button"
      class="follow-toggle"
      :class="{ 'is-open': expanded }"
      :aria-expanded="expanded"
      aria-controls="follow-overflow-panel"
      :title="expanded ? '收起更多关注成员' : '展开更多关注成员'"
      @click="toggleExpanded"
    >
      <span>+{{ hiddenItems.length }}</span>
      <el-icon :size="9" class="follow-toggle__arrow">
        <ArrowDown />
      </el-icon>
    </button>

    <!-- 第二排浮窗：展示当前宽度下放不下的成员，保持原分组与组内顺序 -->
    <Transition name="follow-panel">
      <div
        v-if="expanded && hiddenItems.length"
        id="follow-overflow-panel"
        class="follow-panel frosted-surface no-scrollbar"
        role="group"
        aria-label="更多关注成员"
      >
        <template v-for="item in hiddenItems" :key="item.member.userId">
          <span v-if="item.divider" class="follow-strip__divider" aria-hidden="true" />
          <button
            type="button"
            class="follow-chip"
            :class="{ 'is-active': item.member.userId === activeUserId }"
            :aria-pressed="item.member.userId === activeUserId"
            :aria-label="chipLabel(item.member)"
            :title="chipTitle(item.member)"
            @click="selectMember(item.member.userId)"
          >
            <span class="follow-chip__avatar" :style="Tools.colorVarStyle('--chip-color', item.member.color)">
              <el-image class="follow-chip__img" :src="item.member.avatar" fit="cover" lazy>
                <template #placeholder>
                  <span class="follow-chip__letter">{{ initial(item.member.name) }}</span>
                </template>
                <template #error>
                  <span class="follow-chip__letter">{{ initial(item.member.name) }}</span>
                </template>
              </el-image>
              <span v-if="item.member.userId === activeUserId" class="follow-chip__clear">
                <el-icon :size="8">
                  <Close />
                </el-icon>
              </span>
            </span>
          </button>
        </template>
      </div>
    </Transition>
  </div>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;

/* 关注主题色：与直播卡的「已关注」金标同源，整条读作「关注」分组 */
.follow-strip {
  --rail-accent: var(--color-follow);

  position: relative;
  /* 与筛选器同组贴右：内容短时贴合内容，长了把溢出条目收进「+N」浮窗，
   * 不挤左侧的 tab 栏与右侧的筛选 / 刷新控件 */
  flex: 0 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  /* 内边距 + 头像块 = 整条高，与右侧工具条（内距 + 圆钮）走同一条曲线，三者齐平 */
  padding: fluid(3px, 4px);
  border-radius: var(--radius-pill);
  /* 玻璃底由全局 .frosted-surface 提供，与左上 tab 栏 / 右上工具条同一套 token */
}

.follow-chip--measure,
.follow-toggle--measure {
  position: absolute;
  visibility: hidden;
  pointer-events: none;
}

/* 语义锚点：鎏金星标，整条只有头像，没标记就只剩一排人脸（文案见模板） */
.follow-strip__mark {
  flex: none;
  display: inline-flex;
  align-items: center;
  padding-left: 4px;
  color: var(--rail-accent);
  cursor: default;
}

/* 轨道：放得下的头像单行排开，溢出部分由 measure() 收进「+N」浮窗 */
.follow-strip__track {
  flex: 0 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 0 2px;
}

/* 在役 / 非现役之间的分组线：同组容器内跨组时出现 */
.follow-strip__divider {
  flex: none;
  width: 1px;
  height: 16px;
  margin: 0 2px;
  background: var(--el-border-color);
}

/* 头像块：没有姓名，32px 见方即点击热区；圆形底片承载悬浮/选中反馈 */
.follow-chip {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: fluid(28px, 32px);
  height: fluid(28px, 32px);
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  cursor: pointer;
  transition: background-color 0.16s ease;

  &:hover {
    background: color-mix(in srgb, var(--rail-accent) 14%, transparent);
  }

  /* 选中：金色底片 + 头像外环（见下）+ 右下角小叉，三者叠加足以在纯头像里读出来 */
  &.is-active {
    background: color-mix(in srgb, var(--rail-accent) 22%, transparent);
  }
}

.follow-chip__avatar {
  position: relative;
  flex: none;
  width: 28px;
  height: 28px;
}

.follow-chip__img {
  width: 100%;
  height: 100%;
  border-radius: 50%;
  overflow: hidden;
  /* 未选中：队色细环（无队色回退中性边线），小头像上只留 1px 不抢视线 */
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--chip-color, var(--el-border-color)) 45%, transparent);
  transition: box-shadow 0.16s ease;
}

.follow-chip:hover .follow-chip__img {
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--chip-color, var(--rail-accent)) 70%, transparent);
}

.follow-chip.is-active .follow-chip__img {
  box-shadow:
    0 0 0 1px var(--el-bg-color-page),
    0 0 0 2px var(--rail-accent);
}

.follow-chip__letter {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  font-size: 12px;
  font-weight: 600;
  color: color-mix(in srgb, var(--chip-color, var(--brand-primary)) 68%, var(--ink-deep));
  background: color-mix(in srgb, var(--chip-color, var(--brand-primary)) 14%, var(--el-bg-color));
}

/* 选中角标：压在头像块右下角（-2px 外溢），金色小圆 + 白叉，不占额外宽度 */
.follow-chip__clear {
  position: absolute;
  right: -2px;
  bottom: -2px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  color: #fff;
  background: var(--rail-accent);
  box-shadow: 0 0 0 1.5px color-mix(in srgb, var(--el-bg-color) 92%, transparent);
}

/* 折叠入口：26px 高（与头像块近似同高），内描边环表示「还有一批」 */
.follow-toggle {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 26px;
  padding: 0 8px;
  border: none;
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: 11px;
  line-height: 1;
  color: var(--el-text-color-secondary);
  background: transparent;
  box-shadow: inset 0 0 0 1px var(--el-border-color);
  cursor: pointer;
  transition:
    color 0.16s ease,
    background-color 0.16s ease,
    box-shadow 0.16s ease;

  &:hover {
    color: var(--el-text-color-primary);
    background: var(--el-fill-color-light);
    box-shadow: inset 0 0 0 1px var(--el-border-color-dark);
  }

  &.is-open {
    color: var(--el-text-color-regular);
  }
}

.follow-toggle__arrow {
  transition: transform 0.16s ease;
}

.follow-toggle.is-open .follow-toggle__arrow {
  transform: rotate(180deg);
}

/* 第二排浮窗：锚在轨道下方，横向换行；条目多了限高滚动，不把工具栏撑宽 */
.follow-panel {
  position: absolute;
  top: calc(100% + fluid(6px, 8px));
  right: 0;
  z-index: 7;
  display: flex;
  flex-wrap: wrap;
  align-content: flex-start;
  gap: 5px;
  width: max-content;
  max-width: min(420px, calc(100vw - 32px));
  max-height: 176px;
  padding: fluid(5px, 7px);
  border-radius: var(--radius-lg);
  overflow-y: auto;
  overscroll-behavior: contain;
}

.follow-panel-enter-active,
.follow-panel-leave-active {
  transition:
    opacity 0.14s ease,
    transform 0.14s ease;
}

.follow-panel-enter-from,
.follow-panel-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

/* 无障碍：跟随系统「减少动态效果」关掉全部过渡 */
@media (prefers-reduced-motion: reduce) {
  .follow-chip,
  .follow-chip__img,
  .follow-toggle,
  .follow-toggle__arrow,
  .follow-panel-enter-active,
  .follow-panel-leave-active {
    transition: none;
  }
}
</style>
