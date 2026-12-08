<script setup lang="ts">
import type { MemberSection } from '@renderer/utils/member-list'
import type { MemberDetail } from '@renderer/utils/member-merge'
import type { SortKey } from '@renderer/utils/member-sort'
import type { StatsScope } from '@renderer/utils/member-stats'
import { Close, Grid, Menu } from '@element-plus/icons-vue'
import MemberBirthdayBanner from '@renderer/components/member/MemberBirthdayBanner.vue'
import MemberBirthdayCard from '@renderer/components/member/MemberBirthdayCard.vue'
import MemberCard from '@renderer/components/member/MemberCard.vue'
import MemberStatsBoard from '@renderer/components/member/MemberStatsBoard.vue'
import FloatingRefreshDock from '@renderer/components/ui/FloatingRefreshDock.vue'
import FloatingTabBar from '@renderer/components/ui/FloatingTabBar.vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import MemberDetailCard from '@renderer/components/ui/MemberDetailCard.vue'
import CardSkeletonGrid from '@renderer/components/ui/skeleton/CardSkeletonGrid.vue'
import { useMemberActions } from '@renderer/composables/use-member-actions'
import { useMemberSections } from '@renderer/composables/use-member-sections'
import { useMemberSync } from '@renderer/composables/use-member-sync'
import { useActiveFollows } from '@renderer/composables/use-pocket-follow'
import { useBlockedMembersStore } from '@renderer/stores/member-flags'
import { useMemberTreeStore } from '@renderer/stores/member-tree'
import Constants from '@renderer/utils/constants'
import { monthBirthdays, todayBirthdays } from '@renderer/utils/member-birthday'
import { excludeMembers } from '@renderer/utils/member-exclude'
import { memberCardKey } from '@renderer/utils/member-list'
import { buildAdjuncts, mergeMembers } from '@renderer/utils/member-merge'
import { applyElectionRanks } from '@renderer/utils/member-ranking'
import { SORT_OPTIONS } from '@renderer/utils/member-sort'
import { STATS_ALL_SCOPE } from '@renderer/utils/member-stats'
import { trackEvent } from '@renderer/utils/umami'
import { useDebounceFn, useEventListener } from '@vueuse/core'
import { ElMessage } from 'element-plus'
import { computed, onActivated, onDeactivated, onMounted, ref, shallowRef, TransitionGroup, watch } from 'vue'

/** 成员库页面：分团 tab + 工具条 + 分区卡片网格 + 详情抽屉。本文件只留布局与交互 */

/** 顶部 tab：5 个分团 + 末尾「成员库」与「数据看板」。分团项 key 为 groupId（与公演页共用 Constants.GroupTabs），后两项是自定义 key */
const LIBRARY_KEY = 'library'
/** 数据看板 tab：与其它 tab 不同，它不筛人，而是把成员库全量摊成图表（见 components/member/MemberStatsBoard.vue） */
const STATS_KEY = 'stats'
const GROUP_TAB_KEYS = ['10', '12', '11', '14', '21']

const MEMBER_TABS: Array<{ label: string, key: string, color: string }> = [
  ...GROUP_TAB_KEYS.map(key => Constants.GroupTabs.find(tab => tab.key === key) ?? { label: key, key, color: '' }),
  { label: '成员库', key: LIBRARY_KEY, color: 'var(--color-members)' },
  { label: '数据看板', key: STATS_KEY, color: 'var(--color-albums)' },
]

const activeKey = ref('10')
const isLibrary = computed(() => activeKey.value === LIBRARY_KEY)
const isStats = computed(() => activeKey.value === STATS_KEY)

/**
 * 数据看板的统计范围：**不复用左上角的 tab**。
 * 左上角 tab 管的是成员列表（切 tab 就换一批卡），看板要的是「全库一眼看全」，
 * 且分团范围在「数据」tab 里也能随时切 —— 两套状态绑在一起会让用户切进来先看到 40 人而不是 200 人。
 * GroupTabs 第一项就是「全部」（key '0'），直接拿它当选项表。
 */
