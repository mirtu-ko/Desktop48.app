<script setup lang="ts">
import type { BilibiliCookieStatus, BilibiliCookieValidation } from '@preload/ipc-contract'
import type { useAppConfig } from '@renderer/composables/use-app-config'
import type { useFfmpegSetup } from '@renderer/composables/use-ffmpeg-setup'
import { MAX_DANMAKU_ITEMS } from '@common/app-config'
import { ChatDotRound, Cpu, Folder, Position, VideoPlay } from '@element-plus/icons-vue'
import { useDanmakuRetention } from '@renderer/composables/use-danmaku-retention'
import { describeFfmpegProblem } from '@renderer/composables/use-ffmpeg-setup'
import { BILIBILI_GLYPH } from '@renderer/data/setting-links'
import { floatTopmost, setFloatTopmost } from '@renderer/stores/float-topmost'
import { ensureTopmostSupport, topmostSupported } from '@renderer/stores/topmost-support'
import { trackEvent } from '@renderer/utils/umami'
import { ElMessage } from 'element-plus'
import { computed, onMounted, ref } from 'vue'

/**
 * 播放与文件组：下载目录、弹幕常驻、公演直播源、FFmpeg、置顶策略。
 * 状态都在外部 composable / store，本组件只做模板接线与提示。
 * 缓存占用归「应用」组（见 SettingApp.vue）：那是应用级维护。
 * ⚠️ composable 返回普通对象、内部 ref 不会自动解包，需解构到 setup 顶层。
 */
const props = defineProps<{
  appConfig: ReturnType<typeof useAppConfig>
  ffmpeg: ReturnType<typeof useFfmpegSetup>
}>()

const {
  downloadDirectory,
  setDownloadDirectory,
  openDownloadDirectory,
  showLiveSource,
  setShowLiveSource,
} = props.appConfig

const retainedCount = useDanmakuRetention()

async function setRetainedCount(value: number | null | undefined) {
  if (value == null || value === retainedCount.value)
    return
  try {
    await window.mainAPI.setConfig('danmakuRetainedCount', String(value))
  }
  catch {
    ElMessage.error('保存常驻弹幕设置失败')
  }
}

// 置顶能力：Crostini 的窗口管理器不采信置顶请求，这行要能说明「为什么不生效」
void ensureTopmostSupport()
const {
  status,
  checking,
  downloading,
  busy,
  canDownload,
  isSystem,
  directory,
  copy,
  downloadPercent,
  downloadLabel,
  download,
  choose,
  openDirectory,
} = props.ffmpeg

/** FFmpeg 行状态徽章：可用 / 未配置 / 目录不存在 / 缺少 ffmpeg */
const ffmpegStateLabel = computed(() => {
  if (!status.value)
    return checking.value ? '检测中…' : '状态未知'
  return copy.value.label
})

const ffmpegStateClass = computed(() => {
  if (!status.value)
    return 'is-checking'
  return status.value.ok ? 'is-ready' : 'is-broken'
})

/**
 * FFmpeg 修复动作埋点：与启动门禁共用 ffmpeg:fix，用 at 区分哪一侧，
 * 两条链路的成功率要能分开算。
 */
function trackFfmpegFix(action: 'download' | 'choose', result: 'ok' | 'fail' | 'invalid' | 'canceled') {
  trackEvent('ffmpeg:fix', { action, result, at: 'setting' })
}

/** 一键下载 FFmpeg：成功即已写入配置，无需再点保存 */
async function downloadFfmpeg() {
  if (await download()) {
    trackFfmpegFix('download', 'ok')
    ElMessage({ message: 'FFmpeg 已就绪', type: 'success' })
    return
  }
  trackFfmpegFix('download', 'fail')
  ElMessage.error('下载 FFmpeg 失败：请检查网络后重试，或手动选择已有目录')
}

