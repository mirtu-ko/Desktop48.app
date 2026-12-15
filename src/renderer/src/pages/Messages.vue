<script setup lang="ts">
import type { PocketConversation, PocketDirectMessage } from '@preload/ipc-contract'
import { ArrowLeft, ChatDotRound, Message, Microphone, Promotion, Refresh, VideoCamera } from '@element-plus/icons-vue'
import FanpaiComposer from '@renderer/components/rooms/FanpaiComposer.vue'
import RoomsSectionSwitch from '@renderer/components/rooms/RoomsSectionSwitch.vue'
import RoomVoiceBar from '@renderer/components/rooms/RoomVoiceBar.vue'
import LoginGate from '@renderer/components/ui/LoginGate.vue'
import MessageVideo from '@renderer/components/ui/MessageVideo.vue'
import { usePocketMessages } from '@renderer/composables/use-pocket-messages'
import { useSettingsNav } from '@renderer/composables/use-settings-nav'
import { ensureMessageFontSize, messageFontSize } from '@renderer/stores/message-font'
import { pocketAccountKey, pocketAuthState, refreshPocketAuthState } from '@renderer/stores/pocket-auth'
import { formatRelativeDate } from '@renderer/utils/relative-date'
import Tools from '@renderer/utils/tools'
import dayjs from 'dayjs'
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'

const { selected, conversations, history, selectConversation, clearConversationUnread, reset } = usePocketMessages()
const { openSettings } = useSettingsNav()
const router = useRouter()
const ready = ref(pocketAuthState.value.loggedIn)
const active = ref(false)
/** 发翻牌弹窗：只在选中会话有 targetUserId（成员/官方号）时可开 */
const composerOpen = ref(false)

/** 登录引导卡片的功能提要（与房间页共用 LoginGate，只换文案与主题色） */
const gatePoints = [
  { icon: Message, label: '私信会话' },
  { icon: Microphone, label: '语音消息' },
  { icon: VideoCamera, label: '视频与翻牌' },
]
const sidebarList = ref<HTMLDivElement>()
const historyList = ref<HTMLDivElement>()
const { items: sessions, loading: sessionsLoading, error: sessionsError, cursor: sessionsCursor } = conversations
const { loading: historyLoading, error: historyError, cursor: historyCursor } = history

const messages = computed(() => [...history.items.value].reverse().sort((a, b) => a.timestamp - b.timestamp))

// 消息字号：档位存在 store 里（房间页与设置页共用），这里只负责初始化一次
void ensureMessageFontSize()

// 字号变了气泡会重新折行：停在底部就继续贴底，否则按高度差平移视口，
// 保住用户正在看的那屏内容（不然会凭空跳到别处）
watch(messageFontSize, async () => {
  const viewport = historyList.value
  if (!viewport)
    return
  const { scrollTop, scrollHeight, clientHeight } = viewport
  const pinnedBottom = scrollHeight - scrollTop - clientHeight < 8
  await nextTick()
  viewport.scrollTop = pinnedBottom ? viewport.scrollHeight : scrollTop + (viewport.scrollHeight - scrollHeight)
})

function refreshVisibleSessions() {
  if (ready.value && active.value && pocketAuthState.value.loggedIn)
    void conversations.load()
}

onMounted(async () => {
  await refreshPocketAuthState()
  ready.value = true
  refreshVisibleSessions()
})

onActivated(() => {
  active.value = true
  refreshVisibleSessions()
})

onDeactivated(() => {
  active.value = false
  conversations.cancelPending()
})

onBeforeUnmount(reset)

watch(() => pocketAccountKey(pocketAuthState.value), () => {
  composerOpen.value = false
  reset()
  sidebarList.value?.scrollTo(0, 0)
  historyList.value?.scrollTo(0, 0)
  refreshVisibleSessions()
}, { flush: 'sync' })

