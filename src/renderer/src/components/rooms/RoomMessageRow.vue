<script setup lang="ts">
import type { PocketRoomMessageView, PocketRoomQuoteTone } from '@renderer/utils/pocket-room-message'
import type { MessageImageMeta } from '@renderer/utils/room-message-layout'
import type { ComponentPublicInstance } from 'vue'
import { messageFontPx } from '@common/app-config'
import { ChatDotRound, Delete, DocumentCopy } from '@element-plus/icons-vue'
import RoomLiveCard from '@renderer/components/rooms/RoomLiveCard.vue'
import RoomShareCard from '@renderer/components/rooms/RoomShareCard.vue'
import RoomVoiceBar from '@renderer/components/rooms/RoomVoiceBar.vue'
import PreviewImage from '@renderer/components/ui/PreviewImage.vue'
import { messageFontSize } from '@renderer/stores/message-font'
import { ensureRoomBubbleSkin, getRoomBubbleSkin } from '@renderer/stores/room-bubble-skins'
import { roomMessageDisplay } from '@renderer/stores/room-message-display'
import { pocketAvatarUrl } from '@renderer/utils/pocket-avatar'
import { canDeleteRoomMessage, canReplyRoomMessage, isPlaceholderText, liveShareTitle, POCKET_ROOM_COPY_LABELS, pocketRoomCopyTargets, webShareTitle } from '@renderer/utils/pocket-room-message'
import { buildRoomBubbleDecorations, buildRoomBubbleSkinStyle } from '@renderer/utils/room-bubble-skin'
import { formatClockTime, formatShortTime } from '@renderer/utils/room-message-layout'
import { sourceUrl } from '@renderer/utils/tools'
import { computed, ref, watch } from 'vue'

/**
 * 房间消息流的单条气泡行（时间分隔 + 未读分割线 + 头像 / 昵称 / 气泡 / 媒体 / 翻牌 / 直播卡）。
 *
 * 拆成独立组件是为了让 keyed 列表在窗口从头部裁剪 / 上翻 prepend、下标整体平移时，
 * 未变化行的 vnode 能通过 props 浅比较直接跳过（v-memo 的缓存按数组下标存，平移会全部失效，
 * 800 行满窗时每条新消息都会重绘整列表）。因此组件内只做本行的纯展示派生，
 * 所有列表级状态由页面通过 props 传入。
 */
const props = defineProps<{
  message: PocketRoomMessageView
  /** 时间分隔文案；空串 = 不显示 */
  divider: string
  /** 未读分割线文案；空串 = 本行不显示 */
  unreadText: string
  compact: boolean
  /** 页面持有的到达高亮集合（同一响应式 Set 传给每行，行内只订阅自己 id 的 key） */
  arrivingIds: ReadonlySet<string>
  isOwner: boolean
  quoteTone: PocketRoomQuoteTone
  longText: boolean
  clamped: boolean
  /** 当前登录账号 userId：判断能否删除自己发的消息 */
  ownUserId: string
  /** 只读预览：禁用回复 / 删除入口（复制仍可用） */
  readOnly?: boolean
  previewList: string[]
  previewIndex: number
  previewMetas: MessageImageMeta[]
  ownerName: string
  /** 分享卡目标直播是否在播；null = 未知 */
  liveOnAir: boolean | null
  giftFailed: boolean
  /** 未读分割线 DOM 锚点登记（列表级 ref 回调，引用稳定） */
  setAnchor: (el: Element | ComponentPublicInstance | null) => void
}>()

const emit = defineEmits<{
  menu: [event: MouseEvent, message: PocketRoomMessageView]
  reply: [message: PocketRoomMessageView]
  copy: [message: PocketRoomMessageView]
  delete: [message: PocketRoomMessageView]
  toggleLong: [id: string]
  mediaLoad: []
  giftError: [src: string]
  openLive: [message: PocketRoomMessageView]
  openShare: [message: PocketRoomMessageView]
}>()

/** 头像框加载失败后本行隐藏叠层，避免破图；avatarFrame 变化时重置 */
const frameFailed = ref(false)
watch(() => props.message.avatarFrame, () => {
  frameFailed.value = false
})
const avatarFrameUrl = computed(() => {
  if (!roomMessageDisplay.value.roomMessageShowAvatarFrames || frameFailed.value || !props.message.avatarFrame)
    return ''
  return sourceUrl(props.message.avatarFrame)
})