/** 手动选择目录：校验通过才落盘，失败说明错在哪（目录不存在 / 缺 ffmpeg） */
async function chooseFfmpegDir() {
  const result = await choose()
  // failed = 流程本身出错；invalid = 选中的目录不可用；canceled = 用户取消选择器
  trackFfmpegFix('choose', result.outcome === 'failed' ? 'fail' : result.outcome)
  if (result.outcome === 'ok') {
    ElMessage({ message: '设置成功', type: 'success' })
    return
  }
  if (result.outcome === 'invalid') {
    ElMessage.error(describeFfmpegProblem(result.status.problem, result.status.directory).title)
    return
  }
  if (result.outcome === 'failed')
    ElMessage.error('设置 FFmpeg 目录失败，请重试')
}

/** 单选组的事件是宽联合类型，这里收窄成三个合法取值再落盘，其余值忽略 */
async function onPickFloatTopmost(value: string | number | boolean | undefined) {
  if (value !== 'always' && value !== 'playing' && value !== 'never')
    return
  await setFloatTopmost(value)
  // 值本身是低基数枚举（always / playing / never），直接带上比只记「改过」有用得多；
  // 写盘失败时 store 会回滚到旧值，故以最终生效值判定成败
  trackEvent('setting:change', {
    key: 'floatTopmost',
    value,
    result: floatTopmost.value === value ? 'ok' : 'fail',
  })
}

/** 公演直播源：pocket / bilibili，写盘失败由 composable 回滚并提示 */
async function onPickShowLiveSource(value: string | number | boolean | undefined) {
  if (value !== 'pocket' && value !== 'bilibili')
    return
  try {
    await setShowLiveSource(value)
  }
  catch {
    ElMessage.error('保存公演直播源设置失败，请重试')
  }
}

// ── B 站 Cookie：只显示脱敏状态；输入内容不落日志、不回显 ────────
const cookieStatus = ref<BilibiliCookieStatus | null>(null)
const cookieInput = ref('')
const savingCookie = ref(false)
const clearingCookie = ref(false)
const loggingIn = ref(false)
const validatingCookie = ref(false)
const cookieValidation = ref<BilibiliCookieValidation | null>(null)
// 递增序号：清除/重新保存/重复校验时让旧校验回包失效，避免竞态覆盖 UI
let validationSeq = 0

function invalidateCookieValidation() {
  validationSeq++
  validatingCookie.value = false
  cookieValidation.value = null
}
const cookieStatusLabel = computed(() => {
  if (!cookieStatus.value)
    return '读取中…'
  if (!cookieStatus.value.configured)
    return '未保存'
  if (cookieStatus.value.encrypted)
    return '已保存（系统安全存储加密）'
  return '已保存（系统安全存储不可用，明文保存）'
})
const cookieStatusClass = computed(() => {
  if (!cookieStatus.value)
    return 'is-checking'
  if (!cookieStatus.value.configured)
    return 'is-broken'
  return cookieStatus.value.encrypted ? 'is-ready' : 'is-warning'
})

async function validateCookie() {
  const seq = ++validationSeq
  validatingCookie.value = true
  try {
    const result = await window.mainAPI.validateBilibiliCookie()
    if (seq !== validationSeq)
      return
    cookieValidation.value = result
    trackEvent('setting:change', {
      key: 'bilibiliCookie',
      result: result.state === 'valid' ? 'verify-ok' : 'verify-fail',
    })
  }
  catch (error) {
    if (seq !== validationSeq)
      return
    cookieValidation.value = {
      state: 'error',
      message: error instanceof Error ? error.message : '验证 B 站 Cookie 失败',
    }
    trackEvent('setting:change', { key: 'bilibiliCookie', result: 'verify-fail' })
  }
  finally {
    if (seq === validationSeq)
      validatingCookie.value = false
  }
}

async function refreshCookieStatus() {
  try {
    cookieStatus.value = await window.mainAPI.getBilibiliCookieStatus()
    if (cookieStatus.value.configured)
      void validateCookie()
  }
  catch (error) {
    console.error('读取 B 站 Cookie 状态失败:', error)
  }
}

