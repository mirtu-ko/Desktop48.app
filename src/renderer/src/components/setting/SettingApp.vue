<script setup lang="ts">
import type { useUpdater } from '@renderer/stores/use-updater'

import { FEEDBACK_CONTACT_MAX, FEEDBACK_CONTENT_MAX, FEEDBACK_COOLDOWN_MS } from '@common/feedback'
import { ChatDotRound, Close, Coin, Connection, Download, Refresh, Top } from '@element-plus/icons-vue'
import { useCacheCleanup } from '@renderer/composables/use-cache-cleanup'
import { trackEvent } from '@renderer/utils/umami'
import { previewReleaseNotes } from '@renderer/utils/update-notes'
import { DOWNLOAD_PAGE_URL, formatBytes, downloadSizeText as formatDownloadProgress } from '@renderer/utils/updater-view'
import { ElMessage } from 'element-plus'
import { computed, onActivated, onMounted, onUnmounted, ref, watch } from 'vue'

/**
 * 应用组：版本 / 自动更新、网络诊断、问题反馈、缓存占用。
 * 更新状态由主进程持有（stores/use-updater），本组件只映射成文案与按钮；
 * 诊断与反馈状态只在本组内用，随设置页 KeepAlive 存活。
 */
const props = defineProps<{ updater: ReturnType<typeof useUpdater> }>()

// composable 返回普通对象，内部 ref 不自动解包，解构到 setup 顶层
// description / action 由 utils/updater-view.ts 从状态推导
const { state, checking, version, check, retryDownload, install, description, action } = props.updater

// ===== 版本行 =====

/** available / ready 态切强调样式，区别于中性文案 */
const updaterDescClass = computed(() =>
  state.value.phase === 'available' || state.value.phase === 'ready' ? 'is-update' : '',
)

/** 候选版本：仅 available（需手动获取）时非空 */
const availableUpdate = computed(() =>
  state.value.phase === 'available' ? state.value.candidate : null,
)
/** 下载进度：仅 downloading 态非空 */
const downloadingUpdate = computed(() =>
  state.value.phase === 'downloading' ? state.value.download : null,
)
/** 已下载待安装：ready 态摊开更新内容，Windows 也看得到日志 */
const readyUpdate = computed(() =>
  state.value.phase === 'ready' ? state.value.candidate : null,
)

/** 版本对比行：有当前版本时报「vX → vY」，否则只报最新 */
const updateVersionLine = computed(() => {
  const next = availableUpdate.value
  if (!next)
    return ''
  return state.value.currentVersion
    ? `当前 v${state.value.currentVersion} → 最新 v${next.version}`
    : `最新版本 v${next.version}`
})

/** 更新说明预览：剥掉 markdown 后最多 4 行 */
const releaseNotesPreview = computed(() =>
  previewReleaseNotes((availableUpdate.value ?? readyUpdate.value)?.releaseNotes ?? ''),
)

/** 下载进度文字：已传 / 总量 · 速率 */
const downloadSizeText = computed(() => formatDownloadProgress(downloadingUpdate.value))

/** ready 态只在真有说明时才开提示块：没说明时描述行 + 「立即重启」已经够了 */
const readyNotes = computed(() =>
  readyUpdate.value !== null && releaseNotesPreview.value.lines.length > 0,
)

/** 下载进度百分比：进度条与文字共用 */
const updaterPercent = computed(() => Math.min(100, downloadingUpdate.value?.percent ?? 0))

/** 「重新检查」只在已经查过一次的阶段出现 */
const canRecheck = computed(() =>
  ['up-to-date', 'available', 'ready', 'error'].includes(state.value.phase),
)

/** 打开下载页：经 window.open 走主进程 setWindowOpenHandler，转交系统浏览器 */
function openReleasePage(url: string) {
  window.open(url, '_blank', 'noopener')
}