/** 房间气泡皮肤：按消息 bubbleId 懒加载；仅纯文字气泡消费皮肤，回复（引用）/媒体/直播/分享/礼物保持原样式 */
const skinEligible = computed(() => {
  const message = props.message
  return roomMessageDisplay.value.roomMessageShowBubbleSkins
    && !message.imageUrl && !message.audioUrl && !message.videoUrl
    && message.kind !== 'live' && message.kind !== 'share' && message.kind !== 'gift'
    && message.kind !== 'flip' && message.kind !== 'reply'
})
/** 当前房间消息流为全列左对齐单栏布局，统一使用 left 侧皮肤，避免自己发的消息出现尖角朝右与留白反向 */
const SKIN_SIDE = 'left' as const
watch(
  [() => props.message.bubbleId, skinEligible],
  ([bubbleId, eligible]) => {
    if (bubbleId && eligible)
      ensureRoomBubbleSkin(bubbleId)
  },
  { immediate: true },
)
const bubbleSkinStyle = computed<Record<string, string> | undefined>(() => {
  if (!skinEligible.value || !props.message.bubbleId)
    return undefined
  const skin = getRoomBubbleSkin(props.message.bubbleId)
  if (!skin)
    return undefined
  const fontScale = messageFontPx(messageFontSize.value) / messageFontPx('normal')
  return buildRoomBubbleSkinStyle(skin, SKIN_SIDE, { fontScale })
})
const bubbleDecorations = computed(() => {
  if (!bubbleSkinStyle.value || !props.message.bubbleId)
    return []
  return buildRoomBubbleDecorations(getRoomBubbleSkin(props.message.bubbleId), SKIN_SIDE)
})

/** 消息时刻（HH:mm:ss）：走原生 Date，无 dayjs 解析开销 */
function messageTime(msgTime: number) {
  return msgTime ? formatClockTime(msgTime) : ''
}

/** 聚合消息左侧 hover 展示的精简时刻（HH:mm） */
function compactTime(msgTime: number) {
  return msgTime ? messageTime(msgTime).slice(0, 5) : ''
}

/** 可回复 / 可删除 / 复制文案：与页面及编排层共用 utils/pocket-room-message 的同一份规则与常量 */
const canReply = computed(() => !props.readOnly && canReplyRoomMessage(props.message))
const canDelete = computed(() => !props.readOnly && canDeleteRoomMessage(props.message, props.ownUserId))
const copyLabel = computed(() => {
  const first = pocketRoomCopyTargets(props.message)[0]
  return first ? POCKET_ROOM_COPY_LABELS[first.key] : ''
})

const hasQuickActions = computed(() => canReply.value || !!copyLabel.value || canDelete.value)

/** 新消息到达高亮：只让这一行订阅 arrivingIds 里自己的 id，页面无需因高亮集合变化整体重渲染 */
const arriving = computed(() => props.arrivingIds.has(props.message.id))

/**
 * 视频尺寸占位：服务端 bodys 带真实 w/h（实测竖屏 w=1080/h=1920）。横屏沿用 280px 宽上限、按真实比例出高；
 * 竖屏高度封顶 360px（小窗再按视口收缩）、宽度按比例收——两维都显式算出，不赌 aspect-ratio 对 block 尺寸的解析。
 * 无尺寸（视频翻牌等）返回 undefined，回退 .msg-video 默认 16:9 占位。
 */
function videoBoxStyle(message: PocketRoomMessageView) {
  if (!message.videoWidth || !message.videoHeight)
    return undefined
  if (message.videoWidth >= message.videoHeight)
    return { aspectRatio: `${message.videoWidth} / ${message.videoHeight}`, width: 'min(280px, 100%)' }
  const height = 'min(360px, 50vh)'
  return { height, width: `calc(${height} * ${(message.videoWidth / message.videoHeight).toFixed(4)})` }
}

/**
 * 直播分享卡角标（类型语义对齐 LiveItem）：回放 > 录屏 > 电台 > 直播。在播与否优先于 liveType——分享消息本身不带可靠回放标记，
 * 以当前直播列表判定：liveId 不在播即回放；列表未拉到（null）时按 liveType 兜底展示。
 */
const liveBadge = computed(() => {
  const message = props.message
  if (message.liveIsPlayback || props.liveOnAir === false)
    return { text: '回放', type: 'playback' as const }
  if (message.liveType === 1)
    return message.liveMode === 1 ? { text: '录屏', type: 'screen' as const } : { text: '视频', type: 'live' as const }
  if (message.liveType === 2)
    return { text: '电台', type: 'radio' as const }
  return { text: '视频', type: 'live' as const }
})

/** 分享卡 hover：点击打开的是独立播放窗，直播与回放走不同窗口 */
const liveHint = computed(() => {
  const message = props.message
  if (!message.liveId)
    return '这条分享没有可播放的直播或回放'
  const playback = message.liveIsPlayback || props.liveOnAir !== true
  return playback ? '在独立播放窗观看回放' : '在独立播放窗进入直播'
})
</script>

