<script setup lang="ts">
import type { LiveListItem } from '@renderer/services/api-types'
import type { MemberDetail } from '@renderer/utils/member-merge'
import { isTraineeTeam } from '@common/member-team-promotion'
import { Promotion, Star, StarFilled } from '@element-plus/icons-vue'
import RoomPromotionDialog from '@renderer/components/rooms/RoomPromotionDialog.vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { useFloatPlayersStore } from '@renderer/stores/float-players'
import { useMemberDirectoryStore } from '@renderer/stores/member-directory'
import { useMemberTeamPromotionStore } from '@renderer/stores/member-team-promotion'
import { resolveMemberWeibo } from '@renderer/utils/member-text'
import Tools from '@renderer/utils/tools'
import dayjs from 'dayjs'
import { ElMessage } from 'element-plus'
import { computed, ref, watch } from 'vue'

/** 房间资料卡入参（PocketRoom 的最小子集；live 为该成员当前在播直播） */
const props = defineProps<{
  userId: number
  nickname: string
  avatar: string
  teamName: string
  teamColor: string
  /** 官方频道（袋王 / 各团官方号，无队伍归属） */
  official?: boolean
  live: LiveListItem | null
  /** 口袋账号侧是否已关注（未登录 / 本地独有时为 false） */
  pocketFollowed?: boolean
  /** 本机名单里是否已收录（local / both） */
  localFollowed?: boolean
  /** 口袋关注 / 取关请求进行中 */
  pocketFollowBusy?: boolean
  /** 本地关注 / 取关请求进行中 */
  localFollowBusy?: boolean
  /** 口袋关注名单未同步：账号侧状态不可信，主开关禁用并说明原因 */
  pocketUnavailable?: boolean
  /** 游客模式：只保留本机关注操作，隐藏口袋关注与翻牌入口 */
  guest?: boolean
}>()

/** 关注开关、详情与翻牌入口：状态与数据编排留在房间页，卡片只负责展示与触发 */
const emit = defineEmits<{ togglePocketFollow: [], toggleLocalFollow: [], openDetail: [], openFanpai: [] }>()

/** 任一请求在途：两个入口互斥，避免并发改出来回跳的状态 */
const followBusy = computed(() => props.pocketFollowBusy === true || props.localFollowBusy === true)
const pocketDisabled = computed(() => props.pocketUnavailable === true || props.localFollowBusy === true)

const pocketTitle = computed(() => {
  if (props.pocketUnavailable)
    return '口袋关注未同步，稍后刷新再试'
  return props.pocketFollowed ? '取消口袋关注（会同步到账号）' : '在口袋账号关注该成员'
})

const { findMemberByUserId } = useMemberDirectoryStore()

/** 官方账号不是成员：不查成员名录，卡片标题改为「官方账号」 */
const isOfficial = computed(() => props.official === true)

/** 名录反查结果：查不到（成员库未同步）时卡片降级只用房间自带字段 */
const member = ref<MemberDetail | null>(null)

/** 反查序号：快速切房间时只接受最后一次查询的结果，避免旧响应写回新房间 */
let memberLookupSeq = 0

watch(
  [() => props.userId, isOfficial],
  async ([userId, official]) => {
    const seq = ++memberLookupSeq
    member.value = null
    if (official || !Number.isFinite(Number(userId)))
      return
    try {
      const found = await findMemberByUserId(userId)
      if (seq === memberLookupSeq)
        member.value = found
    }
    catch {
      // 成员库未同步：保持 null，卡片降级为只用房间自带字段
    }
  },
  { immediate: true },
)

const cardAvatar = computed(() => member.value?.avatar || props.avatar)

const { promotionOf, clearPromotion } = useMemberTeamPromotionStore()
const promotion = computed(() => promotionOf(props.userId))
const isTrainee = computed(() => isTraineeTeam(props.teamName))