/** 主按钮动作：语义由 updater-view 决定，这里只分发 */
function runAction() {
  switch (action.value.kind) {
    case 'install':
      install()
      return
    case 'download':
      void retryDownload()
      return
    case 'open-page':
      trackEvent('update:open_page', { at: 'setting', version: state.value.candidate?.version ?? '' })
      openReleasePage(action.value.url ?? DOWNLOAD_PAGE_URL)
      return
    case 'check':
      void check()
  }
}

// ===== 网络诊断 =====
// 逐一探测核心服务域名（主进程对端 main/net/net-diagnose.ts），接口报错时供用户自助定位

const diagnosing = ref(false)
const diagnoseResults = ref<Array<{ label: string, url: string, status: number | null, ms: number, error?: string, detail?: string }>>([])
/** 诊断弹窗：点击即打开，出结果后原地替换 */
const diagnoseDialogVisible = ref(false)

/** 发起诊断：结果整体替换而非追加，重复点击看到的是最新一轮 */
async function handleDiagnose() {
  if (diagnosing.value)
    return
  diagnoseDialogVisible.value = true
  diagnosing.value = true
  try {
    diagnoseResults.value = await window.mainAPI.netDiagnose()
  }
  catch (e: any) {
    ElMessage.error(`网络诊断失败：${e?.message || '未知错误'}`)
  }
  finally {
    diagnosing.value = false
  }
}

/** 结论徽标：按状态码给出结论与语义色 */
function diagnoseVerdict(item: typeof diagnoseResults.value[number]): { label: string, type: 'success' | 'warning' | 'danger' | 'info' } {
  if (item.status === null)
    return { label: '不可达', type: 'danger' }
  if (item.status < 400)
    return { label: '正常', type: 'success' }
  if (item.status === 403)
    return { label: '拒绝访问', type: 'danger' }
  if (item.status < 500)
    return { label: `HTTP ${item.status}`, type: 'warning' }
  return { label: `HTTP ${item.status}`, type: 'danger' }
}

/** 补充说明：状态码对排查意味着什么 */
function diagnoseNote(item: typeof diagnoseResults.value[number]): string {
  if (item.status === null)
    return item.error || '连接失败'
  if (item.status === 403)
    return '服务端可达但拒绝访问：对比各身份行可区分地区策略与客户端身份限制'
  if (item.status >= 400 && item.status < 500)
    return '服务端可达（该状态码是探测路径的响应，不影响业务接口）'
  if (item.status >= 500)
    return '服务端异常，非本机网络问题'
  return ''
}

/** 复制结果：随应用版本输出，方便粘贴反馈 */
async function handleCopyDiagnose() {
  const lines = diagnoseResults.value.map((item) => {
    const verdict = diagnoseVerdict(item)
    const status = item.status === null ? '无响应' : `HTTP ${item.status}`
    const note = diagnoseNote(item)
    // detail 可能是 4xx/5xx 的响应体摘要，也可能是多来源目标的主备说明，不额外加前缀
    return `${item.label}（${item.url}）: ${status} · ${item.ms}ms · ${verdict.label}${note ? ` · ${note}` : ''}${item.error ? ` · ${item.error}` : ''}${item.detail ? ` · ${item.detail}` : ''}`
  })
  const text = [
    `应用版本: ${version.value}`,
    `诊断时间: ${new Date().toLocaleString()}`,
    ...lines,
  ].join('\n')
  await navigator.clipboard.writeText(text)
  ElMessage({ message: '诊断结果已复制，可粘贴发给开发者', type: 'success' })
}

// ===== 问题反馈 =====
// 报文采集与发送都在主进程（main/feedback.ts）：渲染层只提交用户输入，其余由主进程补齐。

/** 环境摘要与上报通道可用性；端点未配置时提交按钮禁用 */
const feedbackState = ref<Awaited<ReturnType<typeof window.mainAPI.feedbackMeta>> | null>(null)
/** 反馈弹窗：卡片只放入口，输入区在弹窗内，避免设置页被一块长表单撑开 */
const feedbackDialogVisible = ref(false)
const feedbackContent = ref('')
const feedbackContact = ref('')
const feedbackSubmitting = ref(false)

