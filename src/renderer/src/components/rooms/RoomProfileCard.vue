<script setup lang="ts">
import type { LiveListItem } from '@renderer/services/api-types'
import type { MemberDetail } from '@renderer/utils/member-merge'
import { isTraineeTeam } from '@common/member-team-promotion'
import { Promotion, Star, StarFilled } from '@element-plus/icons-vue'
import RoomPromotionDialog from '@renderer/components/rooms/RoomPromotionDialog.vue'
import TeamBadge from '@renderer/components/rooms/TeamBadge.vue'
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

/** 名录反查结果：查不到（成员库未同步）时卡片降级只用房间自带字段 */
const member = ref<MemberDetail | null>(null)

watch(
  () => props.userId,
  async (userId) => {
    member.value = null
    if (!Number.isFinite(Number(userId)))
      return
    try {
      member.value = await findMemberByUserId(userId)
    }
    catch {
      member.value = null
    }
  },
  { immediate: true },
)

const cardAvatar = computed(() => member.value?.avatar || props.avatar)

/** 展示队伍用房间页同一份服务端原值派生，不用名录口径另起一套 */
const { promotionOf, displayTeamOf, clearPromotion } = useMemberTeamPromotionStore()
const shownTeam = computed(() => displayTeamOf(props.userId, props.teamName, props.teamColor))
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

/** 生日行：有生日就带星座，无生日整行隐藏 */
const birthdayLine = computed(() => {
  if (!member.value?.birthday)
    return ''
  return member.value.constellation
    ? `${member.value.birthday}（${member.value.constellation}）`
    : member.value.birthday
})

const liveCover = computed(() => Tools.sourceUrl(props.live?.coverPath || ''))
const liveTime = computed(() => {
  const time = Number.parseInt(props.live?.ctime || '', 10)
  return Number.isFinite(time) && time > 0 ? dayjs(time).format('MM-DD HH:mm') : ''
})

/** 微博跳转：空 / 0 / '-' 等无效 uid 一律不展示 */
const weiboLink = computed(() => resolveMemberWeibo(member.value))

const hasProfileInfo = computed(() =>
  Boolean(birthdayLine.value || member.value?.groupName || member.value?.joinTime),
)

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
    <div class="profile-head">
      <button
        v-if="member"
        type="button"
        class="profile-identity"
        title="查看完整资料"
        @click="emit('openDetail')"
      >
        <span class="profile-avatar">
          <img
            v-if="cardAvatar"
            class="media-fill"
            :src="cardAvatar"
            :alt="nickname"
            referrerpolicy="no-referrer"
          >
          <span v-else class="profile-avatar-fallback">{{ nickname.slice(0, 1) }}</span>
        </span>
        <span class="profile-title">
          <span class="profile-name ellipsis">{{ nickname }}</span>
          <MediaIcon name="chevronRight" :size="12" class="profile-name-arrow" />
        </span>
      </button>
      <div v-else class="profile-identity is-static">
        <span class="profile-avatar">
          <img
            v-if="cardAvatar"
            class="media-fill"
            :src="cardAvatar"
            :alt="nickname"
            referrerpolicy="no-referrer"
          >
          <span v-else class="profile-avatar-fallback">{{ nickname.slice(0, 1) }}</span>
        </span>
        <div class="profile-title">
          <h4 class="profile-name ellipsis">
            {{ nickname }}
          </h4>
        </div>
      </div>
      <button
        v-if="promotionState !== 'none' || isTrainee"
        type="button"
        class="promote-btn"
        :class="{ 'is-revert': promotionState !== 'none', 'is-fulfilled': promotionState === 'fulfilled' }"
        :title="promotionButtonLabel"
        :aria-label="promotionButtonLabel"
        @click="onPromotionButton"
      >
        <MediaIcon :name="promoteIcon" :size="13" />
      </button>
      <a
        v-if="weiboLink"
        class="weibo-icon-btn"
        :href="weiboLink.url"
        target="_blank"
        rel="noopener"
        :title="`访问微博：${weiboLink.label}`"
        :aria-label="`访问微博：${weiboLink.label}`"
      >
        <MediaIcon name="weiboFilled" :size="13" />
      </a>
      <TeamBadge
        v-if="shownTeam.teamName || official"
        :team-name="shownTeam.teamName"
        :team-color="shownTeam.teamColor"
        :official="official"
      />
    </div>

    <dl v-if="hasProfileInfo" class="profile-info">
      <div v-if="birthdayLine" class="profile-info-row">
        <dt>生日</dt>
        <dd>{{ birthdayLine }}</dd>
      </div>
      <div v-if="member?.groupName" class="profile-info-row">
        <dt>团体</dt>
        <dd>{{ member.groupName }}</dd>
      </div>
      <div v-if="member?.joinTime" class="profile-info-row">
        <dt>入团</dt>
        <dd>{{ member.joinTime }}</dd>
      </div>
    </dl>

    <!-- 关注：一枚主开关（口袋账号）+ 一行随状态变化的本机说明。
         本机不是第二个开关——它只回答「房间为什么还在」，并在需要时给出「移出本机」 -->
    <div class="profile-follow">
      <template v-if="guest">
        <div class="follow-row">
          <span class="follow-label" title="游客模式仅展示本机关注">
            <el-icon :size="12" class="follow-label-ico is-on">
              <StarFilled />
            </el-icon>
            本机关注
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
            移出本机
          </el-button>
        </div>
        <p class="follow-note">
          <span class="follow-state">本机已收藏</span>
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
          <el-button
            size="small"
            round
            class="follow-btn"
            :class="pocketFollowed ? 'is-remove' : 'is-add'"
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
            <span class="follow-state">{{ localFollowed ? (pocketFollowed ? '本机已收藏' : '仅在本机关注') : '本机未收藏' }}</span>
            <span class="follow-dot">·</span>
            <button
              type="button"
              class="follow-text-btn"
              :disabled="followBusy"
              @click="emit('toggleLocalFollow')"
            >
              {{ localFollowed ? '移出本机' : '加入本机收藏' }}
            </button>
          </template>
        </p>
      </template>
    </div>

    <!-- 发翻牌入口：官方号无翻牌业务，且仅口袋账号已关注的成员展示 -->
    <button
      v-if="!guest && !official && pocketFollowed"
      type="button"
      class="profile-fanpai-btn"
      :title="`向 ${nickname} 发翻牌提问`"
      @click="emit('openFanpai')"
    >
      <el-icon :size="14">
        <Promotion />
      </el-icon>
      <span>发翻牌</span>
    </button>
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

  <!-- 预备生升格弹窗：队伍目录与写入都在子组件里，资料卡只给身份与开关 -->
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
  padding: 14px;
  border-radius: var(--radius-card);
  background: var(--el-fill-color-blank);
  box-shadow: inset 0 0 0 1px var(--el-border-color-lighter);
}