/** 升格三态：还没设 / 她仍是预备生 / 她已正式升格（升格后本地记录可清） */
type PromotionState = 'none' | 'active' | 'fulfilled'
const promotionState = computed<PromotionState>(() => {
  if (!promotion.value)
    return 'none'
  return isTrainee.value ? 'active' : 'fulfilled'
})
const promotionButtonLabel = computed(() => ({
  none: '为她升格（仅本机）',
  active: '调整或取消升格',
  fulfilled: '她已正式升格，点击清除本机记录',
})[promotionState.value])
const promoteIcon = computed(() => ({
  none: 'promote',
  active: 'unpromote',
  fulfilled: 'check',
} as const)[promotionState.value])

/** 弹窗开关：队伍目录、预演与写入都在 RoomPromotionDialog 里，这里只管按钮三态 */
const promotionOpen = ref(false)
const clearingRecord = ref(false)

function onPromotionButton() {
  if (promotionState.value === 'fulfilled')
    void clearFulfilledPromotion()
  else
    promotionOpen.value = true
}

/** 她已正式升格：清掉不再生效的本地记录 */
async function clearFulfilledPromotion() {
  if (clearingRecord.value)
    return
  clearingRecord.value = true
  try {
    await clearPromotion(props.userId)
    ElMessage.success(`她已正式升格，${props.nickname} 的本机记录已清除`)
  }
  catch (error) {
    console.error('[RoomProfileCard]清除已升格记录失败:', error)
    ElMessage.error('清除失败，请稍后重试')
  }
  finally {
    clearingRecord.value = false
  }
}

const liveCover = computed(() => Tools.sourceUrl(props.live?.coverPath || ''))
const liveTime = computed(() => {
  const time = Number.parseInt(props.live?.ctime || '', 10)
  return Number.isFinite(time) && time > 0 ? dayjs(time).format('MM-DD HH:mm') : ''
})

/** 微博跳转：空 / 0 / '-' 等无效 uid 一律不展示 */
const weiboLink = computed(() => resolveMemberWeibo(member.value))

/** 队伍色来自房间页同一份数据；官方频道无队伍归属，沿用品牌紫 */
const profileColor = computed(() => {
  if (props.official)
    return 'var(--brand-primary)'
  return Tools.toHex(props.teamColor) || 'var(--brand-primary)'
})

/** 成员信息块（缺字段自动隐藏）；身份信息由房间头部负责，这里不再复述 */
const profileFacts = computed(() => {
  const info = member.value
  if (!info)
    return []
  const facts: { label: string, value: string }[] = []
  if (info.birthday)
    facts.push({ label: '生日', value: info.birthday })
  if (info.constellation)
    facts.push({ label: '星座', value: info.constellation })
  if (info.groupName)
    facts.push({ label: '团体', value: info.groupName })
  if (info.joinTime)
    facts.push({ label: '入团', value: info.joinTime })
  return facts
})

function enterLive() {
  const live = props.live
  if (!live)
    return
  const { openLive } = useFloatPlayersStore()
  openLive({
    liveId: live.liveId,
    nickname: props.nickname,
    title: live.title || `${props.nickname}的直播`,
    startTime: Number.parseInt(live.ctime, 10) || Date.now(),
    liveType: live.liveType,
    liveMode: live.liveMode,
    cover: live.coverPath,
  })
}
</script>