/**
 * 提交成功后的冷却：主进程持有真相（跨窗口、跨重载），这里只负责倒计时展示；
 * 冷却期禁用按钮，避免连点耗光服务端同 IP 10 分钟 3 条的额度。
 */
const feedbackCooldownUntil = ref(0)
/** 倒计时心跳：只在弹窗打开时运行，关窗即停 */
const feedbackNow = ref(Date.now())
let feedbackTicker: ReturnType<typeof setInterval> | null = null
const feedbackCooldownLeft = computed(() =>
  Math.max(0, Math.ceil((feedbackCooldownUntil.value - feedbackNow.value) / 1000)),
)

const feedbackReady = computed(() => feedbackState.value?.endpointReady ?? false)
/** 剩余可写字数：负数不展示，超长由主进程校验兜底 */
const feedbackRemaining = computed(() => FEEDBACK_CONTENT_MAX - feedbackContent.value.length)

/** 反馈回复页：提交后的答复在此公开可查，无需登录 */
const FEEDBACK_REPLY_URL = 'https://48.v2ing.com/feedback'

/** 打开回复页：同走 window.open → setWindowOpenHandler */
function openFeedbackReplies() {
  window.open(FEEDBACK_REPLY_URL, '_blank', 'noopener')
}

async function loadFeedbackMeta() {
  try {
    const state = await window.mainAPI.feedbackMeta()
    feedbackState.value = state
    // 主进程的时钟是唯一真相：页面重载后仍能接着上次的冷却继续倒计时
    feedbackCooldownUntil.value = Date.now() + state.cooldownRemainingMs
  }
  catch (error) {
    console.error('[feedback] 环境摘要读取失败:', error)
  }
}

/** 开窗时对齐冷却并启动心跳；关窗停表，避免常驻空转 */
watch(feedbackDialogVisible, (visible) => {
  if (!visible) {
    if (feedbackTicker) {
      clearInterval(feedbackTicker)
      feedbackTicker = null
    }
    return
  }
  feedbackNow.value = Date.now()
  feedbackTicker ??= setInterval(() => {
    feedbackNow.value = Date.now()
  }, 1000)
  void loadFeedbackMeta()
})

onUnmounted(() => {
  if (feedbackTicker) {
    clearInterval(feedbackTicker)
    feedbackTicker = null
  }
})

async function handleSubmitFeedback() {
  if (!feedbackContent.value.trim()) {
    ElMessage.warning('请先填写问题描述')
    return
  }
  feedbackSubmitting.value = true
  try {
    await window.mainAPI.submitFeedback({
      content: feedbackContent.value,
      contact: feedbackContact.value,
    })
    ElMessage({ message: '反馈已提交，感谢你的反馈', type: 'success' })
    feedbackCooldownUntil.value = Date.now() + FEEDBACK_COOLDOWN_MS
    feedbackContent.value = ''
    feedbackContact.value = ''
    feedbackDialogVisible.value = false
  }
  catch (error) {
    // 主进程的报错已按用户可读口径组织（校验失败 / 超时 / HTTP 状态码）
    ElMessage.error(error instanceof Error ? error.message : '提交失败，请稍后重试')
  }
  finally {
    feedbackSubmitting.value = false
  }
}

/** 父页挂载时调用：反馈入口可用性依赖主进程的环境摘要 */
defineExpose({ loadFeedbackMeta })

// ===== 缓存占用 =====

/** 缓存占用：onActivated 时刷新，避免切回来显示旧数字 */
const { loading: cacheLoading, clearing: cacheClearing, cacheText, limitText, otherText, refresh: refreshCache, clear: clearCacheStore } = useCacheCleanup()

onActivated(() => {
  void refreshCache()
})