.profile-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.profile-identity {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 10px;
  min-width: 0;
  padding: 0;
  border: 0;
  font: inherit;
  text-align: left;
  color: inherit;
  background: none;

  &:not(.is-static) {
    cursor: pointer;

    &:hover {
      .profile-name {
        color: var(--brand-primary);
      }

      .profile-name-arrow {
        color: var(--brand-primary);
        transform: translateX(2px);
      }
    }
  }
}

.profile-title {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 2px;
  min-width: 0;
}

.profile-name-arrow {
  flex: none;
  color: var(--el-text-color-placeholder);
  transition:
    color 0.16s ease,
    transform 0.16s ease;
}

.profile-avatar {
  flex: none;
  width: 52px;
  height: 52px;
  overflow: hidden;
  border-radius: 50%;
  background: var(--el-fill-color);
}

.profile-avatar-fallback {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  font-size: 20px;
  color: var(--el-text-color-secondary);
}

.profile-name {
  margin: 0;
  font-size: 15px;
  line-height: 1.4;
}

/* 队伍徽标本体在 components/rooms/TeamBadge.vue（三处共用）；
   这里只让它在头部右侧的按钮堆里不被挤压，过长队名截断 */
.profile-head :deep(.team-badge) {
  max-width: 96px;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 微博跳转：与升格入口同规格的 22px 淡底圆钮，鼠标悬停转实色 */
.weibo-icon-btn {
  --wb-color: #e64a38;

  flex: none;
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  color: var(--wb-color);
  background: color-mix(in srgb, var(--wb-color) 10%, transparent);
  text-decoration: none;
  transition:
    color 0.16s ease,
    background-color 0.16s ease,
    transform 0.16s ease;

  &:hover {
    color: #fff;
    background: var(--wb-color);
  }

  &:active {
    transform: scale(0.94);
  }
}

/* 升格入口：与微博按钮同尺 22px 淡底圆钮；已设态收为中性细描边，正式升格态用语义绿 */
.promote-btn {
  flex: none;
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  color: var(--brand-primary);
  background: rgba(var(--brand-rgb), 0.1);
  cursor: pointer;
  transition:
    color 0.16s ease,
    background-color 0.16s ease,
    transform 0.16s ease;

  &:hover {
    color: #fff;
    background: var(--brand-primary);
  }

  &:active {
    transform: scale(0.94);
  }

  /* 已设好队伍（调整或取消升格）：与未升格态同为轻柔实底圆钮，只弱化到中性灰不抢队标 */
  &.is-revert {
    color: var(--el-text-color-secondary);
    background: var(--el-fill-color-light);
    box-shadow: inset 0 0 0 1px var(--el-border-color-lighter);

    &:hover {
      color: var(--el-text-color-primary);
      background: var(--el-fill-color);
    }
  }

  /* 她已正式升格：语义绿淡底 + 勾，点击直接清本地记录 */
  &.is-fulfilled {
    color: var(--el-color-success);
    background: color-mix(in srgb, var(--el-color-success) 10%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--el-color-success) 28%, transparent);

    &:hover {
      color: var(--el-color-success);
      background: color-mix(in srgb, var(--el-color-success) 16%, transparent);
    }
  }
}

