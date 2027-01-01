<script setup lang="ts">
import type { PocketChatroomDevSession } from '@common/pocket-danmaku-dev'
import { ChatDotRound, Cpu, Tools } from '@element-plus/icons-vue'
import { pocketAuthState } from '@renderer/stores/pocket-auth'
import { debugLog } from '@renderer/utils/debug'
import { devFlags, hasStoredDevPocketDanmakuCapture, roomTraceSyncing, setDevPerfSampler, setDevPocketDanmakuCapture, setDevRoomMessageDump, setDevSmallRoomQChatPreview, syncDevRoomTrace } from '@renderer/utils/dev-flags'
import { copyDevPocketToken } from '@renderer/utils/dev-token'
import { ElMessage } from 'element-plus'
import { computed, onActivated, onMounted, ref } from 'vue'

/**
 * 开发组：仅开发模式挂载的调试能力统一收口在这里，后续新增 dev-only 工具直接加到此组件，
 * 不再散落到业务设置分组里，也不在业务服务里挂 window 全局后门。
 * 生产构建由父页面的 import.meta.env.DEV 分支整组移除。
 */

const auth = pocketAuthState
const shortcutLabel = window.__desktop48Dev?.pocketTokenShortcut ?? 'Ctrl+Shift+T'

function onCopyToken() {
  void copyDevPocketToken()
}

// ===== 调试输出开关（devFlags 持久化到 localStorage） =====

const roomMessageDump = computed({
  get: () => devFlags.roomMessageDump.value,
  set: (value: boolean) => setDevRoomMessageDump(value),
})

const roomTrace = computed({
  get: () => devFlags.roomTrace.value,
  set: (enabled: boolean) => {
    void syncDevRoomTrace(enabled).catch((error: unknown) => {
      ElMessage.error(`切换房间详细日志失败：${error instanceof Error ? error.message : String(error)}`)
    })
  },
})

const perfSampler = computed({
  get: () => devFlags.perfSampler.value,
  set: (value: boolean) => setDevPerfSampler(value),
})

const smallRoomQChatPreview = computed({
  get: () => devFlags.smallRoomQChatPreview.value,
  set: (value: boolean) => setDevSmallRoomQChatPreview(value),
})

const pocketDanmakuCapture = computed({
  get: () => devFlags.pocketDanmakuCapture.value,
  set: (value: boolean) => {
    void onTogglePocketDanmakuCapture(value)
  },
})
const captureSyncing = ref(false)
const captureFile = ref('')

async function setMainPocketDanmakuCapture(enabled: boolean): Promise<void> {
  const bridge = window.__desktop48Dev
  if (!bridge)
    throw new Error('仅开发模式可用')
  const state = await bridge.setPocketDanmakuCapture(enabled)
  captureFile.value = state.file
  if (state.enabled !== enabled)
    setDevPocketDanmakuCapture(state.enabled)
}

async function onTogglePocketDanmakuCapture(enabled: boolean): Promise<void> {
  const previous = devFlags.pocketDanmakuCapture.value
  setDevPocketDanmakuCapture(enabled)
  captureSyncing.value = true
  try {
    await setMainPocketDanmakuCapture(enabled)
  }
  catch (error) {
    setDevPocketDanmakuCapture(previous)
    ElMessage.error(`切换聊天报文抓包失败：${error instanceof Error ? error.message : String(error)}`)
  }
  finally {
    captureSyncing.value = false
  }
}

/** 设置页挂载时把保存的开关同步给主进程；未保存过则跟随主进程环境变量初始值 */
async function initPocketDanmakuCapture(): Promise<void> {
  const bridge = window.__desktop48Dev
  if (!bridge)
    return
  captureSyncing.value = true
  try {
    if (hasStoredDevPocketDanmakuCapture()) {
      await setMainPocketDanmakuCapture(devFlags.pocketDanmakuCapture.value)
    }
    else {
      const state = await bridge.pocketDanmakuCapture()
      captureFile.value = state.file
      devFlags.pocketDanmakuCapture.value = state.enabled
    }
  }
  catch (error) {
    debugLog('live', '开发调试：同步聊天报文抓包状态失败', error)
  }
  finally {
    captureSyncing.value = false
  }
}