<template>
  <div class="msg-item">
    <!-- 时间分隔：跨天显示日期，同一天内断档超过 5 分钟显示时刻（见 dividerMap） -->
    <div v-if="divider" class="msg-date-pill">
      {{ divider }}
    </div>
    <!-- 未读分割线：水位之后的第一条；日期分隔在前，重合时叠成两层。水位沉出窗口（补页触顶）时钉在窗口顶、文案降级 -->
    <div
      v-if="unreadText"
      :ref="setAnchor"
      class="msg-unread-pill"
    >
      {{ unreadText }}
    </div>
    <div
      class="msg-row"
      :class="[`msg-row--${message.kind}`, { 'is-compact': compact, 'msg-row--member': message.isMember, 'msg-row--member-visitor': message.isMember && !isOwner, 'msg-row--member-reply': message.isMember && message.quote && message.kind !== 'flip', 'is-arriving': arriving }]"
      @contextmenu.prevent="emit('menu', $event, message)"
    >
      <template v-if="message.kind === 'system'">
        <div class="msg-system-pill">
          {{ message.text }}
        </div>
      </template>
      <template v-else>
        <!-- 悬浮快捷操作条：hover 或键盘聚焦时浮在右上角（回复 / 复制 / 删除） -->
        <div v-if="hasQuickActions" class="msg-actions" role="toolbar" aria-label="消息操作">
          <button
            v-if="canReply"
            type="button"
            class="msg-action-btn"
            title="回复"
            :aria-label="`回复 ${message.nick || '用户'}`"
            @click="emit('reply', message)"
          >
            <el-icon :size="13">
              <ChatDotRound />
            </el-icon>
          </button>
          <button
            v-if="copyLabel"
            type="button"
            class="msg-action-btn"
            :title="copyLabel"
            :aria-label="`${copyLabel}：${message.nick || '用户'}的消息`"
            @click="emit('copy', message)"
          >
            <el-icon :size="13">
              <DocumentCopy />
            </el-icon>
          </button>
          <button
            v-if="canDelete"
            type="button"
            class="msg-action-btn msg-action-btn--danger"
            title="删除"
            aria-label="删除消息"
            @click="emit('delete', message)"
          >
            <el-icon :size="13">
              <Delete />
            </el-icon>
          </button>
        </div>

        <!-- 同人连续消息：隐藏重复头像，左侧占位处 hover 显示精简时刻 -->
        <span v-if="compact" class="msg-avatar-spacer">
          <span class="msg-compact-time" :title="messageTime(message.msgTime)">{{ compactTime(message.msgTime) }}</span>
        </span>
        <div v-else class="msg-avatar-wrap">
          <el-image
            v-if="message.avatar"
            class="msg-avatar"
            :src="pocketAvatarUrl(message.avatar)"
            :alt="message.nick"
            :preview-src-list="[pocketAvatarUrl(message.avatar)]"
            preview-teleported
            hide-on-click-modal
            fit="cover"
            referrerpolicy="no-referrer"
          />
          <span v-else class="msg-avatar msg-avatar--fallback">{{ message.nick.slice(0, 1) }}</span>
          <img
            v-if="avatarFrameUrl"
            class="msg-avatar-frame"
            :src="avatarFrameUrl"
            alt=""
            draggable="false"
            referrerpolicy="no-referrer"
            @error="frameFailed = true"
          >
        </div>
        <div class="msg-main">
          <div v-if="!compact" class="msg-meta">
            <!-- 昵称位于气泡底板之外：不吃皮肤包里的 leftNickNameColor（常见为白色，会与浅色页面背景融在一起），
                 统一走应用语义色（成员/房主身份色、礼物金等），保证对比度 -->
            <span class="msg-nick ellipsis">{{ message.nick || '用户' }}</span>
            <span v-if="message.isMember" class="msg-member-tag">{{ isOwner ? '房主' : '成员' }}</span>
            <!-- 等级徽章：房主标签与等级互斥展示，语义对齐弹幕气泡的 Lv 徽章 -->
            <span v-else-if="message.level > 0" class="msg-level">Lv{{ message.level }}</span>
            <span class="msg-time">{{ messageTime(message.msgTime) }}</span>
          </div>

          <!-- 引用块：被回复消息的摘要（昵称 + 内容），只读展示；翻牌不走这里（见 .msg-flip）
             配色按被回复消息的类型/身份区分（与 .msg-row--member-* 同一套身份判定，
             由 quoteToneByMessageId 给出；查不到原消息时保守按粉丝色 fan 渲染） -->
          <div
            v-if="message.quote && message.kind !== 'flip'"
            class="msg-quote"
            :class="`msg-quote--${quoteTone}`"
          >
            <span class="msg-quote-nick">{{ message.quote.nick }}</span>
            <span class="msg-quote-text">{{ message.quote.text || '引用了一条消息' }}</span>
          </div>

          <!-- 翻牌卡：上「回答」下「提问」，中间一条分隔线。翻牌不是回复某条消息，而是成员对粉丝提问的公开回答，
             故不复用引用块：回答是主内容（文字 / 语音条 / 视频），提问是被翻原文，完整展开不截断 -->
          <div
            v-if="message.kind === 'flip' && message.quote"
            class="msg-flip"
          >
            <div class="msg-flip-answer">
              <RoomVoiceBar v-if="message.audioUrl" :src="message.audioUrl" />
              <video
                v-else-if="message.videoUrl"
                class="msg-video"
                :style="videoBoxStyle(message)"
                :src="message.videoUrl"
                :poster="message.videoPoster || undefined"
                controls
                playsinline
                preload="metadata"
                @loadedmetadata="emit('mediaLoad')"
              />
              <p v-else class="msg-flip-answer-text">
                {{ message.text }}
              </p>
            </div>
            <div class="msg-flip-ask">
              <span class="msg-flip-ask-tag">{{ message.quote.nick }}</span>
              <p class="msg-flip-ask-text">
                {{ message.quote.text }}
              </p>
            </div>
          </div>

          <div
            v-else
            class="msg-bubble"
            :class="{
              'msg-bubble--media': message.imageUrl || message.audioUrl || message.videoUrl,
              'msg-bubble--live': message.kind === 'live',
              'msg-bubble--share': message.kind === 'share',
              'msg-bubble--gift': message.kind === 'gift',
              'msg-bubble--skinned': !!bubbleSkinStyle,
            }"
            :style="bubbleSkinStyle"
          >
            <!-- 气泡皮肤角标 / GIF 四角：绝对定位叠加在底板上，不参与点击与文本流 -->
            <img
              v-for="deco in bubbleDecorations"
              :key="deco.key"
              class="msg-bubble-deco"
              :src="deco.image"
              :style="deco.style"
              alt=""
              aria-hidden="true"
              draggable="false"
            >
            <!-- 图片：PreviewImage（el-image 全屏预览 + 下载工具条，按原始尺寸占位；预览范围 = 当前已加载消息的图片列表） -->

            <PreviewImage
              v-if="message.imageUrl"
              class="msg-image"
              :src="message.imageUrl"
              :image-width="message.imageWidth"
              :image-height="message.imageHeight"
              :preview-list="previewList"
              :initial-index="previewIndex"
              :name-metas="previewMetas"
              :owner-name="ownerName"
              lazy
              @load="emit('mediaLoad')"
              @error="emit('mediaLoad')"
            />
            <template v-else-if="message.audioUrl">
              <RoomVoiceBar :src="message.audioUrl" />
              <!-- 语音条本身就是内容，类型占位文案不再补一行；回复消息的真实正文（非占位）仍要展示 -->
              <p v-if="!isPlaceholderText(message.text)" class="msg-media-text">
                {{ message.text }}
              </p>
            </template>

            <video
              v-else-if="message.videoUrl"
              class="msg-video"
              :style="videoBoxStyle(message)"
              :src="message.videoUrl"
              :poster="message.videoPoster || undefined"
              controls
              playsinline
              preload="metadata"
              @loadedmetadata="emit('mediaLoad')"
            />

            <!-- 直播/回放分享卡：竖排小卡（与 LiveItem 同构）——16:9 封面 + 类型角标叠封面 + 标题 + 开播时间与动作提示。
         可点开独立播放窗（liveId 缺失时只读）；回放卡由 liveIsPlayback 区分（角标 + 动作文案），点击走回放播放窗 -->
            <RoomLiveCard
              v-else-if="message.kind === 'live'"
              :cover="message.liveCover"
              :clickable="!!message.liveId"
              :badge="liveBadge"
              :hint="liveHint"
              :title="liveShareTitle(message.text)"
              :start-time-text="message.liveStartTime ? formatShortTime(message.liveStartTime) : ''"
              @open="emit('openLive', message)"
            />
            <!-- 网页分享卡：标题 + 摘要 + 方形封面，整卡外链；无标题降级只读 -->
            <RoomShareCard
              v-else-if="message.kind === 'share'"
              :cover="message.shareCover"
              :title="webShareTitle(message.text)"
              :desc="message.shareDesc"
              :url="message.shareUrl"
              @open="emit('openShare', message)"
            />
            <template v-else>
              <!-- 礼物图片：协议在 giftInfo.picPath 等字段里，随文案并排展示；取不到图或加载失败只留文案 -->
              <img
                v-if="message.kind === 'gift' && message.giftImage && !giftFailed"
                class="msg-gift-image"
                :src="message.giftImage"
                alt=""
                loading="lazy"
                referrerpolicy="no-referrer"
                @error="emit('giftError', message.giftImage)"
              >
              <!-- 正文：超长的先收起（由 measureLongText 量出高度登记），末行渐隐提示还有内容 -->
              <div
                class="msg-text"
                :class="{ 'is-clamped': clamped }"
                :data-msg-id="message.id"
              >
                {{ message.text }}
              </div>
              <button
                v-if="longText"
                type="button"
                class="msg-text-toggle"
                @click="emit('toggleLong', message.id)"
              >
                {{ clamped ? '展开全文' : '收起' }}
              </button>
            </template>
          </div>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;