@media (prefers-reduced-motion: reduce) {
  .profile-name-arrow,
  .weibo-icon-btn,
  .promote-btn {
    transition: none;

    &:active {
      transform: none;
    }
  }

  .profile-identity:not(.is-static):hover .profile-name-arrow {
    transform: none;
  }
}

.profile-info {
  margin: 12px 0 0;
}

.profile-info-row {
  display: flex;
  gap: 8px;
  font-size: 12px;
  line-height: 1.8;

  dt {
    flex: none;
    color: var(--el-text-color-placeholder);
  }

  dd {
    min-width: 0;
    margin: 0;
    color: var(--el-text-color-regular);
  }
}

.profile-follow {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 12px;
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
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--el-text-color-secondary);
  cursor: default;
}

.follow-label-ico {
  flex: none;
  color: var(--el-text-color-placeholder);

  &.is-on {
    color: var(--brand-primary);
  }
}

/* 主开关按动作着色：未关注 = 品牌渐变（告诉我可以关注）；
 * 已关注 = 中性胶囊，hover 转危险色（下一步是取关） */
.follow-btn {
  height: 24px;
  padding: 0 12px;
  border: none;
  font-size: 12px;
  font-weight: 600;

  &.is-add {
    color: #fff;
    background: linear-gradient(135deg, var(--brand-primary-light), var(--brand-primary));
    box-shadow: 0 4px 10px -4px color-mix(in srgb, var(--brand-primary) 55%, transparent);

    &:hover {
      filter: brightness(1.06);
    }
  }

  &.is-remove {
    color: var(--el-text-color-secondary);
    background: color-mix(in srgb, var(--el-text-color-secondary) 10%, transparent);

    &:hover {
      color: var(--el-color-danger);
      background: color-mix(in srgb, var(--el-color-danger) 10%, transparent);
    }
  }
}

/* 状态说明：一句随状态变化的话 */
.follow-note {
  margin: 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--el-text-color-placeholder);
}

.follow-state {
  font-weight: 600;
  color: var(--el-text-color-secondary);
}

.follow-dot {
  margin: 0 2px;
}

/* 次级操作（仅在本机关注 / 移出本机）：文字按钮，不与主开关抢视觉 */
.follow-text-btn {
  padding: 0;
  border: none;
  font: inherit;
  color: var(--el-text-color-secondary);
  text-decoration: underline;
  text-underline-offset: 2px;
  background: none;
  cursor: pointer;

  &:hover {
    color: var(--el-color-danger);
  }

  &:disabled {
    color: var(--el-text-color-placeholder);
    cursor: default;
  }
}

/* 发翻牌入口：落在关注区下方，淡樱桃粉底色与消息页主题色呼应，不抢上方主关注按钮权重 */
.profile-fanpai-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  margin-top: 12px;
  padding: 7px 12px;
  border: none;
  border-radius: var(--radius-sm);
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 18px;
  color: var(--color-messages);
  background: color-mix(in srgb, var(--color-messages) 10%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-messages) 24%, transparent);
  cursor: pointer;
  transition:
    color 0.16s ease,
    background-color 0.16s ease,
    box-shadow 0.16s ease;

  &:hover {
    color: #fff;
    background: linear-gradient(135deg, color-mix(in srgb, var(--color-messages) 74%, #fff), var(--color-messages));
    box-shadow: 0 4px 12px -4px color-mix(in srgb, var(--color-messages) 55%, transparent);
  }
}

/* 直播状态卡：可点进入直播；cover 统一 16:9 弱化占位 */
.profile-live {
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
      color: var(--color-lives);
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
  color: var(--el-text-color-secondary);
  transition: color 0.18s ease;
}
</style>