<template>
  <section class="profile-card">
    <header class="profile-head">
      <h4 class="profile-heading">
        <button
          v-if="member && !isOfficial"
          type="button"
          class="profile-heading-btn"
          title="查看完整成员资料"
          aria-label="查看完整成员资料"
          @click="emit('openDetail')"
        >
          成员资料
          <MediaIcon name="chevronRight" :size="12" />
        </button>
        <template v-else>
          {{ isOfficial ? '官方账号' : '成员资料' }}
        </template>
      </h4>

      <div
        v-if="!isOfficial && (promotionState !== 'none' || isTrainee || weiboLink || (!guest && pocketFollowed))"
        class="profile-actions"
        role="group"
        aria-label="成员快捷操作"
      >
        <button
          v-if="promotionState !== 'none' || isTrainee"
          type="button"
          class="profile-icon-btn profile-icon-btn--promote"
          :class="{ 'is-fulfilled': promotionState === 'fulfilled' }"
          :title="promotionButtonLabel"
          :aria-label="promotionButtonLabel"
          @click="onPromotionButton"
        >
          <MediaIcon :name="promoteIcon" :size="14" />
        </button>
        <a
          v-if="weiboLink"
          class="profile-icon-btn profile-icon-btn--weibo"
          :href="weiboLink.url"
          target="_blank"
          rel="noopener"
          :title="`访问微博：${weiboLink.label}`"
          :aria-label="`访问微博：${weiboLink.label}`"
        >
          <MediaIcon name="weiboFilled" :size="14" />
        </a>
        <button
          v-if="!guest && !official && pocketFollowed"
          type="button"
          class="profile-icon-btn profile-icon-btn--fanpai"
          :title="`向 ${nickname} 发翻牌提问`"
          :aria-label="`向 ${nickname} 发翻牌提问`"
          @click="emit('openFanpai')"
        >
          <el-icon :size="14">
            <Promotion />
          </el-icon>
        </button>
      </div>
    </header>

    <div v-if="profileFacts.length" class="profile-facts">
      <div v-for="fact in profileFacts" :key="fact.label" class="profile-fact">
        <span class="profile-fact-label">{{ fact.label }}</span>
        <span class="profile-fact-value ellipsis" :title="fact.value">{{ fact.value }}</span>
      </div>
    </div>

    <!-- 关注：一枚主开关（口袋账号）+ 一行随状态变化的本机说明。
         本机不是第二个开关——它只回答「房间为什么还在」，并在需要时给出「移出本机」 -->
    <div class="profile-follow">
      <template v-if="guest">
        <div class="follow-row">
          <span class="follow-label" title="游客模式仅展示本机关注">
            <el-icon :size="12" class="follow-label-ico is-on">
              <StarFilled />
            </el-icon>
            本地关注
          </span>
          <el-button
            size="small"
            round
            class="follow-btn is-remove"
            :loading="localFollowBusy"
            :disabled="followBusy"
            title="从本机收藏中移出该成员"
            aria-label="移出本机"
            @click="emit('toggleLocalFollow')"
          >
            移出关注
          </el-button>
        </div>
        <p class="follow-note">
          <span class="follow-state">本地已关注</span>
          <span class="follow-dot">·</span>
          游客模式不读取口袋账号关注
        </p>
      </template>
      <template v-else>
        <div class="follow-row">
          <span class="follow-label" :title="pocketTitle">
            <el-icon :size="12" class="follow-label-ico" :class="{ 'is-on': pocketFollowed }">
              <StarFilled v-if="pocketFollowed" />
              <Star v-else />
            </el-icon>
            口袋关注
          </span>
          <!-- 主开关直接复用全局按钮语义：关注走 primary 渐变，取关走 danger plain -->
          <el-button
            size="small"
            round
            class="follow-btn"
            :type="pocketFollowed ? 'danger' : 'primary'"
            :plain="pocketFollowed"
            :loading="pocketFollowBusy"
            :disabled="pocketDisabled"
            :title="pocketTitle"
            :aria-label="pocketTitle"
            @click="emit('togglePocketFollow')"
          >
            {{ pocketFollowed ? '取关' : '关注' }}
          </el-button>
        </div>

        <p class="follow-note">
          <template v-if="pocketUnavailable">
            关注状态未同步，稍后刷新再试
          </template>
          <template v-else>
            <span class="follow-state">{{ localFollowed ? (pocketFollowed ? '本地已关注' : '仅在本地关注') : '本地未关注' }}</span>
            <span class="follow-dot">·</span>
            <button
              type="button"
              class="follow-text-btn"
              :class="{ 'is-remove': localFollowed }"
              :disabled="followBusy"
              @click="emit('toggleLocalFollow')"
            >
              {{ localFollowed ? '移出关注' : '加入关注' }}
            </button>
          </template>
        </p>
      </template>
    </div>
  </section>

  <!-- 直播状态：独立模块，与资料卡平级（间距由右栏 gap 提供） -->
  <button v-if="live" type="button" class="profile-live" :title="`打开直播播放窗：${live.title || '直播中'}`" @click="enterLive">
    <span class="profile-live-cover">
      <img v-if="liveCover" class="media-fill" :src="liveCover" alt="" referrerpolicy="no-referrer">
      <span v-else class="profile-live-ph">LIVE</span>
    </span>
    <span class="profile-live-text">
      <span class="profile-live-badge">直播中</span>
      <span class="profile-live-title ellipsis">{{ live.title || '直播中' }}</span>
      <span v-if="liveTime" class="profile-live-time">{{ liveTime }} 开播</span>
    </span>
    <span class="profile-live-action">进入</span>
  </button>

  <!-- 预备生升格弹窗：队伍目录与写入都在子组件里，资料卡只保留入口与开关 -->
  <RoomPromotionDialog
    v-model="promotionOpen"
    :user-id="userId"
    :nickname="nickname"
    :avatar="cardAvatar"
    :team-name="teamName"
  />