const STATS_SCOPES: StatsScope[] = Constants.GroupTabs.map(tab => ({
  label: tab.label,
  key: tab.key,
  color: tab.color || undefined,
}))

const statsScope = ref(STATS_ALL_SCOPE)

/** 合并后的成员列表：整体替换不就地修改，用 shallowRef 避免为千条 30+ 字段对象建深层 Proxy */
const members = shallowRef<MemberDetail[]>([])
const loading = ref(true)

/** 当前查看详情的成员（null = 抽屉关闭） */
const selectedMember = ref<MemberDetail | null>(null)

/** 打开详情抽屉：列表卡片 / 生日墙 / 生日贺卡 / 数据看板四个入口共用 */
function openMemberDetail(member: MemberDetail | null) {
  if (!member)
    return
  selectedMember.value = member
  trackEvent('member:detail_open', { starName: member.realName || member.nickname, from: 'members' })
}

/** 屏蔽名单：模块级共享状态，机制见 stores/member-flags.ts */
const { refreshBlockedMembers } = useBlockedMembersStore()

/** 关注名单：登录后读口袋关注、游客用本机收藏（见 composables/use-pocket-follow.ts），直播列表页共用同一份 */
const { refreshFollowedMembers } = useActiveFollows()

/** 关注 / 屏蔽的互斥规则集中在 use-member-actions.ts（本页卡片与各处详情抽屉共用同一份） */
const { isBlocked, isFollowed, toggleBlockMember, toggleFollowMember } = useMemberActions()

/** 成员树：全局单例（与回放页筛选器共用同一份，同步完成后由 store 统一作废重拉） */
const { loadTree } = useMemberTreeStore()

// ===== 搜索 =====

const keyword = ref('')
/** 防抖后的搜索词（120 ms）：输入即时回显，过滤与千卡高亮合并成一次重算；清空时立即生效 */
const debouncedKeyword = ref('')
const syncDebouncedKeyword = useDebounceFn((value: string) => {
  // 防抖窗口内输入已被改写或清空时丢弃这次过期写入：清空路径（Esc / X 按钮）是直接赋值 debouncedKeyword 的，
  // 不会取消已排队的定时器，不拦截就会把旧关键词回写进 debouncedKeyword——搜索框空了列表却还在过滤
  if (keyword.value !== value)
    return
  debouncedKeyword.value = value
}, 120)
watch(keyword, (value) => {
  if (!value) {
    debouncedKeyword.value = ''
    return
  }
  syncDebouncedKeyword(value)
})
const searchInputRef = ref<HTMLInputElement>()
const searchFocused = ref(false)

function clearKeyword() {
  keyword.value = ''
  debouncedKeyword.value = ''
  searchInputRef.value?.focus()
}

// ===== 排序 / 密度 =====

const sortKey = ref<SortKey>('default')

/** 卡片密度偏好：纯展示偏好，落 localStorage 而非 app-config（不值得为此走 IPC） */
const DENSITY_STORAGE_KEY = 'members:density'
const compact = ref(readDensity())

function readDensity(): boolean {
  try {
    return localStorage.getItem(DENSITY_STORAGE_KEY) === 'compact'
  }
  catch {
    // 存储不可用（隐私模式等）时按默认密度走
    return false
  }
}

function setCompact(value: boolean) {
  compact.value = value
  try {
    localStorage.setItem(DENSITY_STORAGE_KEY, value ? 'compact' : 'comfortable')
  }
  catch {
    // 写不进去就退化成「本次会话内生效」，不影响功能
  }
}

const { normalizedKeyword, sections, activeCount, inactiveCount, memberCount } = useMemberSections({
  members,
  activeKey,
  isLibrary,
  keyword: debouncedKeyword,
  sortKey,
})