async function saveBilibiliCookie() {
  const value = cookieInput.value.trim()
  if (!value) {
    ElMessage.warning('请先粘贴 B 站 Cookie')
    return
  }
  savingCookie.value = true
  try {
    cookieStatus.value = await window.mainAPI.saveBilibiliCookie(value)
    cookieInput.value = ''
    invalidateCookieValidation()
    ElMessage({ message: 'B 站 Cookie 已保存', type: 'success' })
    trackEvent('setting:change', { key: 'bilibiliCookie', result: 'ok' })
    void validateCookie()
  }
  catch (error) {
    // 错误信息只含格式提示，不回显 Cookie 内容
    ElMessage.error(error instanceof Error ? error.message : '保存 B 站 Cookie 失败')
    trackEvent('setting:change', { key: 'bilibiliCookie', result: 'fail' })
  }
  finally {
    savingCookie.value = false
  }
}

async function loginBilibiliCookie() {
  loggingIn.value = true
  try {
    const status = await window.mainAPI.openBilibiliCookieLogin()
    if (!status) {
      trackEvent('setting:change', { key: 'bilibiliCookie', result: 'canceled' })
      return
    }
    cookieStatus.value = status
    invalidateCookieValidation()
    ElMessage({ message: 'B 站登录成功，Cookie 已保存', type: 'success' })
    trackEvent('setting:change', { key: 'bilibiliCookie', result: 'login-ok' })
    void validateCookie()
  }
  catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '打开 B 站登录窗口失败')
    trackEvent('setting:change', { key: 'bilibiliCookie', result: 'login-fail' })
  }
  finally {
    loggingIn.value = false
  }
}

async function clearBilibiliCookie() {
  clearingCookie.value = true
  try {
    cookieStatus.value = await window.mainAPI.clearBilibiliCookie()
    invalidateCookieValidation()
    ElMessage({ message: 'B 站 Cookie 已清除', type: 'success' })
    trackEvent('setting:change', { key: 'bilibiliCookie', result: 'cleared' })
  }
  catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '清除 B 站 Cookie 失败')
    trackEvent('setting:change', { key: 'bilibiliCookie', result: 'clear-fail' })
  }
  finally {
    clearingCookie.value = false
  }
}

onMounted(() => {
  void refreshCookieStatus()
})
</script>