@use './room-tokens' as *;

/* ===== 聊天气泡卡片 ===== */
/* 每条消息自成布局 / 样式隔离容器：整列 800 行时新增 / 移除一行只失效自身，
 * 不拖累整棵 1.4 万节点子树的 PrePaint 与布局（实测单条消息主线程渲染开销减半以上）。
 * 只 contain layout + style，不用 paint —— 到达高亮的左侧细条画在行外 7px，paint containment 会裁掉它 */
.msg-item {
  contain: layout style;
}

.msg-row {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: fluid(8px, 10px);
  padding: fluid(4px, 5px) 2px;
  border-radius: var(--radius-sm);
}

.msg-avatar-wrap {
  position: relative;
  flex: none;
  width: fluid(30px, 34px);
  height: fluid(30px, 34px);
  margin-top: 2px;
}

.msg-avatar {
  flex: none;
  width: fluid(30px, 34px);
  height: fluid(30px, 34px);
  margin-top: 2px;
  border-radius: 50%;
  object-fit: cover;
  background: var(--el-fill-color-light);
}

.msg-avatar-wrap .msg-avatar {
  width: 100%;
  height: 100%;
  margin-top: 0;
}

.msg-avatar-frame {
  position: absolute;
  inset: -16%;
  width: 132%;
  height: 132%;
  object-fit: contain;
  pointer-events: none;
  user-select: none;
  z-index: 1;
}