/** 仅在中小分区且非搜索态启用 FLIP 动画：大列表（成员库/退团数百张卡）或打字过滤时关闭 TransitionGroup 避免全量 getBoundingClientRect 回流 */
const FLIP_MAX_ITEMS = 60
function shouldUseFlip(section: MemberSection): boolean {
  return !normalizedKeyword.value && section.members.length <= FLIP_MAX_ITEMS
}

/** 工具条 / 列表末尾共用的计数文案：搜索中改说「命中」，避免和总人数混淆 */
const countText = computed(() => {
  if (normalizedKeyword.value)
    return `命中 ${memberCount.value} 人`
  return isLibrary.value
    ? `在团 ${activeCount.value} 人 · 离团 ${inactiveCount.value} 人`
    : `在团 ${activeCount.value} 人`
})

const emptyText = computed(() => normalizedKeyword.value ? '没有匹配的成员' : '暂无成员信息')

// 首次/切换后无成员数据时展示骨架；已有数据刷新不整页遮罩
const showSkeleton = computed(() => loading.value && members.value.length === 0)

// ===== 生日墙 =====

/** 「今天」的基准时刻：页面被 keep-alive 常驻，重新激活时刷新一次，跨零点后倒计时才不会算错 */
const today = ref(new Date())

/** 当前 tab 范围内的成员（不接搜索词）：生日墙跟着分团 tab 走，与下方列表同一批人 */
const tabMembers = computed(() =>
  isStats.value
    ? []
    : members.value.filter(member => isLibrary.value || String(member.groupId) === activeKey.value),
)

/** 本月寿星（含本月已过完的），按日期升序；为空时整块生日墙不渲染 */
const monthEntries = computed(() => monthBirthdays(tabMembers.value, today.value))

/** 今日寿星：生日贺卡只承载这批人，非今日寿星不进贺卡 */
const todayEntries = computed(() => todayBirthdays(monthEntries.value))

/** 生日贺卡是否打开：打开期间本页的 / 与 Esc 快捷键让给贺卡（← → 切寿星、Esc 关闭） */
const cardOpen = ref(false)

/** 跨零点后今日寿星可能清空：浮层随之卸载，标记也要收起，否则页面快捷键会一直被挡住 */
watch(todayEntries, (entries) => {
  if (!entries.length)
    cardOpen.value = false
})

// ===== 详情卡片的 ↑ / ↓ 切换 =====

/** 按当前可见顺序（分区顺序 + 分区内排序）铺平成一条链，切成员不跳出当前 tab / 搜索结果 */
const visibleMembers = computed(() => sections.value.flatMap(section => section.members))

/** 用 memberCardKey 而非 userId 定位：兼任记录与本人共用 userId，只有它能区分两张卡 */
const selectedIndex = computed(() => {
  const current = selectedMember.value
  if (!current)
    return -1
  const key = memberCardKey(current)
  return visibleMembers.value.findIndex(member => memberCardKey(member) === key)
})

const hasPrevMember = computed(() => selectedIndex.value > 0)
const hasNextMember = computed(() =>
  selectedIndex.value >= 0 && selectedIndex.value < visibleMembers.value.length - 1,
)

function stepMember(delta: number) {
  const next = visibleMembers.value[selectedIndex.value + delta]
  if (next)
    selectedMember.value = next
}

onMounted(() => {
  today.value = new Date()
  fetchMembers()
  refreshBlockedMembers()
  refreshFollowedMembers()
})

/** 拉取两个数据源并合并（挂载初始化 / 双击 tab / 更新数据库后共用）。成员树走 stores/member-tree 的缓存；
 * 兼任成员由 buildAdjuncts 以本人档案为底座并入其兼任队伍 */