watch(sessions, (rows) => {
  const updated = rows.find(row => row.id === selected.value?.id)
  if (updated)
    openConversation(updated)
})

async function loadHistory(load: () => Promise<boolean>, older = false): Promise<boolean> {
  const conversation = selected.value
  let position: { height: number, top: number } | undefined
  // 回包后、Vue 更新 DOM 前读取位置，保留用户在等待期间滚动到的消息。
  const stop = older && watch(history.items, () => {
    const viewport = historyList.value
    if (viewport)
      position = { height: viewport.scrollHeight, top: viewport.scrollTop }
  }, { flush: 'sync', once: true })
  const applied = await load()
  if (stop)
    stop()
  if (!applied)
    return false
  await nextTick()
  if (selected.value?.id !== conversation?.id || selected.value?.targetUserId !== conversation?.targetUserId || !historyList.value)
    return applied

  const nextHeight = historyList.value.scrollHeight
  historyList.value.scrollTop = position ? position.top + nextHeight - position.height : nextHeight
  return applied
}

/** 看过新消息后清掉该会话的未读角标（服务端拉记录时已同步已读，本地不必等切页重拉列表） */
function clearUnreadAfterLoad(conversation: PocketConversation, load: () => Promise<boolean>) {
  void loadHistory(load).then((applied) => {
    if (applied && selected.value?.id === conversation.id)
      clearConversationUnread(conversation.id)
  })
}

function openConversation(conversation: PocketConversation) {
  if (conversation.id === selected.value?.id && conversation.targetUserId === selected.value.targetUserId) {
    selected.value = conversation
    // 同一会话又来新消息（列表刷新带回未读）：补拉最新记录并清角标，用户已在看它
    if (conversation.targetUserId && conversation.unreadCount > 0)
      clearUnreadAfterLoad(conversation, history.load)
    return
  }
  composerOpen.value = false
  selectConversation(conversation)
  if (conversation.targetUserId)
    clearUnreadAfterLoad(conversation, history.load)
}

function conversationTime(timestamp: number) {
  const time = dayjs(timestamp)
  return time.format(time.isSame(dayjs(), 'day') ? 'HH:mm' : 'MM-DD')
}

function isOutgoing(message: PocketDirectMessage) {
  return !message.senderIsClub && !!message.senderId && message.senderId === pocketAuthState.value.userId
}

/** 提问成功后刷新当前会话（新翻牌提问会作为一条 FLIPCARD_QUESTION 出现） */
function onFanpaiSent() {
  if (selected.value?.targetUserId)
    void loadHistory(history.load)
  void conversations.load()
}
</script>