<template>
  <h2 class="setting-group-label" data-setting-group="media">
    播放与文件
  </h2>
  <section class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        :style="{ '--tile-color': 'var(--color-downloads)' }"
      >
        <el-icon><Folder /></el-icon>
      </span>
      <div class="row-text">
        <div class="row-title">
          默认下载目录
        </div>
        <div class="row-desc">
          回放与录制文件的保存位置
        </div>
      </div>
      <el-input
        :model-value="downloadDirectory"
        class="row-control"
        readonly
        placeholder="点击输入框选择目录"
        @click="setDownloadDirectory"
      />
      <div class="row-actions">
        <el-button
          :disabled="!downloadDirectory"
          @click="openDownloadDirectory"
        >
          打开目录
        </el-button>
        <el-button
          type="primary"
          @click="setDownloadDirectory"
        >
          选择
        </el-button>
      </div>
    </div>
  </section>

  <section class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        :style="{ '--tile-color': 'var(--color-lives)' }"
      >
        <el-icon><ChatDotRound /></el-icon>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          常驻最近弹幕
        </div>
        <div class="row-desc">
          关闭时每条弹幕显示 6 秒后消失；开启后，最新的几条会一直留在屏幕上，直到被新弹幕替换（直播与个人回放生效）。
        </div>
      </div>
      <div class="row-actions">
        <el-input-number
          :model-value="retainedCount"
          class="retention-stepper"
          :min="0"
          :max="MAX_DANMAKU_ITEMS"
          :precision="0"
          :value-on-clear="0"
          aria-label="常驻最近弹幕条数"
          @change="setRetainedCount"
        />
      </div>
    </div>
  </section>

  <section class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        :style="{ '--tile-color': 'var(--color-shows)' }"
      >
        <el-icon><VideoPlay /></el-icon>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          公演直播源
        </div>
        <div class="row-desc">
          {{ showLiveSource === 'bilibili'
            ? '优先使用 B 站官方直播间直播流；匹配不到或解析失败时自动回落 48 官方流'
            : '使用 48 官方直播流' }}
        </div>
      </div>
      <div class="source-actions">
        <el-radio-group
          :model-value="showLiveSource"
          @update:model-value="onPickShowLiveSource"
        >
          <el-radio-button value="pocket">
            48 官方
          </el-radio-button>
          <el-radio-button value="bilibili">
            B 站优先
          </el-radio-button>
        </el-radio-group>
      </div>
    </div>
  </section>

  <section class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        :style="{ '--tile-color': '#00a1d6' }"
      >
        <svg class="bili-glyph" viewBox="0 0 512 512" aria-hidden="true">
          <path :d="BILIBILI_GLYPH" />
        </svg>
      </span>
      <div class="row-text">
        <div class="row-title">
          B 站登录 Cookie
        </div>
        <div class="row-desc">
          用于 B 站直播源解析
        </div>
      </div>
      <el-input
        v-model="cookieInput"
        class="row-control cookie-input"
        type="password"
        show-password
        placeholder="粘贴 B 站 Cookie（需包含 SESSDATA）"
        autocomplete="off"
      />
      <div class="row-actions">
        <el-button
          :loading="loggingIn"
          @click="loginBilibiliCookie"
        >
          登录 B 站
        </el-button>
        <el-button
          :disabled="!cookieStatus?.configured"
          :loading="clearingCookie"
          @click="clearBilibiliCookie"
        >
          清除
        </el-button>
        <el-button
          type="primary"
          :loading="savingCookie"
          @click="saveBilibiliCookie"
        >
          保存
        </el-button>
      </div>
    </div>
    <div class="row-body">
      <div class="cookie-body-head">
        <div
          class="cookie-state"
          :class="cookieStatusClass"
        >
          <span class="state-dot" />
          <span class="state-label">{{ cookieStatusLabel }}</span>
          <span
            v-if="cookieValidation"
            class="cookie-validation"
            :class="`is-${cookieValidation.state}`"
          >{{ cookieValidation.state === 'valid' && cookieValidation.userName ? `已验证：${cookieValidation.userName}` : cookieValidation.message }}</span>
        </div>
        <el-button
          text
          size="small"
          :disabled="!cookieStatus?.configured"
          :loading="validatingCookie"
          @click="validateCookie"
        >
          验证有效性
        </el-button>
      </div>
      <p class="cookie-hint">
        推荐点击「登录 B 站」，在弹出窗口扫码登录后自动保存。也可手动粘贴：浏览器登录 live.bilibili.com 后按 F12 → Network → 刷新页面 → 点任一 live.bilibili.com 请求，在 Request Headers 里复制完整的 <code>Cookie:</code> value（需包含<code>SESSDATA</code>）。Cookie 仅在本机保存。
      </p>
    </div>
  </section>

  <section class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        :style="{ '--tile-color': 'var(--color-lives)' }"
      >
        <el-icon><Cpu /></el-icon>
      </span>
      <div class="row-text">
        <div class="row-title">
          FFmpeg 目录
        </div>
        <div class="row-desc">
          播放直播与录制下载依赖的程序
        </div>
      </div>
      <el-input
        :model-value="directory"
        class="row-control"
        readonly
        :placeholder="canDownload ? '未配置，可一键下载或手动选择' : '未配置，请安装系统 ffmpeg 或手动选择'"
        @click="chooseFfmpegDir"
      />
      <div class="row-actions">
        <el-button
          :disabled="!directory"
          @click="openDirectory"
        >
          打开目录
        </el-button>
        <el-button
          :disabled="busy"
          @click="chooseFfmpegDir"
        >
          选择
        </el-button>
        <el-button
          v-if="canDownload"
          type="primary"
          :disabled="busy || isSystem"
          :loading="downloading"
          @click="downloadFfmpeg"
        >
          {{ downloading ? '下载中' : '下载' }}
        </el-button>
      </div>
    </div>

    <div class="row-body">
      <div
        class="ffmpeg-state"
        :class="ffmpegStateClass"
      >
        <span class="state-dot" />
        <span class="state-label">{{ ffmpegStateLabel }}</span>
        <span
          v-if="status && (!status.ok || isSystem)"
          class="state-hint"
        >{{ copy.hint }}</span>
      </div>
      <el-progress
        v-if="downloading && downloadPercent !== null"
        class="ffmpeg-progress"
        :percentage="downloadPercent ?? 0"
        :stroke-width="8"
        :show-text="false"
      />
      <p
        v-if="downloading"
        class="ffmpeg-progress-label"
      >
        {{ downloadLabel }}
      </p>
      <p
        v-else-if="status && !status.ok"
        class="ffmpeg-fix-hint"
      >
        {{ canDownload ? '下一步：点击「下载」自动获取，或点击「选择」指定本机已有的 FFmpeg 目录。' : '下一步：通过系统包管理器安装 ffmpeg（如 sudo apt install ffmpeg），或点击「选择」指定已有目录。' }}
      </p>
    </div>
  </section>

  <section v-if="topmostSupported" class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        :style="{ '--tile-color': 'var(--color-shows)' }"
      >
        <el-icon><Position /></el-icon>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          播放窗置顶
        </div>
        <div class="row-desc">
          播放窗与其他窗口的前后层级；标题栏的图钉可单独调整当前窗
        </div>
      </div>
      <div class="topmost-actions">
        <el-radio-group
          :model-value="floatTopmost"
          @update:model-value="onPickFloatTopmost"
        >
          <el-radio-button value="always">
            始终置顶
          </el-radio-button>
          <el-radio-button value="playing">
            仅播放时
          </el-radio-button>
          <el-radio-button value="never">
            从不置顶
          </el-radio-button>
        </el-radio-group>
      </div>
    </div>
  </section>