.msg-avatar.el-image {
  cursor: zoom-in;
}

.msg-avatar--fallback {
  @extend %brand-avatar;

  font-size: 14px;
}

.msg-main {
  flex: 1;
  min-width: 0;
}

.msg-meta {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  margin-bottom: 3px;
}

.msg-nick {
  flex: none;
  max-width: 50%;
  font-size: var(--msg-font-sm);
  font-weight: 600;
  color: var(--room-nick, var(--brand-primary));
}

/* 作者名色调按消息类型区分（与浮窗气泡层同语义）：礼物 → 金；系统（禁言/关闭通知）→ 弱化 */
.msg-row--gift .msg-nick {
  color: var(--msg-gift-ink);
}

.msg-row--system .msg-nick {
  color: var(--el-text-color-secondary);
  font-weight: 500;
}

/* 房主徽标：实心房间色，与普通用户拉开层级（房间留言的主人就是 xox 本人） */
.msg-member-tag {
  @extend %mini-pill;

  line-height: 15px;
  color: #fff;
  /* 随行取色：房主房间青、串门成员树莓（见 .msg-row--member-visitor） */
  background: var(--msg-accent, var(--color-rooms));
}

.msg-time {
  flex: none;
  margin-left: auto;
  font-size: var(--msg-font-2xs);
  font-variant-numeric: tabular-nums;
  color: var(--room-time-ink, var(--el-text-color-placeholder));
}

/* 悬浮快捷操作条：hover 或键盘聚焦时浮在消息行右上角（回复 / 复制 / 删除） */
.msg-actions {
  position: absolute;
  top: 6px;
  right: 6px;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--radius-sm);
  background: var(--el-bg-color);
  box-shadow: 0 1px 3px rgb(0 0 0 / 10%);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.14s ease;

  .msg-row.is-compact & {
    top: 5px;
  }
}

.msg-action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: 6px;
  color: var(--el-text-color-secondary);
  background: transparent;
  cursor: pointer;
  transition:
    color 0.14s ease,
    background-color 0.14s ease;

  &:hover {
    color: color-mix(in srgb, var(--color-rooms) 65%, var(--ink-deep));
    background: color-mix(in srgb, var(--color-rooms) 16%, var(--el-fill-color-light));
  }

  &--danger:hover {
    color: var(--el-color-danger);
    background: color-mix(in srgb, var(--el-color-danger) 10%, transparent);
  }
}

.msg-row:hover .msg-actions,
.msg-row:focus-within .msg-actions {
  opacity: 1;
  pointer-events: auto;
}

/* 快捷条落在右上角时刻位：有快捷条的行在 hover/focus 时把时刻让开，避免文字穿帮 */
.msg-row:has(.msg-actions):hover .msg-time,
.msg-row:has(.msg-actions):focus-within .msg-time {
  visibility: hidden;
}

/* 聚合消息的左侧头像占位：保持气泡左对齐，hover 时淡入精简时刻 */
.msg-avatar-spacer {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: fluid(30px, 34px);
  padding-top: 7px;
}

.msg-compact-time {
  font-size: var(--msg-font-2xs);
  line-height: 1;
  font-variant-numeric: tabular-nums;
  color: var(--room-time-ink, var(--el-text-color-placeholder));
  opacity: 0;
  user-select: none;
  transition: opacity 0.14s ease;
}

.msg-row:hover .msg-compact-time,
.msg-row:focus-within .msg-compact-time {
  opacity: 1;
}

/* 同人连续消息：保留 8px 呼吸间距，同时比换人时的组间留白更紧凑 */
.msg-row.is-compact {
  padding-top: 4px;
  padding-bottom: 4px;
}

@media (prefers-reduced-motion: reduce) {
  .msg-row,
  .msg-compact-time,
  .msg-actions,
  .msg-action-btn {
    transition: none;
  }
}