<template>
  <div class="page-root chat-shell messages-page">
    <div v-if="!ready" class="message-gate" role="status">
      <el-icon class="is-loading" :size="22">
        <Refresh />
      </el-icon>
      <span>正在读取账号…</span>
    </div>
    <div v-else-if="!pocketAuthState.loggedIn" class="message-guest">
      <button type="button" class="guest-back-btn" title="返回房间页" @click="router.replace('/rooms')">
        <el-icon :size="14">
          <ArrowLeft />
        </el-icon>
        <span>返回房间</span>
      </button>
      <LoginGate
        color="var(--color-messages)"
        :icon="Message"
        title="登录后查看消息"
        description="消息页展示口袋48账号的私信会话，登录后可读文字、图片、语音、视频与翻牌问答。"
        :points="gatePoints"
        @login="openSettings()"
      />
    </div>

    <template v-else>
      <aside class="chat-shell__side conversation-sidebar" aria-labelledby="conversation-heading">
        <header class="chat-shell__side-head">
          <span class="chat-shell__side-icon icon-tile"><el-icon :size="18"><Message /></el-icon></span>
          <div class="chat-shell__side-text">
            <h1 id="conversation-heading" class="chat-shell__side-title">
              消息
            </h1>
            <p class="chat-shell__side-sub">
              {{ sessions.length }} 个会话
            </p>
          </div>
          <el-button
            circle size="small" :icon="Refresh" :loading="sessionsLoading"
            aria-label="刷新会话列表" title="刷新会话列表" @click="conversations.load()"
          />
        </header>

        <RoomsSectionSwitch active="messages" />

        <div ref="sidebarList" class="conversation-list detail-scroll" :aria-busy="sessionsLoading">
          <button
            v-for="session in sessions" :key="session.id"
            class="conversation-row" :class="{ 'is-active': session.id === selected?.id }"
            :aria-current="session.id === selected?.id ? 'true' : undefined"
            type="button" @click="openConversation(session)"
          >
            <el-avatar :size="34" :src="Tools.sourceUrl(session.avatar)" aria-hidden="true">
              {{ Array.from(session.name)[0] }}
            </el-avatar>
            <span class="conversation-copy">
              <strong class="ellipsis">{{ session.name }}</strong>
              <span v-if="session.preview" class="conversation-preview ellipsis">{{ session.preview }}</span>
            </span>
            <span class="conversation-meta">
              <time v-if="session.timestamp">{{ conversationTime(session.timestamp) }}</time>
              <span
                v-if="session.unreadCount" class="unread-badge" :aria-label="`${session.unreadCount} 条未读`"
              >{{ session.unreadCount > 99 ? '99+' : session.unreadCount }}</span>
            </span>
          </button>

          <div v-if="sessionsLoading" class="message-state" role="status">
            <el-icon class="is-loading">
              <Refresh />
            </el-icon>
            <span>正在加载会话…</span>
          </div>
          <div v-else-if="sessionsError" class="message-state" role="alert">
            <span>{{ sessionsError }}</span>
            <el-button size="small" @click="conversations.retry()">
              重试
            </el-button>
          </div>
          <div v-else-if="!sessions.length" class="message-state">
            暂无会话
          </div>
          <div v-else-if="sessionsCursor" class="message-state">
            <el-button size="small" round @click="conversations.loadMore()">
              加载更多会话
            </el-button>
          </div>
        </div>
      </aside>

      <main class="chat-shell__main conversation-main" aria-label="翻牌消息">
        <template v-if="selected">
          <header class="chat-shell__main-head">
            <span class="chat-shell__main-avatar" aria-hidden="true">
              <img v-if="selected.avatar" :src="Tools.sourceUrl(selected.avatar)" :alt="selected.name" referrerpolicy="no-referrer">
              <span v-else class="chat-shell__main-avatar-fallback">{{ Array.from(selected.name)[0] }}</span>
            </span>
            <div class="chat-shell__main-text">
              <div class="chat-shell__main-name-row">
                <h2 class="chat-shell__main-name ellipsis">
                  {{ selected.name }}
                </h2>
              </div>
              <p class="chat-shell__main-sub ellipsis">
                成员消息
              </p>
            </div>
            <el-button
              v-if="selected.targetUserId" size="small" :icon="Promotion" @click="composerOpen = true"
            >
              发翻牌
            </el-button>
            <el-button
              v-if="selected.targetUserId" circle size="small" :icon="Refresh" :loading="historyLoading"
              aria-label="刷新聊天记录" title="刷新聊天记录" @click="loadHistory(history.load)"
            />
          </header>

          <div ref="historyList" class="chat-history detail-scroll" :aria-busy="historyLoading">
            <div v-if="!selected.targetUserId" class="message-state message-placeholder">
              <span>当前无法读取此会话的聊天记录</span>
            </div>
            <div v-else-if="historyLoading" class="message-state" role="status">
              <el-icon class="is-loading">
                <Refresh />
              </el-icon>
              <span>正在加载消息…</span>
            </div>
            <div v-else-if="historyError" class="message-state" role="alert">
              <span>{{ historyError }}</span>
              <el-button size="small" @click="loadHistory(history.retry, !!messages.length)">
                重试
              </el-button>
            </div>
            <div v-else-if="historyCursor" class="message-state">
              <el-button size="small" round @click="loadHistory(history.loadMore, true)">
                加载更早消息
              </el-button>
            </div>
            <div v-else-if="!messages.length" class="message-state message-placeholder">
              <el-icon :size="28">
                <ChatDotRound />
              </el-icon>
              <span>暂无聊天记录</span>
            </div>

            <ol v-if="messages.length" class="message-list">
              <li
                v-for="(message, index) in messages" :key="message.id || `no-id-${index}`"
                class="chat-message" :class="{ 'is-outgoing': isOutgoing(message) }"
              >
                <span class="chat-meta">
                  <span>{{ isOutgoing(message) ? '我' : message.senderName || selected.name }}</span>
                  <time v-if="message.timestamp">{{ formatRelativeDate(message.timestamp) }}</time>
                </span>
                <div
                  class="chat-bubble"
                  :class="{ 'is-media': !message.text && (message.image || message.audio || message.video) }"
                >
                  <p v-if="message.text">
                    {{ message.text }}
                  </p>
                  <img v-if="message.image" :src="Tools.sourceUrl(message.image)" alt="聊天图片" referrerpolicy="no-referrer">
                  <RoomVoiceBar v-if="message.audio" :src="message.audio.url" :initial-duration="message.audio.duration" />
                  <MessageVideo v-if="message.video" class="chat-video" :src="message.video.url" :poster="message.video.poster" />
                </div>
              </li>
            </ol>
          </div>
        </template>

        <div v-else class="message-state message-placeholder">
          <el-icon :size="30">
            <Message />
          </el-icon>
          <span>{{ sessions.length ? '从左侧选择会话' : '翻牌消息' }}</span>
        </div>

        <FanpaiComposer
          v-if="selected?.targetUserId"
          v-model="composerOpen"
          :member-id="selected.targetUserId"
          :member-name="selected.name"
          @sent="onFanpaiSent"
        />
      </main>
    </template>
  </div>