</template>

<style scoped lang="scss">
.profile-card {
  --profile-team-color: v-bind(profileColor);

  /* 与相册卡同一套卡面规格，队伍色只留一条顶部色带和很浅的染色 */
  position: relative;
  flex: none;
  padding: 14px;
  overflow: hidden;
  border-radius: var(--radius-card);
  background: linear-gradient(
    180deg,
    color-mix(in srgb, var(--profile-team-color) 12%, var(--el-fill-color-blank)) 0%,
    var(--el-fill-color-blank) 64px
  );
  box-shadow: inset 0 0 0 1px var(--el-border-color-lighter);

  &::before {
    position: absolute;
    top: 0;
    right: 0;
    left: 0;
    height: 3px;
    content: '';
    background: var(--profile-team-color);
    opacity: 0.85;
  }
}

.profile-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  column-gap: 2px;
  row-gap: 4px;
  min-height: 24px;
}

.profile-heading {
  flex: none;
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  line-height: 20px;
  color: var(--el-text-color-primary);
  white-space: nowrap;
}

.profile-heading-btn {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin: -2px -4px;
  padding: 2px 4px;
  border: 0;
  border-radius: 6px;
  font: inherit;
  line-height: inherit;
  color: inherit;
  background: transparent;
  cursor: pointer;
  transition:
    color 0.15s ease,
    background-color 0.15s ease;

  .media-icon {
    color: color-mix(in srgb, var(--color-rooms) 62%, var(--ink-deep));
    transition: transform 0.15s ease;
  }

  &:hover {
    color: color-mix(in srgb, var(--color-rooms) 62%, var(--ink-deep));
    background: color-mix(in srgb, var(--color-rooms) 10%, transparent);

    .media-icon {
      transform: translateX(2px);
    }
  }
}

/* 快捷操作并回标题行并贴右：尺寸统一，按入口的语义色区分 */
.profile-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 2px;
  margin-left: auto;
}