async function fetchMembers() {
  loading.value = true
  try {
    // ★ 跨进程：preload/index.ts → main/ipc/register-database-ipc.ts
    const [tree, payload] = await Promise.all([
      loadTree(),
      window.mainAPI.getAllMembers(),
    ])
    const merged = applyElectionRanks(mergeMembers(tree, payload?.allmembers))
    // 在取数出口一次性屏蔽非 48 系衍生团体（丝芭影视 / 燃烧吧团魂 / Error404Girls / 新星闪耀计划）：
    // 列表分区、人数文案、生日墙、数据看板全部读 members，在这里滤掉就不必每处消费点各滤一遍
    members.value = excludeMembers([...merged, ...buildAdjuncts(merged, tree, payload?.adjuncts)])
  }
  catch (error) {
    console.error('获取成员信息失败:', error)
    ElMessage.error('获取成员信息失败，请稍后重试')
  }
  finally {
    loading.value = false
  }
}

/** 切换 tab：FloatingTabBar 的 change 事件载荷是 string，这里按已知 tab 收窄 */
function changeTab(key: string) {
  if (MEMBER_TABS.some(tab => tab.key === key))
    activeKey.value = key
}

/** 成员同步：loading 态与接口调用集中在 use-member-sync.ts（与首页启动兜底共用） */
const { isSyncing, syncMembers } = useMemberSync()

/** 更新成员数据库：从接口同步最新名单，成功后刷新本页 */
async function updateMembers() {
  const ok = await syncMembers()
  if (ok)
    await fetchMembers()
}

// ===== 分区展示派生 =====
/** 分区内联变量：队色贯穿分区底、标题药丸、人数徽章 */
function sectionStyle(section: MemberSection) {
  return section.accent ? { '--sec-accent': section.accent } : undefined
}

/** 分区标题左侧图标：优先队伍徽章，退分团官方 logoPng（groupLogo 有 GroupLogoFallback 兜底，恒非空） */
function badgeSrc(section: MemberSection) {
  return section.teamBadge || section.groupLogo
}

// ===== 快捷键：/ 聚焦搜索，Esc 清空并失焦 =====
// 页面被 keep-alive 缓存，失活实例不应再响应按键
const keyboardEnabled = ref(true)

onActivated(() => {
  keyboardEnabled.value = true
  today.value = new Date()
})
onDeactivated(() => {
  keyboardEnabled.value = false
  // 贺卡遮罩 Teleport 到 body，页面失活时不会自己消失，切页顺手收起
  cardOpen.value = false
})

function onKeydown(event: KeyboardEvent) {
  if (!keyboardEnabled.value || isStats.value || cardOpen.value)
    return
  // 抽屉 / 对话框打开时不抢按键（Esc 归弹层）
  if (document.querySelector('.el-overlay:not([style*="display: none"])'))
    return

  const target = event.target as HTMLElement | null
  const typing = !!target && (target.tagName === 'INPUT' || target.isContentEditable)

  if (event.key === '/' && !typing) {
    event.preventDefault()
    searchInputRef.value?.focus()
  }
  else if (event.key === 'Escape' && typing && keyword.value) {
    keyword.value = ''
    searchInputRef.value?.blur()
  }
}

useEventListener(window, 'keydown', onKeydown)
</script>