</template>

<style scoped lang="scss">
@use '../assets/css/fluid' as *;

.messages-page {
  --shell-accent: var(--color-messages);
  --tile-color: var(--color-messages);
  --voice-color: var(--color-messages);
}

/* 游客态：消息页只剩登录卡片，左上角保留返回房间入口，避免由 URL 直达后困在本页 */
.message-guest {
  position: relative;
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
}

.guest-back-btn {
  position: absolute;
  top: 12px;
  left: 16px;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  border: none;
  border-radius: var(--radius-pill);
  font-family: inherit;
  font-size: 12px;
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-light);
  cursor: pointer;
  transition:
    color 0.15s ease,
    background-color 0.15s ease;

  &:hover {
    color: var(--color-rooms);
    background: var(--el-fill-color);
  }
}

.conversation-list,
.chat-history {
  flex: 1;
  min-height: 0;
}

.conversation-list {
  padding: 0 8px 8px;
}

.conversation-row {
  display: flex;
  box-sizing: border-box;
  align-items: center;
  gap: fluid(8px, 10px);
  width: 100%;
  margin: 0;
  padding: fluid(6px, 8px) 8px;
  border: 0;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--el-text-color-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;

  &:hover {
    background: var(--el-fill-color-light);
  }

  &.is-active {
    background: color-mix(in srgb, var(--color-messages) 14%, transparent);
    strong {
      color: var(--color-messages);
    }
  }
}

.el-avatar {
  flex: none;
  color: var(--color-messages);
  background: color-mix(in srgb, var(--color-messages) 12%, transparent);
  font-weight: 600;
}

