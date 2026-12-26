<script setup lang="ts">
import type { LiveListItemView } from '@renderer/services/api-types'
import { StarFilled, UserFilled, VideoCameraFilled } from '@element-plus/icons-vue'
import CoverImage from '@renderer/components/ui/CoverImage.vue'
import { useMemberTeamPromotionStore } from '@renderer/stores/member-team-promotion'
import { formatRelativeDate } from '@renderer/utils/relative-date'
import Tools from '@renderer/utils/tools'
import { formatViewNum } from '@renderer/utils/view-num'
import { computed } from 'vue'

const props = defineProps<{
  item: LiveListItemView
  /** 刷新版本号：封面失败后换版本号才会重试，成功的一直用原地址 */
  imageVersion?: number | string
  /** 是否被关注成员的直播：整卡金色描边高亮 + 右上角「已关注」胶囊 */
  followed?: boolean
  /** 日期写法：relative 用于直播页空态「打发时间」区，默认保留完整时间戳 */
  dateMode?: 'absolute' | 'relative'
}>()

/** 点击成员名：交给列表页打开成员详情抽屉 */
const emit = defineEmits<{ selectMember: [userId: string] }>()

/** 相对写法解析失败时回退完整时间戳；悬停仍可看到精确时间（见模板 title） */
const dateText = computed(() =>
  props.dateMode === 'relative'
    ? (formatRelativeDate(props.item.ctime) ?? props.item.date)
    : props.item.date,
)

/** 展示用队伍：预备生的本地升格只在直播 / 录播卡片生效 */
const { displayTeamOf } = useMemberTeamPromotionStore()
const team = computed(() =>
  displayTeamOf(props.item.userInfo.userId, props.item.member?.teamName, props.item.member?.teamColor),
)

const liveBadge = computed(() => {
  if (props.item.liveType === 1) {
    return props.item.liveMode === 1
      ? { text: '录屏', type: 'Screen' }
      : { text: '直播', type: 'live' }
  }
  return { text: '电台', type: 'radio' }
})

/** 上游连麦 / PK 字段可能是布尔或 0/1 字符串，统一按真值口径判断 */
function isFlagEnabled(value: unknown): boolean {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    return normalized !== '' && normalized !== '0' && normalized !== 'false'
  }
  return Boolean(value)
}

const inMicrophoneConnection = computed(() => isFlagEnabled(props.item.inMicrophoneConnection))
const inMicrophonePkConnection = computed(() => isFlagEnabled(props.item.inMicrophonePkConnection))

/** 连麦 / PK 同属进行时状态且常同时为真（PK 多为连麦的一种），只露一枚更克制：PK 优先 */
const connectionTag = computed(() => {
  if (inMicrophonePkConnection.value)
    return { text: 'PK中', type: 'pk' }
  if (inMicrophoneConnection.value)
    return { text: '连麦中', type: 'mic' }
  return null
})
</script>