// 无 keep-alive 时 onActivated 不触发，靠 onMounted 兜底；refresh 有并发守卫
onMounted(() => {
  void refreshCache()
})

/** 清理缓存：只清 Chromium 缓存，不动设置与登录态 */
async function clearCache() {
  const result = await clearCacheStore()
  if (!result) {
    trackEvent('cache:clear', { result: 'fail' })
    ElMessage.error('清理缓存失败，请稍后重试')
    return
  }
  // 上报可读档位而非原始字节，便于看出释放量级
  trackEvent('cache:clear', { result: 'ok', freed: formatBytes(result.freedBytes) })
  ElMessage({
    message: result.freedBytes > 0 ? `已清理 ${formatBytes(result.freedBytes)}` : '缓存已清理',
    type: 'success',
  })
}
</script>

<template>
  <h2 class="setting-group-label" data-setting-group="app">
    应用
  </h2>
  <section id="setting-update" class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        :style="{ '--tile-color': 'var(--color-albums)' }"
      >
        <el-icon><Refresh /></el-icon>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          版本
          <span v-if="version" class="row-version">v{{ version }}</span>
          <span v-if="availableUpdate" class="row-update-badge">有新版本</span>
        </div>
        <div class="row-desc" :class="updaterDescClass">
          {{ description }}
        </div>
      </div>
      <div class="row-actions">
        <el-button
          v-if="canRecheck"
          :disabled="checking"
          @click="check"
        >
          重新检查
        </el-button>
        <el-button
          type="primary"
          :disabled="action.disabled"
          :loading="action.loading"
          @click="runAction"
        >
          {{ action.label }}
        </el-button>
      </div>
    </div>

    <div v-if="availableUpdate || downloadingUpdate || readyNotes" class="row-body update-notice">
      <template v-if="availableUpdate">
        <div class="update-notice-head">
          <el-icon class="update-notice-icon">
            <Top />
          </el-icon>
          <span class="update-notice-title">发现新版本 v{{ availableUpdate.version }}</span>
          <span class="update-notice-versions">{{ updateVersionLine }}</span>
        </div>
        <ul v-if="releaseNotesPreview.lines.length" class="update-notes">
          <li
            v-for="(line, index) in releaseNotesPreview.lines"
            :key="index"
          >
            {{ line }}
          </li>
        </ul>
        <p v-if="releaseNotesPreview.truncated" class="update-notes-more">
          更多更新内容详见官网
        </p>
        <p class="update-notice-hint">
          暂不支持应用内更新，请点击「去下载」打开下载页，下载后手动安装。
        </p>
      </template>
      <template v-else-if="downloadingUpdate">
        <div class="update-notice-head">
          <el-icon class="update-notice-icon">
            <Download />
          </el-icon>
          <span class="update-notice-title">正在下载新版本</span>
          <span class="update-notice-versions">{{ updaterPercent.toFixed(0) }}%</span>
        </div>
        <el-progress
          class="update-progress"
          :percentage="updaterPercent"
          :stroke-width="8"
          :show-text="false"
        />
        <p class="update-notice-hint">
          {{ downloadSizeText }}，下载完成后需重启应用以完成更新。
        </p>
      </template>
      <template v-else-if="readyNotes">
        <div class="update-notice-head">
          <el-icon class="update-notice-icon">
            <Top />
          </el-icon>
          <span class="update-notice-title">本次更新内容</span>
          <span class="update-notice-versions">v{{ readyUpdate?.version }}</span>
        </div>
        <ul v-if="releaseNotesPreview.lines.length" class="update-notes">
          <li
            v-for="(line, index) in releaseNotesPreview.lines"
            :key="index"
          >
            {{ line }}
          </li>
        </ul>
        <p v-if="releaseNotesPreview.truncated" class="update-notes-more">
          更多更新内容详见官网
        </p>
        <p class="update-notice-hint">
          点「立即重启」完成安装，重启后即生效。
        </p>
      </template>
    </div>
  </section>

  <section class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        :style="{ '--tile-color': 'var(--color-shows)' }"
      >
        <el-icon><Connection /></el-icon>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          网络诊断
        </div>
        <div class="row-desc">
          检测核心服务域名与口袋客户端身份的连通情况；接口报错（如 HTTP 403）时可能影响使用
        </div>
      </div>
      <div class="row-actions">
        <el-button
          v-if="diagnoseResults.length"
          :disabled="diagnosing"
          @click="diagnoseDialogVisible = true"
        >
          查看结果
        </el-button>
        <el-button
          type="primary"
          :loading="diagnosing"
          @click="handleDiagnose"
        >
          开始诊断
        </el-button>
      </div>
    </div>
  </section>

  <section class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        :style="{ '--tile-color': 'var(--color-setting)' }"
      >
        <el-icon><ChatDotRound /></el-icon>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          问题反馈
        </div>
        <div class="row-desc">
          戳一下开发者 / 描述使用中遇到的问题 / 👍
        </div>
      </div>
      <div class="row-actions">
        <el-button
          type="primary"
          @click="feedbackDialogVisible = true"
        >
          反馈一下
        </el-button>
      </div>
    </div>
  </section>

  <section class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile"
        :style="{ '--tile-color': 'var(--color-downloads)' }"
      >
        <el-icon><Coin /></el-icon>
      </span>
      <div class="row-text">
        <div class="row-title">
          缓存占用
        </div>
        <div class="row-desc">
          图片与网页缓存
        </div>
      </div>
      <div class="cache-size">
        <span class="cache-size-value">{{ cacheText }}</span>
        <span
          v-if="limitText"
          class="cache-size-limit"
        >{{ limitText }}</span>
      </div>
      <div class="row-actions">
        <el-button
          type="primary"
          :loading="cacheClearing"
          :disabled="cacheLoading || cacheClearing"
          @click="clearCache"
        >
          清理缓存
        </el-button>
      </div>
    </div>

    <div
      v-if="otherText"
      class="row-body"
    >
      <p class="cache-note">
        {{ otherText }}
      </p>
    </div>
  </section>

  <el-dialog
    v-model="feedbackDialogVisible"
    title="问题反馈"
    class="detail-card-dialog detail-dialog"
    modal-class="detail-card-overlay"
    :show-close="false"
    align-center
    append-to-body
    :close-on-click-modal="false"
    :close-on-press-escape="!feedbackSubmitting"
  >
    <div class="detail-card">
      <div class="detail-pane">
        <div class="detail-pane-head">
          <span class="icon-tile" :style="{ '--tile-color': 'var(--color-setting)' }">
            <el-icon :size="16"><ChatDotRound /></el-icon>
          </span>
          <span class="detail-pane-title">问题反馈</span>
          <span class="detail-pane-sub">附带应用版本与运行平台</span>
        </div>

        <div class="detail-dialog-body detail-scroll">
          <div class="feedback-form">
            <p class="feedback-intro">
              提交时会附带应用版本、运行平台，便于定位问题。请勿填写账号密码或他人隐私信息。
            </p>
            <div class="feedback-content-field">
              <el-input
                v-model="feedbackContent"
                type="textarea"
                :rows="8"
                :maxlength="FEEDBACK_CONTENT_MAX"
                resize="none"
                placeholder="说点什么吧，比心~"
              />
              <div class="feedback-hint">
                还可输入 {{ feedbackRemaining }} 字
              </div>
            </div>
            <el-input
              v-model="feedbackContact"
              :maxlength="FEEDBACK_CONTACT_MAX"
              placeholder="联系方式（可选）"
            />
            <p v-if="!feedbackReady" class="feedback-warn">
              上报服务尚未配置，暂无法提交；请通过其它渠道联系开发者。
            </p>
          </div>
        </div>

        <div class="detail-dialog-actions is-split">
          <el-button @click="openFeedbackReplies">
            查看回复
          </el-button>
          <div class="detail-dialog-actions-group">
            <el-button
              :disabled="feedbackSubmitting"
              @click="feedbackDialogVisible = false"
            >
              取消
            </el-button>
            <el-button
              type="primary"
              :disabled="!feedbackReady || feedbackCooldownLeft > 0"
              :loading="feedbackSubmitting"
              @click="handleSubmitFeedback"
            >
              {{ feedbackCooldownLeft > 0 ? `${feedbackCooldownLeft} 秒后可提交` : '提交' }}
            </el-button>
          </div>
        </div>
      </div>

      <button
        class="detail-close"
        title="关闭"
        :disabled="feedbackSubmitting"
        @click="feedbackDialogVisible = false"
      >
        <el-icon :size="15">
          <Close />
        </el-icon>
      </button>
    </div>
  </el-dialog>

  <el-dialog
    v-model="diagnoseDialogVisible"
    title="网络诊断结果"
    class="detail-card-dialog detail-dialog"
    modal-class="detail-card-overlay"
    :show-close="false"
    align-center
    append-to-body
  >
    <div class="detail-card">
      <div class="detail-pane">
        <div class="detail-pane-head">
          <span class="icon-tile" :style="{ '--tile-color': 'var(--color-shows)' }">
            <el-icon :size="16"><Connection /></el-icon>
          </span>
          <span class="detail-pane-title">网络诊断结果</span>
          <span v-if="diagnoseResults.length" class="detail-pane-sub">
            {{ diagnoseResults.length }} 个目标
          </span>
        </div>

        <div class="detail-dialog-body detail-scroll">
          <p v-if="diagnosing" class="detail-dialog-state" role="status">
            正在检测核心服务域名与口袋客户端身份…
          </p>
          <template v-else-if="diagnoseResults.length">
            <p class="diagnose-summary">
              结果仅供参考：HTTP 403 表示服务端可达但拒绝访问，需结合各身份行区分地区策略与客户端限制。
            </p>
            <div class="diagnose-grid">
              <div
                v-for="item in diagnoseResults"
                :key="`${item.label}|${item.url}`"
                class="diagnose-item"
              >
                <div class="diagnose-head">
                  <span class="diagnose-label">{{ item.label }}</span>
                  <el-tag
                    size="small"
                    :type="diagnoseVerdict(item).type"
                  >
                    {{ diagnoseVerdict(item).label }}
                  </el-tag>
                </div>
                <div class="diagnose-detail">
                  {{ item.status === null ? '无响应' : `HTTP ${item.status}` }} · {{ item.ms }}ms
                  <span
                    v-if="diagnoseNote(item)"
                    class="diagnose-note"
                  >{{ diagnoseNote(item) }}</span>
                  <span
                    v-if="item.detail"
                    class="diagnose-note diagnose-note--body"
                  >{{ item.detail }}</span>
                </div>
              </div>
            </div>
          </template>
          <p v-else class="detail-dialog-note">
            诊断未返回结果，请点击「重新诊断」重试
          </p>
        </div>

        <div class="detail-dialog-actions is-split">
          <el-button
            :disabled="!diagnoseResults.length || diagnosing"
            @click="handleCopyDiagnose"
          >
            复制结果
          </el-button>
          <div class="detail-dialog-actions-group">
            <el-button
              :disabled="diagnosing"
              @click="handleDiagnose"
            >
              重新诊断
            </el-button>
            <el-button
              type="primary"
              @click="diagnoseDialogVisible = false"
            >
              关闭
            </el-button>
          </div>
        </div>
      </div>

      <button class="detail-close" title="关闭" @click="diagnoseDialogVisible = false">
        <el-icon :size="15">
          <Close />
        </el-icon>
      </button>
    </div>
  </el-dialog>
