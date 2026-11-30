<script setup lang="ts">
import type { LiveListItemView } from '@renderer/services/api-types'
import { StarFilled, UserFilled, VideoCameraFilled } from '@element-plus/icons-vue'
import { useMemberTeamPromotionStore } from '@renderer/stores/member-team-promotion'
import { formatRelativeDate } from '@renderer/utils/relative-date'
import Tools from '@renderer/utils/tools'
import { formatViewNum } from '@renderer/utils/view-num'
import { computed, ref } from 'vue'

const props = defineProps<{
  item: LiveListItemView
  /** 刷新版本号：封面失败后换版本号才会重试，成功的一直用原地址 */
  imageVersion?: number | string
  /** 是否被关注成员的直播：为 true 时整卡金色描边高亮，右上角标「已关注」胶囊 */
  followed?: boolean
  /** 日期写法：relative 用于直播页空态「打发时间」区，默认保留完整时间戳 */
  dateMode?: 'absolute' | 'relative'
}>()

/** 点击成员名：交给列表页打开成员详情抽屉（卡片点击是播放，故模板上 .stop） */
const emit = defineEmits<{ selectMember: [userId: string] }>()

/** 相对写法解析失败时回退完整时间戳；悬停仍可看到精确时间（见模板 title） */
const dateText = computed(() =>
  props.dateMode === 'relative'
    ? (formatRelativeDate(props.item.ctime) ?? props.item.date)
    : props.item.date,
)

/** 封面地址：只有加载失败过才追加 version 重试 */
const coverFailed = ref(false)
const coverSrc = computed(() =>
  Tools.retryImageUrl(props.item.cover?.[0] ?? '', coverFailed.value ? Number(props.imageVersion) || 0 : 0),
)

/** 展示用队伍：预备生的本地升格只在直播 / 录播卡片生效 */
const { displayTeamOf } = useMemberTeamPromotionStore()
const team = computed(() =>
  displayTeamOf(props.item.userInfo.userId, props.item.member?.teamName, props.item.member?.teamColor),
)

// 直播类型角标：直播 / 录屏 / 电台
const liveBadge = computed(() => {
  if (props.item.liveType === 1) {
    return props.item.liveMode === 1
      ? { text: '录屏', type: 'Screen' }
      : { text: '直播', type: 'live' }
  }
  return { text: '电台', type: 'radio' }
})
</script>

<template>
  <div class="live-card lift-card clickable" :class="{ 'live-card--followed': followed }">
    <div class="cover-container">
      <el-image
        :key="coverSrc"
        class="cover"
        :src="coverSrc"
        fit="cover"
        lazy
        @error="coverFailed = true"
      >
        <template #placeholder>
          <div class="media-ph" />
        </template>
        <template #error>
          <div class="media-ph">
            <el-icon :size="28">
              <VideoCameraFilled />
            </el-icon>
          </div>
        </template>
      </el-image>
      <span class="live-badge" :class="`live-badge--${liveBadge.type}`">{{ liveBadge.text }}</span>
      <!-- 在线人数：列表接口 onlineUserNum 快照，零额外请求；回放条目无此字段自动不显示 -->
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
      <!-- 关注标识：封面右上角「已关注」胶囊角标；卡片同时有金色描边与淡金底染（未关注无此标记） -->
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
          <!-- 成员名可点开详情抽屉；点击不冒泡，否则连带触发卡片播放。
               抽屉内的操作键盘可达，故入口本身必须是 button 而非裸 span。 -->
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

  /* 关注卡高亮：整卡金色描边 + 轻发光 + 底部淡金底染（比角落单颗星更醒目） */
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
      width: 100%;
      height: 100%;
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

    &.live-badge--live {
      background: var(--color-lives);
    }

    &.live-badge--Screen {
      background: var(--color-shows);
    }

    &.live-badge--radio {
      background: var(--color-downloads);
    }
  }

  /* 时长角标：录播卡片封面右下角半透明黑底，避免遮挡左上角类型与右上角关注标 */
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

  /* 在线人数：封面左下角（时长在右下、已关注在右上，互不遮挡）；黑底白字同时长角标 */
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

  /* 关注标识：封面右上角「已关注」胶囊，配合整卡金色描边/底染，扫一眼即可认出关注成员 */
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

      /* 可点开成员详情抽屉：悬浮成品牌紫淡染片（与 tab 悬浮同款），
       * 与标题那套「只变字色」区分开 */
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
</style>