.msg-bubble {
  display: inline-block;
  /* 封顶 760：超宽屏上聊天区能有 1900px，长消息整行横跨整屏无法阅读；
   * 常规窗口下聊天区不足 760，这里不生效 */
  max-width: min(760px, 100%);
  padding: 7px 12px;
  border-radius: var(--radius-xs) var(--msg-radius) var(--msg-radius) var(--msg-radius);
  font-size: var(--msg-font);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  /* 普通用户正文整梯下移一档，把「正文色」那一格让给成员回复类（见 --msg-reply-ink） */
  color: color-mix(in srgb, var(--el-text-color-regular) 88%, var(--el-text-color-secondary));
  background: var(--el-fill-color-light);
}

.msg-row--gift .msg-bubble {
  color: var(--msg-gift-ink);
  background: color-mix(in srgb, var(--el-color-warning) 16%, var(--el-fill-color-light));
}

/* 气泡皮肤：底板由 border-image 九宫格提供，正文/昵称色取皮肤配置；覆盖成员/回复强化底色 */
.msg-bubble--skinned {
  position: relative;
  overflow: visible;
  color: var(--room-skin-text, inherit);
  background: transparent;
  box-shadow: none;
  border-radius: 0;

  > :not(.msg-bubble-deco) {
    position: relative;
    z-index: 1;
  }
}

.msg-bubble-deco {
  position: absolute;
  max-width: none;
  pointer-events: none;
  user-select: none;
  z-index: 0;
}

.msg-row--member .msg-bubble--skinned,
.msg-row--member-reply .msg-bubble--skinned {
  color: var(--room-skin-text, inherit);
  background: transparent;
  box-shadow: none;
}

/* 礼物消息：图片与名称/数量并排，图片小图标化，避免撑高气泡。
 * 必须 inline-flex（不是 flex）：flex 是块级容器会把气泡拉成通栏 */
.msg-bubble--gift {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: min(100%, 420px);
}

.msg-gift-image {
  flex: none;
  width: 40px;
  height: 40px;
  object-fit: contain;
}

/* 成员（xox）消息整卡提亮：房间页的主角是成员发言，与普通用户气泡拉开层级。
 * 规则放在礼物之后——成员发的礼物/翻牌同样按成员卡呈现（不再染金），
 * 系统通知走居中 pill，不经过这套样式 */
.msg-row--member {
  /* 成员身份色：房主走房间青。串门成员在下面覆写为树莓 */
  --msg-accent: var(--color-rooms);

  .msg-nick {
    /* 深色房间背景直接使用白字主色；浅色背景混入 --ink-deep 压深，保证对比度 */
    color: var(--room-member-ink, color-mix(in srgb, var(--msg-accent) 70%, var(--ink-deep)));
  }

  /* 成员（xox）普通文字消息：相比普通用户气泡再微提一层，正文用主色、底色与描边更实。
   * 回复/引用类消息看 .msg-row--member-reply，不套这份强化 */
  .msg-bubble:not(.msg-bubble--media) {
    color: var(--el-text-color-primary);
    background: color-mix(in srgb, var(--msg-accent) 16%, var(--el-fill-color-light));
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--msg-accent) 42%, transparent);
  }
}

/* 串门成员（roleId>1 但不是本房间房主）：身份色换成树莓，房间青留给房主本人。树莓与青接近互补，冷暖分层比蓝/青更稳；
 * 撞直播玫红是刻意的，亮度对齐房主青（白底 2.54:1，房主 2.49:1），不抢视觉也不比房主更重。只改取色变量，昵称 / 气泡 / 徽标同步换色 */
.msg-row--member-visitor {
  --msg-accent: var(--color-member-guest);
}

/* 成员回复/引用类消息：顺着别人话题回的次要消息，比成员原创、也比普通用户发言弱一档
 * （中间色 + 更淡底 + 去掉描边）。字色不再用纯次级灰——那档只有约 3:1，读不清 */
.msg-row--member-reply {
  .msg-nick {
    color: var(--room-member-ink, var(--msg-reply-ink));
  }

  .msg-bubble:not(.msg-bubble--media) {
    color: var(--msg-reply-ink);
    background: var(--el-fill-color-lighter);
    box-shadow: none;
  }
}

/* 皮肤正文色必须压过上面成员/成员回复气泡的 `:not(.msg-bubble--media)` 规则
 * （那些规则权重更高且在后面，否则所有带皮肤的消息文本都会变成成员正文深色） */
.msg-row .msg-bubble.msg-bubble--skinned {
  color: var(--room-skin-text, inherit);
  background: transparent;
  box-shadow: none;
}

/* ===== 长文折叠：成员小作文超过 10 行先收起来 ===== */
/* 收起态用 max-height 截断（而非 line-clamp）：scrollHeight 仍报完整内容高度，
 * measureLongText 才能反复量出「超长」而不来回抖动。行数由页面按 COLLAPSE_LINES 注入 */