<template>
  <div class="page-root">
    <!-- 左上角浮动分团切换：5 个分团 + 成员库 + 数据看板；双击当前 tab 刷新列表 -->
    <FloatingTabBar :tabs="MEMBER_TABS" :active="activeKey" @change="changeTab" @refresh="fetchMembers" />

    <!-- 工具条：搜索 / 排序 / 密度 / 计数。与 tab 栏、Dock 一样是浮层（不占流内横带），
         胶囊挂 .frosted-surface（同一套玻璃 token）；数据看板不要这些控件，整条隐藏 -->
    <div v-if="!isStats" class="member-toolbar">
      <label class="search-box frosted-surface" :class="{ 'is-focused': searchFocused }">
        <MediaIcon name="search" :size="14" />
        <input
          ref="searchInputRef"
          v-model="keyword"
          class="search-input"
          type="text"
          placeholder="搜索姓名 / 昵称 / 拼音缩写"
          @focus="searchFocused = true"
          @blur="searchFocused = false"
        >
        <button
          v-if="keyword"
          class="search-clear"
          type="button"
          title="清空搜索（Esc）"
          @click="clearKeyword"
        >
          <el-icon :size="13">
            <Close />
          </el-icon>
        </button>
      </label>

      <div class="segmented frosted-surface">
        <button
          v-for="option in SORT_OPTIONS"
          :key="option.key"
          class="segmented__item"
          :class="{ 'is-active': sortKey === option.key }"
          :title="option.title"
          type="button"
          @click="sortKey = option.key"
        >
          {{ option.label }}
        </button>
      </div>

      <!-- 密度切换：大卡在左。图标按「格子的多少与大小」取，别按名字取 ——
           EP 的 Menu 是四块大方块（大卡），Grid 是一片密集小格（紧凑） -->
      <div class="segmented segmented--icon frosted-surface">
        <button
          class="segmented__item"
          :class="{ 'is-active': !compact }"
          type="button"
          title="大卡"
          @click="setCompact(false)"
        >
          <el-icon :size="14">
            <Menu />
          </el-icon>
        </button>
        <button
          class="segmented__item"
          :class="{ 'is-active': compact }"
          type="button"
          title="紧凑"
          @click="setCompact(true)"
        >
          <el-icon :size="14">
            <Grid />
          </el-icon>
        </button>
      </div>

      <span class="toolbar-count">{{ countText }}</span>
    </div>

    <el-scrollbar class="scrollbar-wrapper">
      <!-- 数据看板：与成员列表互斥的整屏视图，不吃搜索 / 排序 / 密度 -->
      <MemberStatsBoard
        v-if="isStats"
        v-model:scope="statsScope"
        class="members-stats"
        :members="members"
        :scopes="STATS_SCOPES"
        @select="openMemberDetail"
      />

      <template v-else>
        <CardSkeletonGrid
          v-if="showSkeleton"
          class="members-skeleton"
          :count="12"
          min-item-width="118px"
          gap="6px"
          aspect-ratio="1"
          media-radius="50%"
          :line-widths="[68, 44]"
        />
        <div v-else class="members-container">
          <!-- 生日墙：本月寿星横幅，跟着当前分团 tab 走；贺卡入口就在这条横幅里 -->
          <MemberBirthdayBanner
            v-if="monthEntries.length"
            :entries="monthEntries"
            @select="openMemberDetail"
            @card="cardOpen = true"
          />

          <!-- 生日贺卡：半透明蒙层 + 弹卡，Teleport 到 body；只承载今日寿星，卡面与分享图同源 -->
          <MemberBirthdayCard
            v-if="todayEntries.length"
            v-model:open="cardOpen"
            :entries="todayEntries"
            :today="today"
            @select="openMemberDetail"
          />

          <!-- 分区：一层极淡的队色底 + 同色描边，让每支队伍自成一块 -->
          <section
            v-for="section in sections"
            :key="section.key"
            class="group-section"
            :class="{ 'is-muted': section.muted }"
            :style="sectionStyle(section)"
          >
            <h2 class="team-title">
              <span class="team-badge-box">
                <img
                  v-if="badgeSrc(section)"
                  class="team-badge-img"
                  :src="badgeSrc(section)"
                  alt=""
                >
              </span>
              <span
                class="section-title"
                :class="{ 'section-title--muted': section.muted }"
              >
                {{ section.title }}
                <span class="section-count">{{ section.members.length }}</span>
              </span>
            </h2>

            <!-- 中小分区用 TransitionGroup 做 FLIP 排序归位；大分区或搜索过滤切普通 div 跳过全量布局测量 -->
            <component
              :is="shouldUseFlip(section) ? TransitionGroup : 'div'"
              v-bind="shouldUseFlip(section) ? { name: 'card', tag: 'div' } : {}"
              class="member-list"
              :class="{ 'is-compact': compact }"
            >
              <!-- key 见 memberCardKey：兼任记录走档案主键，官网独有的补充成员走 sid 兜底 -->
              <MemberCard
                v-for="(member, index) in section.members"
                :key="memberCardKey(member)"
                :member="member"
                :index="index"
                :compact="compact"
                :keyword="debouncedKeyword"
                :blocked="!!member.userId && isBlocked(member.userId)"
                :followed="!!member.userId && isFollowed(member.userId)"
                @select="openMemberDetail(member)"
                @toggle-follow="toggleFollowMember"
                @toggle-block="toggleBlockMember"
              />
            </component>
          </section>

          <el-empty
            v-if="!loading && memberCount === 0"
            class="page-empty"
            :image-size="120"
            :description="emptyText"
          >
            <el-button v-if="normalizedKeyword" type="primary" @click="clearKeyword">
              清空搜索
            </el-button>
          </el-empty>
        </div>

        <div v-if="memberCount > 0" class="list-end">
          {{ countText }}
        </div>
      </template>
    </el-scrollbar>

    <!-- 右上角浮动操作条 -->
    <FloatingRefreshDock
      :loading="isSyncing || loading"
      title="更新成员数据库"
      @refresh="updateMembers"
    >
      <span class="dock-note">更新成员数据库</span>
    </FloatingRefreshDock>

    <!-- 成员详情卡片：两个数据源合并后的同一个详情页 -->
    <MemberDetailCard
      :member="selectedMember"
      :blocked="!!selectedMember?.userId && isBlocked(selectedMember.userId)"
      :followed="!!selectedMember?.userId && isFollowed(selectedMember.userId)"
      :has-prev="hasPrevMember"
      :has-next="hasNextMember"
      @close="selectedMember = null"
      @prev="stepMember(-1)"
      @next="stepMember(1)"
      @toggle-block="m => toggleBlockMember(m, 'detail', 'members')"
      @toggle-follow="m => toggleFollowMember(m, 'detail', 'members')"
    />
  </div>