</template>

<style scoped lang="scss">
/* 常驻弹幕步进器：沿用分段单选的胶囊底、主题描边与按压反馈，保留「减 / 数值 / 加」三段结构。 */
.retention-stepper {
  --stepper-height: 32px;
  --stepper-btn-width: 28px;

  width: 104px;
  height: var(--stepper-height);
  line-height: calc(var(--stepper-height) - 2px);
  border-radius: var(--radius-pill);
  background: transparent;

  /* 热区保持整高，视觉胶囊上下各收 1px，抵消实色底 + 完整描边的膨胀感。 */
  &::before {
    content: '';
    position: absolute;
    inset: 1px 0;
    z-index: 0;
    border-radius: inherit;
    background: var(--el-fill-color-blank);
    box-shadow: inset 0 0 0 1px var(--el-border-color);
    pointer-events: none;
    transition: box-shadow 0.16s ease;
  }

  &:hover::before {
    box-shadow: inset 0 0 0 1px var(--el-border-color-hover);
  }

  &:focus-within::before {
    box-shadow: inset 0 0 0 1px var(--el-color-primary);
  }

  :deep(.el-input) {
    position: relative;
    /* 必须在加减按钮（z-index: 1）之下，否则透明的输入容器会盖住两侧点击热区。 */
    z-index: 0;
    width: 100%;
    height: 100%;
    --el-input-height: var(--stepper-height);
  }

  :deep(.el-input__wrapper) {
    box-sizing: border-box;
    width: 100%;
    height: 100%;
    padding: 0 calc(var(--stepper-btn-width) + 6px);
    border-radius: inherit;
    background: transparent;
    box-shadow: none !important;
  }

  :deep(.el-input__inner) {
    height: 100%;
    font-size: 13px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 1;
    text-align: center;
    color: var(--el-text-color-primary);
  }

  :deep(.el-input-number__decrease),
  :deep(.el-input-number__increase) {
    top: 2px;
    bottom: 2px;
    width: var(--stepper-btn-width);
    height: auto;
    border: 0;
    border-radius: var(--radius-pill);
    background: transparent;
    font-size: 12px;
    color: var(--el-text-color-regular);
    transition:
      color 0.16s ease,
      background-color 0.16s ease,
      transform 0.1s ease;
  }

  :deep(.el-input-number__decrease) {
    left: 2px;
  }

  :deep(.el-input-number__increase) {
    right: 2px;
  }

  :deep(.el-input-number__decrease:not(.is-disabled):hover),
  :deep(.el-input-number__increase:not(.is-disabled):hover) {
    color: var(--el-text-color-primary);
    background: var(--el-fill-color);
  }

  :deep(.el-input-number__decrease:not(.is-disabled):active),
  :deep(.el-input-number__increase:not(.is-disabled):active) {
    color: #fff;
    background: var(--gradient-brand);
    transform: scale(0.92);
  }

  :deep(.el-input-number__decrease.is-disabled),
  :deep(.el-input-number__increase.is-disabled) {
    color: var(--el-text-color-placeholder);
    background: transparent;
    cursor: not-allowed;
  }
}