.conversation-copy,
.conversation-meta {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.conversation-copy {
  flex: 1;
  min-width: 0;
  strong {
    font-size: 13px;
  }
}

.conversation-meta {
  flex: none;
  align-items: flex-end;
}

.conversation-preview,
time {
  color: var(--el-text-color-secondary);
  font-size: 11px;
}

.chat-history {
  display: flex;
  flex-direction: column;
  padding: fluid(8px, 12px) var(--chat-pad-x);
}

.message-list {
  display: flex;
  flex: none;
  flex-direction: column;
  gap: fluid(12px, 16px);
  margin: 0;
  padding: 4px 0 12px;
  list-style: none;
}

.chat-message {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;

  &.is-outgoing {
    align-items: flex-end;
  }
}

.chat-meta {
  display: flex;
  gap: 8px;
  align-items: baseline;
  color: var(--el-text-color-secondary);
  font-size: var(--msg-font-sm);
}

/* 气泡字号跟随设置项（--msg-font 系，见 stores/message-font）：
 * 左栏会话列表保持固定字号——那一栏宽 clamp(138px, 31vw, 190px)，标题跟着放大只会挤掉预览行 */
.chat-bubble {
  /* 行宽按 em 绑字号：1em = 当前正文字号，三档设置下都是约 42 字/行 */
  max-width: min(82%, 42em);
  overflow: hidden;
  padding: 10px 14px;
  /* 指向说话人的那个角收小：我方在右，收右上 */
  border-radius: var(--radius-md) var(--radius-xs) var(--radius-md) var(--radius-md);
  /* 底色用实色而非叠在玻璃上：气泡不该随背后的画面浓淡变化 */
  background: var(--el-bg-color);
  box-shadow: inset 0 0 0 1px var(--el-border-color-lighter);
  color: var(--el-text-color-primary);
  font-size: var(--msg-font);
  line-height: 1.6;

  p {
    margin: 0;
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }

  img {
    display: block;
    max-width: min(100%, 260px);
    max-height: 240px;
    border-radius: var(--radius-sm);
    object-fit: contain;
  }

  p + .chat-video {
    margin-top: 6px;
  }
}

/* 成员发言是主角：页面强调色铺底 + 描边，与房间页的 .msg-row--member 同一套语言；
 * 我的发言保持中性白卡。浅色主题里靠「1px 描边 + 收角」定形，不靠加深底色 */
.chat-message:not(.is-outgoing) {
  .chat-bubble {
    background: color-mix(in srgb, var(--color-messages) 12%, var(--el-bg-color));
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-messages) 40%, transparent);
    border-radius: var(--radius-xs) var(--radius-md) var(--radius-md) var(--radius-md);
  }

  /* 名字也走身份色，头像位缺席时这是「谁在说」的唯一着落点 */
  .chat-meta > span:first-child {
    color: var(--color-messages);
    font-weight: 600;
  }
}

/* 纯媒体消息不套气泡：图片 / 语音 / 视频自带圆角与底色，再包一层只会多一圈色框 */
.chat-message .chat-bubble.is-media {
  padding: 0;
  background: none;
  box-shadow: none;
  border-radius: 0;
}

/* 媒体卡没有外壳，图的圆角就是卡片的圆角，应与文字气泡同一档（视频的圆角写在子组件里，走 :deep） */
.chat-message .chat-bubble.is-media img,
.chat-message .chat-bubble.is-media :deep(video) {
  border-radius: var(--radius-md);
}

.message-state,
.message-gate {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--el-text-color-secondary);
  font-size: var(--msg-font);
}

.message-state {
  flex-shrink: 0;
  flex-wrap: wrap;
  padding: fluid(10px, 12px) 8px;
  text-align: center;
  overflow-wrap: anywhere;
}

.message-placeholder,
.message-gate {
  flex: 1;
}
.message-placeholder {
  flex-direction: column;
}

@media (max-width: 620px) {
  .messages-page {
    padding-inline: 8px;
  }
  .conversation-sidebar {
    width: clamp(138px, 31vw, 190px);
  }
  .conversation-row {
    padding-inline: 4px;
  }
}
</style>