</template>

<style scoped lang="scss">
@use '../assets/css/fluid' as *;

/* 页面骨架：与直播 / 公演 / 总选页同构 —— 全局 .page-root 负责定位与裁剪，里面只有
 * 一个满高滚动区，tab 栏 / 工具条 / Dock 全是浮层。这里只算一处顶部预留：
 * 浮层工具条压在滚动区上，内容得从它下面开始（tab 栏预留 + 胶囊高度 + 间距） */
.page-root {
  /* 注意：自定义属性的值不经 Sass 求值，fluid() 必须走插值，否则这里会留下字面的 fluid(...) 而整条失效 */
  --member-top-reserve: calc(var(--tabbar-offset-top) + #{fluid(30px, 34px)} + #{fluid(8px, 10px)});
}

/* ===== 工具条 =====
 * 浮在滚动区上方，而不是占一条流内横带：否则页面顶部会多出一块只有工具条的空白区，
 * 与其他页面「一整块画布 + 浮层」的结构不一致 */
.member-toolbar {
  position: absolute;
  top: var(--tabbar-offset-top);
  left: 0;
  right: 0;
  z-index: 5;
  display: flex;
  flex-wrap: wrap;
  gap: fluid(8px, 10px);
  align-items: center;
  padding: 0 var(--space-page-x);
  /* 只有胶囊接收点击，条带上空出来的地方让给下面的卡片 */
  pointer-events: none;

  > * {
    pointer-events: auto;
  }
}

.search-box {
  flex: 1 1 200px;
  display: flex;
  gap: 8px;
  align-items: center;
  min-width: 0;
  max-width: 320px;
  height: fluid(30px, 34px);
  padding: 0 10px 0 12px;
  border-radius: var(--radius-pill);
  color: var(--el-text-color-placeholder);
  cursor: text;
  transition: box-shadow 0.2s ease;

  /* 聚焦反馈走自绘描边（全局已隐藏 outline）；玻璃的 --glass-lip 保留，否则胶囊会“瘪”下去 */
  &.is-focused {
    color: var(--brand-primary);
    box-shadow:
      inset 0 0 0 1.5px rgba(var(--brand-rgb), 0.55),
      0 0 0 3px rgba(var(--brand-rgb), 0.12),
      var(--glass-lip);
  }
}

.search-input {
  flex: 1;
  min-width: 0;
  border: none;
  font-family: inherit;
  font-size: 13px;
  color: var(--el-text-color-primary);
  background: transparent;

  &::placeholder {
    color: var(--el-text-color-placeholder);
  }
}

.search-clear {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: 50%;
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color);
  cursor: pointer;
  transition:
    color 0.15s ease,
    background-color 0.15s ease;

  &:hover {
    color: #fff;
    background: var(--el-color-danger);
  }
}