</template>

<style scoped lang="scss">
.diagnose-summary {
  margin: 0 0 12px;
  font-size: 12px;
  line-height: 1.7;
  color: var(--el-text-color-secondary);
}

/* 诊断结果网格：两列，窄窗单列 */
.diagnose-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 8px 12px;
}

.diagnose-item {
  padding: 10px 12px;
  border: 1px solid var(--el-border-color-extra-light);
  border-radius: var(--radius-md);
}

.diagnose-item .diagnose-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.diagnose-item .diagnose-label {
  font-size: 13px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.diagnose-item .diagnose-detail {
  margin-top: 4px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--el-text-color-secondary);
  font-variant-numeric: tabular-nums;
}

.diagnose-item .diagnose-note {
  display: block;
}

/* 响应体摘要：颜色比说明再低一档，长串允许折行 */
.diagnose-item .diagnose-note--body {
  margin-top: 2px;
  color: var(--el-text-color-placeholder);
  word-break: break-all;
}

/* 弹窗头部图标磁贴已改到 .detail-pane-head，旧骨架不再使用 */
.feedback-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

/* 字数提示提到右下角，底部留内边距避免遮住末行 */
.feedback-content-field {
  position: relative;
}

.feedback-content-field :deep(.el-textarea__inner) {
  padding-bottom: 28px;
}