:global(html[data-density='compact'] .retention-stepper) {
  --stepper-height: 28px;
  --stepper-btn-width: 24px;
  width: 96px;
}

/* FFmpeg 状态：圆点 + 结论 + 原因，broken 态补一条可直接照做的修复提示。
   行的横向骨架由 setting-shared 提供 */
.ffmpeg-state,
.cookie-state {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 13px;
  color: var(--el-text-color-regular);
}

.ffmpeg-state .state-dot,
.cookie-state .state-dot {
  flex-shrink: 0;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--el-text-color-placeholder);
}

.ffmpeg-state.is-ready .state-dot,
.cookie-state.is-ready .state-dot {
  background: var(--el-color-success);
}

.ffmpeg-state.is-broken .state-dot,
.cookie-state.is-broken .state-dot {
  background: var(--el-color-danger);
}

.cookie-state.is-warning .state-dot {
  background: var(--el-color-warning);
}

.cookie-state.is-checking .state-dot {
  background: var(--el-text-color-placeholder);
}

/* Cookie 状态行：左侧状态 + 右侧验证按钮；验证结果作为补充文字接在状态后 */
.cookie-body-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.cookie-body-head .cookie-state {
  flex: 1;
  min-width: 0;
}

.cookie-validation {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.cookie-validation.is-valid {
  color: var(--el-color-success);
}

.cookie-validation.is-invalid {
  color: var(--el-color-danger);
}

.cookie-validation.is-error {
  color: var(--el-color-warning);
}

.source-actions {
  flex-shrink: 0;
  margin-left: auto;
  display: flex;
}

.cookie-input {
  cursor: text !important;
}

.cookie-hint {
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 1.7;
  color: var(--el-text-color-secondary);
}

.cookie-hint code {
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--el-fill-color-light);
  font-family: var(--font-mono, monospace);
}

.ffmpeg-state .state-hint {
  font-size: 12px;
  line-height: 1.7;
  color: var(--el-text-color-secondary);
}

.ffmpeg-progress {
  margin-top: 12px;
}

.ffmpeg-progress-label,
.ffmpeg-fix-hint {
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 1.7;
  color: var(--el-text-color-secondary);
}

.bili-glyph {
  width: 24px;
  height: 24px;
  fill: #fff;
  filter: drop-shadow(0 2px 3px rgba(0, 0, 0, 0.28));
}
</style>