/* 分段控件：排序 / 密度共用（底色与描边来自 .frosted-surface） */
.segmented {
  flex: none;
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: var(--radius-pill);

  &--icon .segmented__item {
    width: fluid(28px, 30px);
    padding: 0;
  }

  &__item {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: fluid(24px, 26px);
    padding: 0 fluid(10px, 12px);
    border: none;
    border-radius: var(--radius-pill);
    font-family: inherit;
    font-size: 12px;
    color: var(--el-text-color-regular);
    background: transparent;
    cursor: pointer;
    transition:
      color 0.18s ease,
      background-color 0.18s ease,
      box-shadow 0.18s ease;

    &:hover {
      color: var(--brand-primary-dark);
      background: rgba(var(--brand-rgb), 0.1);
    }

    &.is-active {
      color: #fff;
      font-weight: 600;
      background: var(--gradient-brand);
      box-shadow: var(--shadow-glow);
    }
  }
}

.toolbar-count {
  flex: none;
  margin-left: auto;
  font-size: 12px;
  color: var(--el-text-color-secondary);
  font-variant-numeric: tabular-nums;
}

/* ===== 滚动区 =====
 * 满高单层：全局 .scrollbar-wrapper 就是 height:100%，不再由 flex 分配高度 */
.members-container {
  /* 顶部让开浮层工具条（--member-top-reserve）；底部留卡片悬停上浮与阴影 */
  padding: var(--member-top-reserve) var(--space-page-x) fluid(6px, 8px);
}

/* 数据看板：工具条整条隐藏后，顶部让位改由这里的 --page-pad 承担（已含浮动 tab 栏高度） */
.members-stats {
  padding: var(--page-pad);
}

.members-skeleton {
  /* 与列表同一处顶部预留，骨架换成卡片时不跳版 */
  padding: var(--member-top-reserve) var(--space-page-x) fluid(6px, 8px);

  /* 骨架与卡片同构（透明底、92px 圆头像、文案行居中），加载完成时不跳版 */
  :deep(.skeleton-card) {
    overflow: visible;
    border: none;
    background: transparent;
    box-shadow: none;
  }

  :deep(.skeleton-media) {
    width: 92px;
    margin: 0 auto;
  }

  :deep(.skeleton-body) {
    margin-top: 14px;
    padding: 0 4px;
  }
}

/* ===== 分区：队色底 + 同色描边 =====
 * 底色平铺：标题条比它深一档当分区头，平铺时两者的分界最干净 */
.group-section {
  --sec-accent: var(--brand-primary);

  padding: fluid(8px, 10px) 14px fluid(10px, 14px);
  border-radius: var(--radius-lg);
  background: color-mix(in srgb, var(--sec-accent) 5%, var(--el-bg-color));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--sec-accent) 14%, transparent);

  & + .group-section {
    margin-top: fluid(10px, 14px);
  }

  /* 暂休 / 退团：没有队伍色，退成中性灰底，不与在团队伍抢注意力 */
  &.is-muted {
    --sec-accent: var(--el-text-color-secondary);

    background: var(--el-fill-color-lighter);
    box-shadow: inset 0 0 0 1px var(--el-border-color-lighter);
  }
}