<template>
  <div class="live-card lift-card clickable" :class="{ 'live-card--followed': followed }">
    <div class="cover-container">
      <!-- 原生 img 懒加载 + CoverImage 失败占位：不用 el-image，避免每张卡片各挂一个
           IntersectionObserver（长回放列表滚到几百张时相交计算会成为主线程热点） -->
      <CoverImage
        class="cover"
        :src="item.cover?.[0] ?? ''"
        :alt="item.title || item.userInfo.nickname"
        :version="imageVersion"
        loading="lazy"
      >
        <div class="media-ph">
          <el-icon :size="28">
            <VideoCameraFilled />
          </el-icon>
        </div>
      </CoverImage>
      <span class="live-badge" :class="`live-badge--${liveBadge.type}`">{{ liveBadge.text }}</span>
      <!-- 连麦 / PK：进行时状态放封面状态区，不挤占名字行；单状态、PK 优先 -->
      <span
        v-if="connectionTag"
        class="team-badge media-flag"
        :class="`media-flag--${connectionTag.type}`"
      >
        <span class="media-flag-dot" aria-hidden="true" />
        <span>{{ connectionTag.text }}</span>
      </span>
      <!-- 在线人数：列表接口 onlineUserNum 快照，零额外请求；回放条目无此字段 -->
      <span
        v-if="item.onlineUserNum && item.onlineUserNum > 0"
        class="online-badge"
        :title="`${item.onlineUserNum} 人在线`"
      >
        <el-icon :size="12"><UserFilled /></el-icon>
        <span>{{ formatViewNum(item.onlineUserNum) }}</span>
      </span>
      <span v-if="item.duration" class="duration-badge" :title="`直播时长 ${item.duration}`">
        {{ item.duration }}
      </span>
      <!-- 关注标识：与整卡金色描边/底染配套，未关注时不渲染 -->
      <span v-if="followed" class="follow-badge" title="已关注成员 · 优先展示">
        <el-icon :size="12"><StarFilled /></el-icon>
        <span>已关注</span>
      </span>
    </div>

    <div class="card-body">
      <p class="live-title ellipsis" :title="item.title">
        {{ item.title }}
      </p>
      <div class="member-info">
        <div class="member-main">
          <!-- 成员名可点开详情抽屉；点击不冒泡（否则连带触发卡片播放）。
               抽屉内的操作要键盘可达，入口必须是 button 而非裸 span。 -->
          <button
            type="button"
            class="nickname ellipsis"
            :aria-label="`查看 ${item.userInfo.nickname} 的成员详情`"
            :title="`查看 ${item.userInfo.nickname} 的成员详情`"
            @click.stop="emit('selectMember', item.userInfo.userId)"
          >
            {{ item.userInfo.nickname }}
          </button>
          <el-icon
            v-if="followed"
            class="follow-star"
            :size="13"
            aria-hidden="true"
            title="已关注成员"
          >
            <StarFilled />
          </el-icon>
        </div>
        <span
          v-if="team.teamName"
          class="team-badge"
          :style="Tools.colorVarStyle('--tb-color', team.teamColor)"
        >
          {{ Tools.shortTeamName(team.teamName) }}
        </span>
      </div>
      <p class="live-date" :title="item.date">
        {{ dateText }}
      </p>
    </div>
  </div>
</template>