.feedback-intro {
  margin: 0;
  font-size: 12px;
  line-height: 1.7;
  color: var(--el-text-color-secondary);
}

.feedback-hint {
  position: absolute;
  right: 10px;
  bottom: 6px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--el-text-color-secondary);
  /* 不拦截点击：浮层下方的区域仍可直接聚焦输入框 */
  pointer-events: none;
}

.feedback-warn {
  margin: 0;
  font-size: 12px;
  line-height: 1.7;
  color: var(--el-color-warning);
}

/* 新版本提示块：available 态摊开版本对比与说明，downloading 态显示进度 */
.update-notice {
  padding: 12px 14px;
  border: 1px solid color-mix(in srgb, var(--el-color-warning) 35%, transparent);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--el-color-warning) 8%, transparent);
}

.update-notice-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.update-notice-icon {
  flex-shrink: 0;
  font-size: 16px;
  color: var(--el-color-warning);
}

.update-notice-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.update-notice-versions {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  font-variant-numeric: tabular-nums;
}

/* 更新说明：剥掉 markdown 的纯文本行，告警色圆点 */
.update-notes {
  margin: 8px 0 0;
  padding: 0;
  list-style: none;

  li {
    position: relative;
    padding-left: 12px;
    font-size: 12px;
    line-height: 1.7;
    color: var(--el-text-color-regular);
    word-break: break-word;

    &::before {
      content: '';
      position: absolute;
      left: 0;
      top: 0.72em;
      width: 4px;
      height: 4px;
      border-radius: 50%;
      background: var(--el-color-warning);
    }
  }
}

.update-notes-more {
  margin: 4px 0 0;
  font-size: 11px;
  color: var(--el-text-color-placeholder);
}

.update-notice-hint {
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 1.7;
  color: var(--el-text-color-secondary);
}

.update-progress {
  margin-top: 10px;
}

/* 数字右对齐等宽便于比对，字重低于标题 */
.cache-size {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
  flex-shrink: 0;
  margin-left: auto;
}

.cache-size .cache-size-value {
  font-size: 13px;
  font-weight: 400;
  line-height: 1.4;
  font-variant-numeric: tabular-nums;
  color: var(--el-text-color-primary);
}

.cache-size .cache-size-limit {
  font-size: 11px;
  color: var(--el-text-color-secondary);
}

/* 按钮行正常靠右，无需 auto 外边距 */
.setting-row .cache-size + .row-actions {
  margin-left: 14px;
}

.cache-note {
  margin: 0;
  font-size: 12px;
  line-height: 1.7;
  color: var(--el-text-color-secondary);
}
</style>