/* 分区标题：队伍徽章 + 队名 + 人数徽章，兼作分区的头部色带 */
.team-title {
  display: flex;
  gap: 12px;
  align-items: center;
  /* 负外边距抵消分区的内边距：标题条铺满分区整宽 */
  margin: fluid(-8px, -10px) -14px fluid(8px, 10px);
  padding: fluid(8px, 10px) 16px;
  border-radius: var(--radius-lg) var(--radius-lg) 0 0;
  background: color-mix(in srgb, var(--sec-accent) 11%, var(--el-bg-color));
  /* 描边跟着标题走一圈，否则分区外框的顶边会被标题条盖掉、只余下三边 */
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--sec-accent) 14%, transparent);

  /* 统一尺寸的徽章盒子：图标等比缩放入内（图标恒有值，见 badgeSrc / GroupLogoFallback） */
  .team-badge-box {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    width: fluid(36px, 44px);
    height: fluid(36px, 44px);

    .team-badge-img {
      max-width: 100%;
      max-height: 100%;
      width: auto;
      height: auto;
      object-fit: contain;
    }
  }

  /* 复用全局分区标题，撑满剩余宽度；强调色接到分区队色上（药丸与人数徽章同色）；
     头部条自带底色与描边，尾部渐隐线与其重复，隐藏 */
  .section-title {
    flex: 1;
    min-width: 0;
    margin: 0;
    --st-accent: var(--sec-accent);

    &::after {
      display: none;
    }
  }
}

/* 暂休 / 退团分区：标题条跟随分区退成中性灰 */
.group-section.is-muted .team-title {
  background: var(--el-fill-color-light);
  box-shadow: inset 0 0 0 1px var(--el-border-color-lighter);
}

/* ===== 卡片列表网格（卡片自身的样式见 components/member/MemberCard.vue） ===== */
.member-list {
  display: grid;
  gap: 6px;
  grid-template-columns: repeat(auto-fill, minmax(118px, 1fr));

  /* 紧凑档：列更窄；头像与文案的收小由 MemberCard 的 compact prop 负责 */
  &.is-compact {
    gap: 4px;
    grid-template-columns: repeat(auto-fill, minmax(88px, 1fr));
  }
}

/* ===== 列表过渡：卡片平滑归位（TransitionGroup 打在子组件根节点上，父级 scope 照样命中） ===== */

/**
 * 入场用 CSS animation 而非 TransitionGroup 的 enter 过渡：本页被 keep-alive 缓存，切回来时卡片
 * 整体离文档后重插，animation 会重跑一遍（「每次进来都一个一个落位」）；transition 只在新增时
 * 触发一次，同批元素复用 DOM 不重播。节奏与总选页名次卡一致：--i 由卡片内联注入（封顶 20），
 * 步长 22ms，最晚约 0.44s 起跳。
 */
.member-list > * {
  /* backwards 而非 both：both 会让收尾值常驻，压掉 hover / FLIP 对 transform 的接管 */
  animation: member-in 0.34s ease backwards;
  animation-delay: calc(var(--i, 0) * 22ms);
}

@keyframes member-in {
  from {
    opacity: 0;
    transform: translateY(10px) scale(0.96);
  }
}

/* FLIP：位置变化的卡片滑到新位置，而不是瞬移 */
.card-move {
  transition: transform 0.34s cubic-bezier(0.22, 1, 0.36, 1);
}

/* 离场不做过场：搜索过滤时可能整屏一起消失，留在网格里会拖出一片幽灵 */
.card-leave-active {
  transition: none;
}

/* 空态：样式见全局 .page-empty（竖直留白，视觉上与浮动切换器保持对称） */

/* 系统「减少动态效果」下关掉本页的装饰性动画（卡片自身的见 MemberCard.vue） */
@media (prefers-reduced-motion: reduce) {
  .member-list > * {
    animation: none;
  }

  .card-move,
  .segmented__item {
    transition: none;
  }
}
</style>