.msg-text.is-clamped {
  max-height: calc(1.6em * var(--collapse-lines, 10));
  overflow: hidden;
  /* 末行渐隐，提示下面还有内容 */
  mask-image: linear-gradient(180deg, #000 74%, transparent);
}

.msg-text-toggle {
  display: block;
  padding: 2px 0 0;
  border: none;
  font-family: inherit;
  font-size: var(--msg-font-sm);
  line-height: 1.5;
  /* 房间青在浅底上太浅，压深才够读（与礼物金同一套处理） */
  color: color-mix(in srgb, var(--color-rooms) 60%, var(--ink-deep));
  background: none;
  cursor: pointer;

  &:hover {
    text-decoration: underline;
  }
}

/* ===== 引用块：被回复消息的摘要（昵称 + 内容），只读展示 =====
   颜色编码「被回复的是谁」：房主青 / 串门成员树莓 / 礼物金 / 粉丝品牌紫。
   竖线与昵称共用一套 accent/ink，延续消息行已有的身份色语义（.msg-row--member 等） */
.msg-quote {
  --msg-quote-accent: var(--color-rooms);
  --msg-quote-ink: var(--msg-reply-ink);

  display: flex;
  align-items: baseline;
  gap: 6px;
  width: fit-content;
  max-width: 100%;
  margin-bottom: 4px;
  padding: 3px 10px;
  /* 左侧竖线是引用块的视觉锚点（聊天软件通用语），颜色随被回复方身份 */
  border-left: 2px solid color-mix(in srgb, var(--msg-quote-accent) 55%, transparent);
  border-radius: var(--radius-xs) var(--msg-radius-sm) var(--msg-radius-sm) var(--radius-xs);
  font-size: var(--msg-font-sm);
  line-height: 1.5;
  text-align: left;
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-lighter);

  .msg-quote-nick {
    flex: none;
    max-width: 40%;
    overflow: hidden;
    font-weight: 600;
    color: var(--msg-quote-ink);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .msg-quote-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

/* 引用块按被回复方身份取色：与消息行身份色同源，避免「成员」在不同区域两套颜色。
   ink 混黑保证小字号在浅底上过 AA；粉丝昵称本就是品牌紫，保持原色即可。 */
.msg-quote--host {
  --msg-quote-accent: var(--color-rooms);
  --msg-quote-ink: color-mix(in srgb, var(--color-rooms) 55%, var(--ink-deep));
}

.msg-quote--member {
  --msg-quote-accent: var(--color-member-guest);
  --msg-quote-ink: color-mix(in srgb, var(--color-member-guest) 55%, var(--ink-deep));
}

.msg-quote--gift {
  --msg-quote-accent: var(--el-color-warning);
  --msg-quote-ink: var(--msg-gift-ink);
}

.msg-quote--fan {
  --msg-quote-accent: var(--room-accent-text, var(--brand-primary));
  --msg-quote-ink: var(--room-accent-text, var(--brand-primary));
}

/* ===== 翻牌卡：成员回答（上）+ 粉丝提问（下），中间一条分隔线 =====
   翻牌不是回复某条消息，而是成员对粉丝提问的公开回答，所以不复用引用块：
   自带卡片外壳，回答在上（主内容）、被翻提问在下（完整展开）。 */
.msg-flip {
  display: flex;
  flex-direction: column;
  width: fit-content;
  max-width: 100%;
  overflow: hidden;
  /* 收角一侧与头像同向，其余三面取气泡大档——与同层级的消息气泡对齐 */
  border-radius: var(--radius-xs) var(--msg-radius) var(--msg-radius) var(--msg-radius);
  font-size: var(--msg-font);
  line-height: 1.6;
  text-align: left;
  background: var(--el-fill-color-lighter);
  /* 描边用 inset 阴影而非 border：配合 overflow 裁圆角不会在四角留缺口 */
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-rooms) 24%, transparent);
}

/* 上半：成员的回答（文字 / 语音条 / 视频），整宽展示 */
.msg-flip-answer {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  min-width: 0;
  padding: 8px 12px;
  color: var(--el-text-color-primary);

  /* 卡片宽度由内容决定（fit-content），媒体块按百分比铺满时不能再向外撑 */
  video {
    max-width: 100%;
    /* 与卡片同心：外角取同心内角，否则画面圆角会贴着卡片圆角"各转各的" */
    border-radius: var(--msg-radius-inner);
  }
}

.msg-flip-answer-text {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
}

/* 下半：被翻的粉丝提问。原样完整展示，不截断；底衬压一档读起来是「背景信息」 */
.msg-flip-ask {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 8px 12px;
  /* 分隔线同样走 inset 阴影：border 会在卡片圆角处被裁出缺口。
   * 颜色取「房间色混进主题描边」，和卡片外圈、提问药丸同一套强调色，明暗主题都稳 */
  box-shadow: inset 0 1px 0 color-mix(in srgb, var(--color-rooms) 30%, var(--el-border-color-lighter));
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-light);
}

.msg-flip-ask-tag {
  @extend %mini-pill;

  /* 提问可能占多行，标签始终贴在首行 */
  margin-top: 3px;
  line-height: 15px;
  color: color-mix(in srgb, var(--color-rooms) 65%, var(--ink-deep));
  background: color-mix(in srgb, var(--color-rooms) 16%, var(--el-fill-color-light));
}