.profile-icon-btn {
  --action-ink: var(--brand-primary);
  --action-solid: var(--brand-primary);

  display: grid;
  flex: none;
  place-items: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  font: inherit;
  color: var(--action-ink);
  text-decoration: none;
  background: color-mix(in srgb, var(--action-solid) 10%, transparent);
  cursor: pointer;
  transition:
    color 0.15s ease,
    background-color 0.15s ease,
    transform 0.12s ease;

  &:hover {
    color: #fff;
    background: var(--action-solid);
  }

  &:active {
    transform: scale(0.97);
  }

  /* 已正式升格：成功色，比正文的绿色压深一档，别在浅底上发虚 */
  &.is-fulfilled {
    --action-ink: color-mix(in srgb, var(--el-color-success) 68%, var(--ink-deep));
    --action-solid: color-mix(in srgb, var(--el-color-success) 68%, #000);
  }
}

.profile-icon-btn--weibo {
  --action-ink: color-mix(in srgb, #e64a38 82%, var(--ink-deep));
  --action-solid: #e64a38;
}

.profile-icon-btn--fanpai {
  --action-ink: color-mix(in srgb, var(--color-messages) 80%, var(--ink-deep));
  --action-solid: var(--color-messages);
}

.profile-heading-btn:focus-visible,
.profile-icon-btn:focus-visible,
.follow-btn:focus-visible,
.follow-text-btn:focus-visible,
.profile-live:focus-visible {
  outline: 2px solid var(--color-rooms) !important;
  outline-offset: 2px;
}

@media (prefers-reduced-motion: reduce) {
  .profile-heading-btn,
  .profile-icon-btn,
  .follow-text-btn {
    transition: none;
  }

  .profile-heading-btn .media-icon {
    transition: none;
  }

  .profile-heading-btn:hover .media-icon {
    transform: none;
  }

  .profile-icon-btn:active {
    transform: none;
  }
}

/* 字段用紧凑的两列键值表：标签与值同行，比上下堆叠省掉一行高度 */
.profile-facts {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px 12px;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--el-border-color-lighter);
}

.profile-fact {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;

  &:only-child {
    grid-column: 1 / -1;
  }
}

.profile-fact-label {
  flex: none;
  font-size: 12px;
  line-height: 18px;
  color: var(--el-text-color-secondary);
}

.profile-fact-value {
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  color: var(--el-text-color-regular);
}

/* 关注区用卡面主色的浅底，给主按钮一个落点；底色与描边跟成员走，金色只留给关注语义 */
.profile-follow {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--profile-team-color) 8%, var(--el-fill-color-blank));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--profile-team-color) 24%, transparent);
}

.follow-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.follow-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
  font-weight: 500;
  color: var(--el-text-color-secondary);
  cursor: default;
}

.follow-label-ico {
  flex: none;
  color: var(--el-text-color-secondary);

  &.is-on {
    color: color-mix(in srgb, var(--color-follow) 45%, var(--ink-deep));
  }
}

/* 状态说明：一句随状态变化的话 */
.follow-note {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--el-text-color-secondary);
}

.follow-dot {
  margin: 0 2px;
}

/* 次级操作：加入复用 success、移出复用 danger；hover 加深一档并加粗，不加底色，不抢主开关 */
.follow-text-btn {
  --link-ink: var(--el-color-success);
  --link-ink-hover: var(--el-color-success-dark-2);

  padding: 0;
  border: none;
  border-radius: 4px;
  font: inherit;
  color: var(--link-ink);
  text-decoration: underline;
  text-underline-offset: 2px;
  background: none;
  cursor: pointer;
  transition: color 0.15s ease;

  &:hover:not(:disabled) {
    color: var(--link-ink-hover);
    font-weight: 600;
  }

  &.is-remove {
    --link-ink: var(--el-color-danger);
    --link-ink-hover: var(--brand-secondary);
  }

  &:disabled {
    color: var(--el-text-color-placeholder);
    cursor: default;
  }
}

/* 直播状态卡：可点进入直播；cover 统一 16:9 弱化占位 */
.profile-live {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 8px;
  border: none;
  border-radius: 8px;
  font: inherit;
  text-align: left;
  background: var(--el-fill-color-light);
  cursor: pointer;

  &:hover {
    background: var(--el-fill-color);

    .profile-live-action {
      color: color-mix(in srgb, var(--color-lives) 55%, var(--ink-deep));
    }
  }
}

.profile-live-cover {
  flex: none;
  width: 72px;
  height: 40px;
  overflow: hidden;
  border-radius: 6px;
  background: var(--el-fill-color);
}

.profile-live-ph {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  font-size: 11px;
  font-weight: 700;
  color: #fff;
  background: linear-gradient(135deg, color-mix(in srgb, var(--color-lives) 70%, #fff), var(--color-lives));
}

.profile-live-text {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  min-width: 0;
}

.profile-live-badge {
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 600;
  line-height: 15px;
  color: #fff;
  background: var(--color-lives);
}

.profile-live-title {
  max-width: 100%;
  font-size: 12px;
  line-height: 1.4;
  color: var(--el-text-color-primary);
}

.profile-live-time {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--el-text-color-placeholder);
}

.profile-live-action {
  flex: none;
  font-size: 12px;
  color: color-mix(in srgb, var(--color-lives) 66%, var(--ink-deep));
  transition: color 0.18s ease;
}
</style>