async function copyCaptureFile(): Promise<void> {
  if (!captureFile.value)
    return
  try {
    await navigator.clipboard.writeText(captureFile.value)
    ElMessage.success('已复制抓包路径')
  }
  catch (error) {
    ElMessage.error(`复制失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

// ===== 模拟口袋聊天室推送（原 window.__injectPocketRaw 后门收编） =====

const PRESETS = [
  {
    key: 'closeLive',
    label: 'CLOSELIVE · 下播',
    raw: { type: 'custom', custom: { messageType: 'CLOSELIVE' } },
  },
  {
    key: 'announce',
    label: 'LIVE_ANNOUNCE · 公告',
    raw: { type: 'custom', custom: { messageType: 'LIVE_ANNOUNCE', text: '开发测试公告' } },
  },
  {
    key: 'disableSpeak',
    label: 'DISABLE_SPEAK · 禁言（本人）',
    raw: { type: 'custom', custom: { messageType: 'DISABLE_SPEAK', opType: 1, operatorType: 1 } },
  },
  {
    key: 'block',
    label: 'DISABLE_SPEAK · 拉黑（本人，关窗）',
    raw: { type: 'custom', custom: { messageType: 'DISABLE_SPEAK', opType: 2, operatorType: 1 } },
  },
  {
    key: 'disableSpeakOther',
    label: 'DISABLE_SPEAK · 禁言他人（应忽略）',
    raw: { type: 'custom', custom: { messageType: 'DISABLE_SPEAK', opType: 1, operatorType: 1, targetId: '0' } },
  },
  {
    key: 'barrageNormal',
    label: 'BARRAGE_NORMAL · 带进场描述',
    raw: {
      type: 'text',
      msgType: 0,
      attach: '开发测试弹幕',
      text: '开发测试弹幕',
      custom: {
        messageType: 'BARRAGE_NORMAL',
        text: '开发测试弹幕',
        liveIntoPromptDescribe: '来了',
        user: { userId: '1', nickName: '开发测试用户', level: 15 },
      },
    },
  },
  {
    key: 'barrageMember',
    label: 'BARRAGE_MEMBER · 成员弹幕',
    raw: {
      type: 'text',
      msgType: 0,
      attach: '成员测试弹幕',
      text: '成员测试弹幕',
      custom: {
        messageType: 'BARRAGE_MEMBER',
        text: '成员测试弹幕',
        user: { userId: '1', nickName: '开发测试用户', roleId: 3 },
      },
    },
  },
  {
    key: 'eventEntryEffectVip',
    label: 'EVENT_VIP_ENTER · 进场特效（VIP）',
    raw: {
      type: 'custom',
      custom: {
        messageType: 'EVENT_VIP_ENTER',
        liveIntoPromptId: '670674533628006400',
        liveIntoPromptIosUrl: '/backstage/2026/0819/m78x24cgt69f48bih1lqbg1.zip',
        liveIntoPromptAndroidUrl: 'https://source.48.cn/bubble/20191128/vip_20211125_01.zip',
        liveIntoPromptDescribe: '进入了房间',
        liveIntoPromptNameTextColor: '#ffffff',
        liveIntoPromptDescribeTextColor: '#ffffff',
        specialBadge: ['/backstage/2026/0810/bqe95vkspp5qr9qbncr5334.png'],
        user: {
          userId: '1',
          nickName: '开发测试用户',
          avatar: '/avatar/2026/1216/108987315xig9mydftket76by4f9c6nxn.jpg',
          pfUrl: '/backstage/2026/1217/91plnzo6o88xenkyl66bzi0.png',
          level: 16,
          vip: true,
          badge: ['/mediasource/badge/small/shz_1_s.png'],
        },
      },
    },
  },
  {
    key: 'eventEntryEffectGold',
    label: 'EVENT_NOHEAD_ENTER · 进场特效（金色）',
    raw: {
      type: 'custom',
      custom: {
        messageType: 'EVENT_NOHEAD_ENTER',
        liveIntoPromptId: '1308429631977492480',
        liveIntoPromptIosUrl: '/backstage/2026/0923/5zx8dvk46953q90p6nb97ca.zip',
        liveIntoPromptAndroidUrl: '/backstage/2026/0923/p1yoenvi24cbuz3eq2nbi3y.zip',
        liveIntoPromptDescribe: '来了',
        liveIntoPromptNameTextColor: '#FFE3AC',
        liveIntoPromptDescribeTextColor: '#FFE3AC',
        specialBadge: ['/backstage/2026/0810/bqe95vkspp5qr9qbncr5334.png'],
        user: {
          userId: '1',
          nickName: '开发测试用户',
          avatar: '/avatar/2026/1216/108987315xig9mydftket76by4f9c6nxn.jpg',
          pfUrl: '/backstage/2026/1217/91plnzo6o88xenkyl66bzi0.png',
          level: 20,
          vip: true,
          badge: ['/mediasource/badge/small/shz_1_s.png'],
        },
      },
    },
  },
  {
    key: 'giftFullscreen',
    label: 'PRESENT_FULLSCREEN_TWO · 全屏礼物特效（心锁）',
    raw: {
      type: 'custom',
      custom: {
        messageType: 'PRESENT_FULLSCREEN_TWO',
        giftInfo: {
          giftId: 1161700584686686200,
          giftName: '心锁',
          picPath: '/backstage/2025/0811/s40wvtlo0e434qjx0dr7dar.png',
          giftNum: 1,
          special: true,
          click: false,
          resourceType: 3,
          playTime: 5,
          money: 480,
          zipPath: '/backstage/2025/0811/27ykzx93spf65vvmwf30iqe.zip',
          zipMd5: '8fa3043911eaedcae0b36154f5eaa7d9',
        },
        specialBadge: ['/backstage/2026/0810/plpuit9w411wqqe727x04gb.png'],
        user: {
          userId: '1',
          nickName: '开发测试用户',
          level: 15,
          vip: true,
          badge: ['/mediasource/badge/small/shz_1_s.png'],
        },
      },
    },
  },
  {
    key: 'eventEntryEmpty',
    label: 'EVENT_VIP_ENTER · 空进场',
    raw: {
      type: 'custom',
      custom: {
        messageType: 'EVENT_VIP_ENTER',
        user: { userId: '1', userName: '开发测试用户', level: 15 },
      },
    },
  },
  {
    key: 'restream',
    label: 'INFORM_PULL_STREAM · 换流',
    raw: { type: 'custom', custom: { messageType: 'INFORM_PULL_STREAM' } },
  },
  {
    key: 'custom',
    label: '自定义 JSON',
    raw: null,
  },
] as const

const sessions = ref<PocketChatroomDevSession[]>([])
const selectedChatroomId = ref('')
const presetKey = ref<string>('closeLive')
const rawJson = ref(JSON.stringify(PRESETS[0].raw, null, 2))
const lastResult = ref<{ ok: boolean, message: string } | null>(null)

let refreshSeq = 0

/** 会话表在主进程（真实会话建在独立播放窗），经调试桥读取，而非本窗口渲染层状态 */
async function refreshSessions(): Promise<void> {
  const bridge = window.__desktop48Dev
  if (!bridge) {
    sessions.value = []
    selectedChatroomId.value = ''
    return
  }
  const seq = ++refreshSeq
  try {
    const list = await bridge.pocketDanmakuSessions()
    if (seq !== refreshSeq)
      return
    sessions.value = list
  }
  catch (error) {
    if (seq !== refreshSeq)
      return
    sessions.value = []
    debugLog('live', '开发调试：读取在册聊天室会话失败', error)
  }
  if (selectedChatroomId.value && !sessions.value.some(session => session.chatroomId === selectedChatroomId.value))
    selectedChatroomId.value = ''
}

function onPresetChange(value: string | number | boolean | undefined) {
  if (typeof value !== 'string')
    return
  const preset = PRESETS.find(item => item.key === value)
  if (preset?.raw)
    rawJson.value = JSON.stringify(preset.raw, null, 2)
  lastResult.value = null
}

async function onInjectRaw(): Promise<void> {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson.value)
  }
  catch (error) {
    ElMessage.error(`JSON 解析失败：${error instanceof Error ? error.message : String(error)}`)
    return
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    ElMessage.error('报文必须是 JSON 对象')
    return
  }
  const bridge = window.__desktop48Dev
  if (!bridge) {
    ElMessage.warning('仅开发模式可用')
    return
  }
  try {
    const result = await bridge.injectPocketDanmakuRaw(parsed as Record<string, unknown>, selectedChatroomId.value || undefined)
    lastResult.value = result
    if (result.ok)
      ElMessage.success(result.message)
    else
      ElMessage.warning(result.message)
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    lastResult.value = { ok: false, message }
    ElMessage.error(`注入失败：${message}`)
  }
  await refreshSessions()
}

async function onQuickInjectPreset(key: string): Promise<void> {
  const preset = PRESETS.find(item => item.key === key)
  if (!preset?.raw)
    return
  presetKey.value = key
  rawJson.value = JSON.stringify(preset.raw, null, 2)
  await onInjectRaw()
}

onMounted(() => {
  void refreshSessions()
  void initPocketDanmakuCapture()
})
onActivated(refreshSessions)
</script>

<template>
  <h2 class="setting-group-label" data-setting-group="dev">
    开发
  </h2>
  <section class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        style="--tile-color: #b7791f"
      >
        <el-icon><Tools /></el-icon>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          复制调试 Token
        </div>
        <div class="row-desc">
          <template v-if="auth.loggedIn">
            复制当前口袋48账号 Token 到剪贴板（快捷键 {{ shortcutLabel }}）
          </template>
          <template v-else>
            登录口袋48账号后可复制 Token（快捷键 {{ shortcutLabel }}）
          </template>
        </div>
      </div>
      <div class="row-actions">
        <el-button
          :disabled="!auth.loggedIn"
          title="仅开发模式：复制当前账号 Token 到剪贴板"
          @click="onCopyToken"
        >
          复制调试 Token
        </el-button>
      </div>
    </div>
  </section>

  <section class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        style="--tile-color: #2b7fff"
      >
        <el-icon><ChatDotRound /></el-icon>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          模拟口袋聊天室推送
        </div>
        <div class="row-desc">
          伪造主进程原始报文，走真实归一与直播事件链路；不会向服务端发送
        </div>
      </div>
      <div class="row-actions">
        <el-button @click="refreshSessions">
          刷新会话
        </el-button>
      </div>
    </div>

    <div class="dev-inject-form">
      <div class="dev-inject-fields">
        <div class="dev-field">
          <span class="dev-field-label">目标会话</span>
          <el-select
            v-model="selectedChatroomId"
            clearable
            :disabled="!sessions.length"
            placeholder="自动选择首个在册会话"
          >
            <el-option
              v-for="session in sessions"
              :key="session.chatroomId"
              :value="session.chatroomId"
              :label="`${session.chatroomId} · live ${session.liveId} · ${session.status} · ${session.subscribers} 订阅`"
            />
          </el-select>
        </div>
        <div class="dev-field">
          <span class="dev-field-label">报文模板</span>
          <el-select v-model="presetKey" @change="onPresetChange">
            <el-option
              v-for="preset in PRESETS"
              :key="preset.key"
              :label="preset.label"
              :value="preset.key"
            />
          </el-select>
        </div>
      </div>

      <el-input
        v-model="rawJson"
        class="dev-json-input"
        type="textarea"
        :rows="7"
        spellcheck="false"
      />

      <div class="dev-inject-actions">
        <el-button
          type="primary"
          :disabled="!sessions.length"
          @click="onInjectRaw"
        >
          注入报文
        </el-button>
        <el-button
          :disabled="!sessions.length"
          @click="onQuickInjectPreset('eventEntryEffectGold')"
        >
          模拟入场特效
        </el-button>
        <el-button
          :disabled="!sessions.length"
          @click="onQuickInjectPreset('giftFullscreen')"
        >
          模拟礼物特效
        </el-button>
        <span
          v-if="lastResult"
          class="dev-inject-result"
          :class="{ 'is-error': !lastResult.ok }"
        >{{ lastResult.message }}</span>
        <span v-else class="dev-inject-hint">
          需先进入带口袋互动消息的直播间；当前在册会话：{{ sessions.length }} 个
        </span>
      </div>
    </div>
  </section>

  <section class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        style="--tile-color: #7c3aed"
      >
        <el-icon><Cpu /></el-icon>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          调试输出开关
        </div>
        <div class="row-desc">
          控制开发模式下的详细输出；保存在本机开发配置中
        </div>
      </div>
    </div>

    <div class="dev-switch-list">
      <div class="dev-switch-row">
        <div class="dev-switch-text">
          <div class="dev-switch-title">
            输出完整房间消息
          </div>
          <div class="dev-switch-desc">
            进入房间或切换消息范围时打印完整消息列表（原 VITE_ROOM_MESSAGE_DUMP=1）
          </div>
        </div>
        <el-switch v-model="roomMessageDump" />
      </div>
      <div class="dev-switch-row">
        <div class="dev-switch-text">
          <div class="dev-switch-title">
            房间详细日志
          </div>
          <div class="dev-switch-desc">
            在主进程终端输出 QChat 逐帧日志、频道详情和枚举记录。可能包含个人资料，排查后请关闭。
          </div>
        </div>
        <el-switch
          v-model="roomTrace"
          aria-label="房间详细日志"
          :loading="roomTraceSyncing"
          :disabled="roomTraceSyncing"
        />
      </div>
      <div class="dev-switch-row">
        <div class="dev-switch-text">
          <div class="dev-switch-title">
            小房间 QChat 只读预览
          </div>
          <div class="dev-switch-desc">
            开发测试：小房间门禁未通过（暗号 / 鸡腿 / 贡献等）时改由 QChat 24/16 历史直读展示消息，不解除门禁、不接收实时推送，禁止发言/回复/删除/送礼；关闭恢复原门禁界面。仅开发模式生效，默认关闭，请勿发布上线
          </div>
        </div>
        <el-switch v-model="smallRoomQChatPreview" />
      </div>
      <div class="dev-switch-row">
        <div class="dev-switch-text">
          <div class="dev-switch-title">
            性能采样日志
          </div>
          <div class="dev-switch-desc">
            房间页 / 直播播放器 / 弹幕链每 5 秒输出 [PERF] 采样指标
          </div>
        </div>
        <el-switch v-model="perfSampler" />
      </div>
      <div class="dev-switch-row">
        <div class="dev-switch-text">
          <div class="dev-switch-title">
            聊天报文抓包
          </div>
          <div class="dev-switch-desc">
            将口袋聊天室 13/7 原始收包轨迹追加写入系统临时目录的 desktop48-pocket-raw.ndjson；包含昵称、用户 ID 等信息，排查后请及时清理
          </div>
          <div
            v-if="captureFile"
            class="dev-capture-path"
            :title="captureFile"
          >
            <span>{{ captureFile }}</span>
            <button
              type="button"
              class="dev-capture-copy"
              @click="copyCaptureFile"
            >
              复制路径
            </button>
          </div>
        </div>
        <el-switch
          v-model="pocketDanmakuCapture"
          :loading="captureSyncing"
          :disabled="captureSyncing"
        />
      </div>
    </div>
  </section>
</template>

<style scoped lang="scss">
.dev-switch-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 14px;
}

.dev-switch-row {
  display: flex;
  gap: 16px;
  align-items: center;
  justify-content: space-between;
  padding: 10px 0;

  & + & {
    border-top: 1px solid var(--el-border-color-extra-light);
  }
}

.dev-switch-text {
  min-width: 0;
}

.dev-switch-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.dev-switch-desc {
  margin-top: 2px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--el-text-color-secondary);
}

.dev-capture-path {
  display: flex;
  gap: 6px;
  align-items: baseline;
  margin-top: 2px;
  font-size: 11px;
  color: var(--el-text-color-placeholder);
  word-break: break-all;
}

/* 行内次级文字操作：与房间资料卡 .follow-text-btn 统一，纯文字下划线 + hover 变色加粗，不加底色 */
.dev-capture-copy {
  flex-shrink: 0;
  padding: 0;
  border: none;
  border-radius: 4px;
  font: inherit;
  color: var(--brand-ink);
  text-decoration: underline;
  text-underline-offset: 2px;
  background: none;
  cursor: pointer;
  transition: color 0.15s ease;

  &:hover {
    color: color-mix(in srgb, var(--brand-ink) 65%, var(--ink-deep));
    font-weight: 600;
  }
}

.dev-inject-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-top: 16px;
}

.dev-inject-fields {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
}

.dev-field {
  display: flex;
  flex: 1 1 260px;
  align-items: center;
  gap: 8px;
  min-width: 0;

  :deep(.el-select) {
    flex: 1;
    min-width: 0;
  }
}

.dev-field-label {
  flex: none;
  font-size: 12px;
  color: var(--el-text-color-secondary);
  white-space: nowrap;
}

.dev-json-input :deep(.el-textarea__inner) {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
}

.dev-inject-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
}

.dev-inject-result {
  font-size: 12px;
  color: var(--el-color-success);

  &.is-error {
    color: var(--el-color-warning);
  }
}

.dev-inject-hint {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
</style>