.msg-flip-ask-text {
  min-width: 0;
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
}

/* ===== 直播/回放分享卡 ===== */
/* 卡片自带圆角与内边距，气泡只留 4px 外框；网页分享卡同款外框 */
.msg-bubble--live,
.msg-bubble--share {
  padding: 4px;
  background: var(--el-fill-color-light);
}

/* 媒体气泡：去掉外层聊天底框，媒体贴边展示（自带圆角/底色） */
.msg-bubble--media {
  padding: 0;
  background: none;
}

.msg-image {
  display: block;
  /* 宽高由组件按原图算定（见 PreviewImage 的 boxStyle）；这两行只兜窄窗与超限 */
  max-width: min(240px, 100%);
  max-height: 280px;
  border-radius: var(--msg-radius);
  /* 加载前/透明图的底色，避免空白一块再突然出图 */
  background: var(--el-fill-color-light);
  cursor: zoom-in;
}

.msg-video {
  display: block;
  /* 默认 16:9 预留兜底；bodys 带真实 w/h 时 videoBoxStyle 覆盖为真实比例
     （竖屏高度封顶）——加载前后高度都不变，滚动不抖动 */
  width: min(280px, 100%);
  aspect-ratio: 16 / 9;
  border-radius: var(--msg-radius);
  background: #000;
}

/* 语音条附带的正文（语音回复的回复语等） */

.msg-media-text {
  margin: 6px 0 0;
  font-size: var(--msg-font);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--el-text-color-regular);
}

/* 系统通知（禁言 / 关闭房间聊天）：居中弱化小药丸，不占头像位 */
.msg-row--system {
  justify-content: center;
  padding: 4px 0;
}

.msg-system-pill {
  padding: 3px 10px;
  border-radius: var(--radius-pill);
  font-size: var(--msg-font-xs);
  color: var(--el-text-color-placeholder);
  background: var(--el-fill-color-lighter);
}

/* 日期分隔线：居中药丸（.msg-scroll 非 flex 容器，用 fit-content + auto margin 居中） */
.msg-date-pill {
  width: fit-content;
  padding: 2px 10px;
  margin: fluid(8px, 10px) auto fluid(3px, 4px);
  border-radius: var(--radius-pill);
  font-size: var(--msg-font-xs);
  color: var(--el-text-color-placeholder);
}

/* 未读分割线：两侧细线夹一行品牌色文案（flex 撑满行宽，线自动延伸）。
 * 比日期药丸更强——它回答的是「从哪里开始是新消息」，是进房后第一眼要找的东西 */
.msg-unread-pill {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: fluid(10px, 14px) 0 fluid(5px, 6px);
  font-size: var(--msg-font-xs);
  font-weight: 600;
  line-height: 1;
  color: var(--room-accent-text, var(--brand-primary, var(--el-color-primary)));

  &::before,
  &::after {
    content: '';
    flex: 1;
    height: 1px;
    background: color-mix(in srgb, currentColor 55%, transparent);
  }
}

/* 等级徽章：金色语义对齐弹幕气泡的 Lv；房主标签与等级互斥，不并存 */
.msg-level {
  @extend %mini-pill;

  padding: 0 6px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--el-color-warning);
  background: var(--el-color-warning-light-9);
  box-shadow: inset 0 0 0 1px var(--el-color-warning-light-5);
}

/* ===== 新消息到达：一次性高亮（只贴底时挂上）=====
 * 底色渐隐 + 左侧细条，一眼看出「刚进来这几条」；上翻浏览时不挂，交给浮标计数。prefers-reduced-motion 下动画关掉、退化为静态细条。
 * 底色不能用行上的 background-color 动画：那会每帧触发主线程样式重算，800 行满窗时单条消息 1.2s 内持续掉帧。
 * 改成独立伪元素只动画 opacity（合成器属性），并靠 isolation 压到内容下层 */
.msg-row.is-arriving {
  isolation: isolate;
}

.msg-row.is-arriving::after {
  content: '';
  position: absolute;
  inset: 0;
  z-index: -1;
  border-radius: inherit;
  pointer-events: none;
  background: color-mix(in srgb, var(--color-rooms) 22%, transparent);
  animation: msg-arrive-flash var(--arrive-flash) ease-out both;
}

.msg-row.is-arriving::before {
  content: '';
  position: absolute;
  top: 6px;
  bottom: 6px;
  left: -7px;
  width: 2px;
  border-radius: var(--radius-pill);
  background: var(--color-rooms);
  animation: msg-arrive-bar var(--arrive-flash) ease-out both;
}

@keyframes msg-arrive-flash {
  from {
    opacity: 1;
  }

  to {
    opacity: 0;
  }
}

@keyframes msg-arrive-bar {
  0% {
    opacity: 0;
    transform: scaleY(0.4);
  }

  22% {
    opacity: 1;
    transform: none;
  }

  100% {
    opacity: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .msg-row.is-arriving::before {
    animation: none;
  }

  .msg-row.is-arriving::after {
    display: none;
  }
}
</style>