<style scoped lang="scss">
/* 卡片皮肤（实底白卡 + hover 上浮）见全局 .lift-card */
.live-card {
  position: relative;
  margin: 0;
  cursor: pointer;

  &:hover {
    .cover {
      transform: scale(1.05);
    }

    .live-title {
      color: var(--el-color-primary);
    }
  }

  /* 关注卡高亮：金色描边 + 轻发光 + 底部淡金底染 */
  &.live-card--followed {
    --fb-color: var(--color-follow);

    border-color: var(--fb-color);
    box-shadow:
      0 0 0 1px color-mix(in srgb, var(--fb-color) 60%, transparent),
      0 3px 14px -6px color-mix(in srgb, var(--fb-color) 55%, transparent);

    .card-body {
      background: linear-gradient(180deg, transparent, color-mix(in srgb, var(--fb-color) 6%, transparent));
    }

    &:hover {
      box-shadow:
        0 0 0 1px var(--fb-color),
        0 8px 18px -8px color-mix(in srgb, var(--fb-color) 60%, transparent);
    }
  }

  .cover-container {
    position: relative;
    width: 100%;
    aspect-ratio: 1;
    overflow: hidden;

    .cover {
      position: absolute;
      top: 0;
      left: 0;
      display: block;
      width: 100%;
      height: 100%;
      object-fit: cover;
      /* 加载中占位：与 el-image placeholder 的 .media-ph 同底色，加载完成前不闪白 */
      background: var(--el-fill-color-light);
      transition: transform 0.3s ease;
    }
  }

  .live-badge {
    position: absolute;
    top: 8px;
    left: 8px;
    z-index: 1;
    padding: 2px 8px;
    border-radius: var(--radius-xs);
    font-size: 12px;
    line-height: 18px;
    letter-spacing: 1px;
    color: #fff;
    white-space: nowrap;

    &.live-badge--live {
      background: var(--color-lives);
    }

    &.live-badge--Screen {
      /* 琥珀压深一档：原色上白字只有 2.15:1，是三枚徽章里最弱的；压到 82% 后约 3.1:1，与直播徽章齐平 */
      background: color-mix(in srgb, var(--color-shows) 82%, #000);
    }

    &.live-badge--radio {
      background: var(--color-downloads);
    }
  }

  /* 连麦 / PK 状态标：复用全局 .team-badge 药丸（渐变底 + 同色投影，11px），
   * 仅补右上角落点与语义色注入；呼吸点只动 opacity / transform */
  .media-flag {
    position: absolute;
    top: 8px;
    right: 8px;
    z-index: 1;
    gap: 4px;
    white-space: nowrap;

    .media-flag-dot {
      flex: none;
      width: 4px;
      height: 4px;
      border-radius: 50%;
      background: rgba(255, 255, 255, 0.92);
      box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.25);
      animation: media-flag-breathe 2s ease-in-out infinite;
    }

    /* 连麦：串门 / 嘉宾语义色；PK：玫红掺琥珀，与连麦拉开色相 */
    &.media-flag--mic {
      --tb-color: var(--color-member-guest);
    }

    &.media-flag--pk {
      --tb-color: color-mix(in srgb, var(--color-lives) 60%, var(--color-shows));
    }
  }

  /* 已关注时右上角先让给 follow-badge，状态标下移到其下方 */
  &.live-card--followed .media-flag {
    top: 34px;
  }

  /* 时长角标：封面右下角半透明黑底，不遮左上角类型与右上角关注标 */
  .duration-badge {
    position: absolute;
    right: 8px;
    bottom: 8px;
    z-index: 1;
    padding: 3px 8px;
    border-radius: var(--radius-xs);
    background: rgba(0, 0, 0, 70%);
    color: #fff;
    font-size: 13px;
    line-height: 1;
    backdrop-filter: blur(4px);
  }

  /* 在线人数：封面左下角（时长在右下、已关注在右上，互不遮挡） */
  .online-badge {
    position: absolute;
    left: 8px;
    bottom: 8px;
    z-index: 1;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 8px;
    border-radius: var(--radius-xs);
    background: rgba(0, 0, 0, 70%);
    color: #fff;
    font-size: 13px;
    line-height: 1;
    font-variant-numeric: tabular-nums;
    backdrop-filter: blur(4px);
  }

  .follow-badge {
    --fb-color: var(--color-follow);

    position: absolute;
    top: 8px;
    right: 8px;
    z-index: 1;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 8px;
    border-radius: var(--radius-pill);
    color: #fff;
    font-size: 12px;
    line-height: 1;
    background: var(--fb-color);
    box-shadow: 0 3px 10px -3px color-mix(in srgb, var(--fb-color) 85%, transparent);
  }

  .card-body {
    padding: var(--card-body-pad);
    min-width: 0;
  }

  .live-title {
    margin: 0;
    font-size: 14px;
    font-weight: 500;
    line-height: 1.5;
    color: var(--el-text-color-primary);
    transition: color 0.25s ease;
  }

  .member-info {
    margin-top: 8px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;

    .member-main {
      display: flex;
      align-items: center;
      /* 10px 扣除 .nickname 右侧负外边距 6px，恰好留出 4px 间距 */
      gap: 10px;
      min-width: 0;
    }

    .follow-star {
      flex: none;
      color: var(--color-follow);
    }

    .nickname {
      flex: 0 1 auto;
      min-width: 0;
      /* 负外边距抵消内边距：悬浮片撑开但文字不位移 */
      margin: -2px -6px;
      padding: 2px 6px;
      border: none;
      background: none;
      font: inherit;
      border-radius: var(--radius-xs);
      font-size: 12px;
      color: var(--el-text-color-regular);
      cursor: pointer;
      transition:
        color 0.2s ease,
        background-color 0.2s ease,
        box-shadow 0.2s ease;

      /* 可点开成员详情抽屉：悬浮成品牌紫淡染片（与 tab 悬浮同款），与标题那套「只变字色」区分开 */
      &:hover {
        color: var(--brand-primary-dark);
        background: rgba(var(--brand-rgb), 0.12);
        box-shadow: 0 0 0 1px rgba(var(--brand-rgb), 0.3);
      }
    }
  }

  .live-date {
    margin: 6px 0 0;
    font-size: 12px;
    color: var(--el-text-color-placeholder);
  }
}

/* 只动 transform / opacity 避免整页多卡重绘 */
@keyframes media-flag-breathe {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }

  50% {
    opacity: 0.55;
    transform: scale(0.72);
  }
}

@media (prefers-reduced-motion: reduce) {
  .live-card .media-flag-dot {
    animation: none;
  }
}
</style>
