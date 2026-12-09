<script setup lang="ts">
import type { usePocketAccount } from '@renderer/composables/use-pocket-account'
import type { InputInstance } from 'element-plus'
import { POCKET_CLIENT_LABEL } from '@common/pocket-client-profile'
import { Close, Lock, User, WarningFilled } from '@element-plus/icons-vue'
import { pocketAuthState } from '@renderer/stores/pocket-auth'
import Tools from '@renderer/utils/tools'
import { ElMessage } from 'element-plus'
import { computed, onBeforeUnmount, ref } from 'vue'

/**
 * 账号组：口袋48账号卡 + 登录弹窗 + 登录状态验证弹窗。
 * 全部逻辑在 use-pocket-account；本组件只做模板接线，并把「签到」「拉取关注」交回父页
 * （涉及其他域的状态）。
 *
 * ⚠️ composable 返回普通对象，内部 ref 在模板里不会自动解包：一律解构到 setup 顶层，
 * 否则漏写 `.value` 会渲染成 [object Object] / 布尔位恒真。
 */
const props = defineProps<{
  account: ReturnType<typeof usePocketAccount>
  checkingIn: boolean
  followSyncing: boolean
}>()

const emit = defineEmits<{
  checkIn: []
  syncFollow: []
}>()

const auth = pocketAuthState

/** 登录身份固定为口袋48 客户端，只在弹窗副标题里说明 */
const clientLabel = POCKET_CLIENT_LABEL

const {
  avatarUrl,
  rowTitle,
  accountDialogVisible,
  linkedAccounts,
  loadingAccounts,
  accountListError,
  switchingUserId,
  openAccountDialog,
  loadAccounts,
  selectLinkedAccount,
  loginDialogVisible,
  loginTab,
  areaOptions,
  smsForm,
  passwordForm,
  tokenForm,
  siguaForm,
  smsSendable,
  smsLoginable,
  passwordLoginable,
  tokenLoginable,
  captchaPending,
  openLoginDialog,
  sendCode,
  submitSmsLogin,
  submitPasswordLogin,
  submitSiguaLogin,
  submitTokenLogin,
  confirmLogout,
  verifying,
  verifyDialogVisible,
  verifyResult,
  verifyFailed,
  verifyFailedMessage,
  savedDays,
  verifyLogin,
  reloginFromVerify,
} = props.account

/** 发言闸门的短标签（长文案走 speak.message） */
const SPEAK_LABELS: Record<string, string> = {
  realname: '未实名',
  muted: '已禁言',
  profile: '待完善',
  teen: '青少年模式',
}

/** 发言状态行的右侧文案：能发就是「正常」，否则用具体原因；状态未知不能冒充正常 */
function speakLabel(speak: { allowed: boolean, reason: string, commentStatus: number }): string {
  if (!speak.allowed)
    return SPEAK_LABELS[speak.reason] || '不可发言'
  return speak.commentStatus === -1 ? '未知' : '正常'
}

/** 验证成功时的资料快照：模板据此收窄非空，避免满屏非空断言 */
const verifiedInfo = computed(() => (verifyResult.value?.valid ? verifyResult.value : null))

/**
 * 实名认证行三态。`verification` 与「能不能发言」无关：发言闸门只看 commentStatus
 * （99 = 放行，此时不读 verification），verification 仅用于 44 分支区分「未实名」与「真禁言」。
 * 未实名账号服务端不下发该字段，拿不到只能报「未返回」，真正限制以 commentStatus 为准。
 */
const realnameState = computed(() => {
  const info = verifiedInfo.value
  if (!info)
    return { label: '', desc: '', cls: '' }
  if (info.verified)
    return { label: '已实名', desc: '发翻牌需实名认证', cls: 'is-ok' }
  // 未实名是硬限制：Android 的 /memberflipcard/ask 路由拦截器直接看 verification，
  // 连提问页都进不去；评论/弹幕另由 commentStatus 决定
  return { label: '未实名', desc: '发翻牌需实名认证', cls: 'is-bad' }
})

/** 发言状态行：状态未知或仅因未实名受官方端限制时用中性色；真正禁言 / 缺资料才标红 */
const speakState = computed(() => {
  const speak = verifiedInfo.value?.speak
  if (!speak)
    return { label: '', desc: '', cls: '' }
  if (!speak.allowed) {
    if (speak.reason === 'realname')
      return { label: speakLabel(speak), desc: '此应用暂不拦房间消息 / 弹幕，但口袋48 App需实名才能发！', cls: 'is-muted' }
    return { label: speakLabel(speak), desc: speak.message, cls: 'is-bad' }
  }
  if (speak.commentStatus === -1)
    return { label: '未知', desc: '服务端未返回发言状态，提交时以服务端返回为准', cls: 'is-muted' }
  return { label: '正常', desc: '房间消息 / 直播弹幕', cls: 'is-ok' }
})

/** 短信登录手机号输入框：弹窗打开后自动聚焦，省一次点击 */
const smsMobileRef = ref<InputInstance>()

/** 统计数字：千分位 */
function formatCount(value: string): string {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed.toLocaleString('zh-CN') : value
}

function focusSmsMobile() {
  smsMobileRef.value?.focus()
}

/**
 * 密码登录入口默认隐藏：连续点击登录框标题图标 5 次（每次间隔不超过 2.5s）才出现。
 * 密码链路冷门且易被误用，默认不占 Tab 位置；解锁状态只在本次运行内有效，不落盘。
 */
const passwordTabVisible = ref(false)
const PASSWORD_TAB_CLICKS = 5
const PASSWORD_TAB_CLICK_WINDOW = 2500
let passwordTabClicks = 0
let passwordTabClickTimer: ReturnType<typeof setTimeout> | null = null

function resetPasswordTabClicks() {
  passwordTabClicks = 0
  if (passwordTabClickTimer) {
    clearTimeout(passwordTabClickTimer)
    passwordTabClickTimer = null
  }
}

/** 超过间隔窗口即视为「不连续」，重新计数 */
function handlePasswordTabTrigger() {
  if (passwordTabVisible.value)
    return

  passwordTabClicks += 1
  if (passwordTabClickTimer)
    clearTimeout(passwordTabClickTimer)
  passwordTabClickTimer = setTimeout(resetPasswordTabClicks, PASSWORD_TAB_CLICK_WINDOW)

  if (passwordTabClicks < PASSWORD_TAB_CLICKS)
    return

  resetPasswordTabClicks()
  passwordTabVisible.value = true
  ElMessage.success('已显示密码登录')
}

onBeforeUnmount(resetPasswordTabClicks)
</script>

<template>
  <h2 class="setting-group-label" data-setting-group="account">
    账号
  </h2>
  <section class="setting-card glass-card">
    <div class="setting-row">
      <span
        class="row-icon icon-tile auth-avatar"
        :class="{ 'is-clickable': auth.loggedIn, 'is-verifying': verifying, 'has-avatar': !!avatarUrl }"
        :style="{ '--tile-color': 'var(--brand-primary)' }"
        :title="auth.loggedIn ? (verifying ? '正在验证登录…' : '点击查看登录状态与账号资料') : ''"
        @click="auth.loggedIn ? verifyLogin() : undefined"
      >
        <img
          v-if="auth.loggedIn && avatarUrl"
          :src="avatarUrl"
          alt="账号头像"
        >
        <el-icon v-else>
          <User />
        </el-icon>
      </span>
      <div class="row-text row-text--fluid">
        <div class="row-title">
          {{ rowTitle }}
        </div>
        <div class="row-desc">
          <template v-if="auth.loggedIn">
            账号<template v-if="auth.mobileMasked">
              （{{ auth.mobileMasked }}）
            </template>
          </template>
          <template v-else>
            登录后可在直播页实时查看口袋互动消息
          </template>
        </div>
      </div>
      <div class="row-actions">
        <template v-if="auth.loggedIn">
          <el-tag
            v-if="auth.plainFallback"
            type="warning"
            size="small"
            class="auth-fallback-tag"
          >
            明文存储
          </el-tag>
          <el-button
            :loading="checkingIn"
            @click="emit('checkIn')"
          >
            签到
          </el-button>
          <el-button @click="openAccountDialog">
            切换账号
          </el-button>
          <el-button
            type="danger"
            plain
            @click="confirmLogout"
          >
            退出登录
          </el-button>
        </template>
        <el-button
          v-else
          type="primary"
          @click="openLoginDialog"
        >
          登录
        </el-button>
      </div>
    </div>
  </section>

  <el-dialog
    v-model="accountDialogVisible"
    title="切换口袋48账号"
    class="detail-card-dialog detail-dialog account-switch-dialog"
    modal-class="detail-card-overlay"
    :show-close="false"
    align-center
    append-to-body
    :close-on-click-modal="!switchingUserId"
    :close-on-press-escape="!switchingUserId"
  >
    <div class="detail-card">
      <div class="detail-pane">
        <div class="detail-pane-head">
          <span class="detail-pane-title">切换口袋48账号</span>
          <span v-if="linkedAccounts.accounts.length" class="detail-pane-sub">
            {{ linkedAccounts.accounts.length }} 个已绑定
          </span>
        </div>

        <div class="detail-dialog-body detail-scroll">
          <p v-if="loadingAccounts" class="detail-dialog-state" role="status">
            正在读取账号…
          </p>
          <div v-else-if="accountListError" class="detail-dialog-state is-error" role="alert">
            <span>{{ accountListError }}</span>
            <el-button size="small" @click="loadAccounts">
              重试
            </el-button>
          </div>
          <template v-else>
            <ul v-if="linkedAccounts.accounts.length" class="account-switch-list">
              <li v-for="item in linkedAccounts.accounts" :key="item.userId" class="account-switch-row">
                <el-avatar :size="34" :src="Tools.sourceUrl(item.avatar) || undefined">
                  <el-icon><User /></el-icon>
                </el-avatar>
                <div class="account-switch-profile">
                  <strong>{{ item.nickname || `口袋用户 ${item.userId}` }}</strong>
                  <span>{{ item.isPrimary ? '主号' : '小号' }}</span>
                </div>
                <el-tag v-if="item.userId === linkedAccounts.activeUserId" type="success" size="small">
                  当前账号
                </el-tag>
                <el-button
                  v-else
                  size="small"
                  :loading="switchingUserId === item.userId"
                  :disabled="!!switchingUserId"
                  :aria-label="`切换到 ${item.nickname || item.userId}`"
                  @click="selectLinkedAccount(item.userId)"
                >
                  切换
                </el-button>
              </li>
            </ul>
            <p v-if="linkedAccounts.accounts.length < 2" class="detail-dialog-note">
              当前没有可切换的已绑定账号。
            </p>
          </template>
        </div>
      </div>

      <button
        class="detail-close"
        title="关闭"
        :disabled="!!switchingUserId"
        @click="accountDialogVisible = false"
      >
        <el-icon :size="15">
          <Close />
        </el-icon>
      </button>
    </div>
  </el-dialog>

  <el-dialog
    v-model="loginDialogVisible"
    title="登录口袋48账号"
    class="detail-card-dialog detail-dialog login-dialog"
    modal-class="detail-card-overlay"
    :show-close="false"
    :close-on-click-modal="false"
    align-center
    append-to-body
    @opened="focusSmsMobile"
  >
    <div class="detail-card">
      <div class="detail-pane">
        <div class="detail-pane-head">
          <span
            class="icon-tile login-head-icon"
            :style="{ '--tile-color': 'var(--brand-primary)' }"
            @click="handlePasswordTabTrigger"
          >
            <el-icon :size="16"><Lock /></el-icon>
          </span>
          <span class="detail-pane-title">登录口袋48账号</span>
          <span class="detail-pane-sub">{{ clientLabel }} 客户端身份</span>
        </div>

        <div class="detail-dialog-body detail-scroll">
          <el-tabs
            v-model="loginTab"
            class="login-tabs"
          >
            <el-tab-pane
              label="短信验证码"
              name="sms"
            >
              <div class="login-form">
                <div class="login-mobile-row">
                  <el-select
                    v-model="smsForm.area"
                    class="login-area"
                    :disabled="smsForm.loggingIn || smsForm.areaLocked"
                  >
                    <el-option
                      v-for="area in areaOptions"
                      :key="area.value"
                      :label="area.label"
                      :value="area.value"
                    />
                  </el-select>
                  <el-input
                    ref="smsMobileRef"
                    v-model="smsForm.mobile"
                    class="login-mobile"
                    placeholder="手机号"
                    :maxlength="smsForm.area === '86' ? 11 : 15"
                    :disabled="smsForm.loggingIn"
                  />
                </div>
                <div
                  v-if="smsForm.captcha"
                  class="login-captcha"
                >
                  <div class="captcha-question">
                    <el-icon><WarningFilled /></el-icon>
                    {{ smsForm.captcha.question }}
                  </div>
                  <el-radio-group
                    v-model="smsForm.captcha.answer"
                    class="captcha-options"
                  >
                    <el-radio
                      v-for="option in smsForm.captcha.options"
                      :key="option"
                      :value="option"
                    >
                      {{ option }}
                    </el-radio>
                  </el-radio-group>
                </div>
                <div class="login-code-row">
                  <el-input
                    v-model="smsForm.code"
                    placeholder="验证码"
                    maxlength="8"
                    :disabled="smsForm.loggingIn"
                    @keyup.enter="smsLoginable && submitSmsLogin()"
                  />
                  <el-button
                    class="login-code-btn"
                    :disabled="!smsSendable || smsForm.countdown > 0 || captchaPending"
                    :loading="smsForm.sending"
                    @click="sendCode"
                  >
                    {{ smsForm.countdown > 0 ? `${smsForm.countdown}s` : (smsForm.captcha ? '重新发送' : '发送验证码') }}
                  </el-button>
                </div>
                <el-button
                  type="primary"
                  class="login-submit"
                  :disabled="!smsLoginable"
                  :loading="smsForm.loggingIn"
                  @click="submitSmsLogin"
                >
                  登录
                </el-button>
              </div>
            </el-tab-pane>
            <el-tab-pane
              v-if="passwordTabVisible"
              label="密码登录"
              name="password"
            >
              <div class="login-form">
                <el-input
                  v-model="passwordForm.mobile"
                  placeholder="手机号（大陆 11 位）"
                  maxlength="11"
                  autocomplete="username"
                  :disabled="passwordForm.loggingIn"
                  @keyup.enter="passwordLoginable && submitPasswordLogin()"
                />
                <el-input
                  v-model="passwordForm.password"
                  type="password"
                  show-password
                  placeholder="登录密码"
                  autocomplete="current-password"
                  :disabled="passwordForm.loggingIn"
                  @keyup.enter="passwordLoginable && submitPasswordLogin()"
                />
                <el-button
                  type="primary"
                  class="login-submit"
                  :disabled="!passwordLoginable"
                  :loading="passwordForm.loggingIn"
                  @click="submitPasswordLogin"
                >
                  登录
                </el-button>
                <p class="login-password-tip">
                  密码按官方客户端同款 AES 加密后提交，不会保存在本机。
                </p>
              </div>
            </el-tab-pane>
            <el-tab-pane
              label="丝瓜账号"
              name="sigua"
            >
              <div class="login-form login-sigua">
                <div class="login-sigua-copy">
                  <p class="login-sigua-title">
                    使用 SNH48 丝瓜账号登录
                  </p>
                  <p class="login-sigua-desc">
                    点击下方按钮打开官方授权页，登录成功后会自动返回。账号密码只在官方页面中输入，本应用不会保存。
                  </p>
                </div>
                <el-button
                  type="primary"
                  class="login-submit"
                  :loading="siguaForm.loggingIn"
                  @click="submitSiguaLogin"
                >
                  打开丝瓜登录
                </el-button>
                <p class="login-password-tip">
                  授权 code 一次性使用，仅用于换取口袋 token。
                </p>
              </div>
            </el-tab-pane>
            <el-tab-pane
              label="Token 粘贴"
              name="token"
            >
              <div class="login-form">
                <el-input
                  v-model="tokenForm.token"
                  type="textarea"
                  :rows="6"
                  placeholder="粘贴口袋48 token（抓包或从其他工具获取）"
                  class="login-token-input"
                />
                <el-input
                  v-model="tokenForm.mobile"
                  placeholder="手机号（选填，用于下次登录预填）"
                  maxlength="15"
                />
                <el-button
                  type="primary"
                  class="login-submit"
                  :disabled="!tokenLoginable"
                  :loading="tokenForm.loggingIn"
                  @click="submitTokenLogin"
                >
                  登录
                </el-button>
              </div>
            </el-tab-pane>
          </el-tabs>

          <div class="login-hint">
            <el-icon class="login-hint-icon">
              <Lock />
            </el-icon>
            <p>
              凭证仅保存在本机（safeStorage 加密），不会上传。凭证由服务端掌控有效性，失效需重新登录。
            </p>
          </div>
        </div>
      </div>

      <button class="detail-close" title="关闭" @click="loginDialogVisible = false">
        <el-icon :size="15">
          <Close />
        </el-icon>
      </button>
    </div>
  </el-dialog>

  <el-dialog
    v-model="verifyDialogVisible"
    :title="verifyFailed ? '登录状态异常' : '登录状态'"
    class="detail-card-dialog detail-dialog verify-dialog"
    modal-class="detail-card-overlay"
    :show-close="false"
    align-center
    append-to-body
  >
    <div class="detail-card">
      <div class="detail-pane">
        <div class="detail-pane-head">
          <span class="detail-pane-title">{{ verifyFailed ? '登录状态异常' : '登录状态' }}</span>
          <span class="detail-pane-sub">口袋48服务端校验</span>
        </div>

        <div class="detail-dialog-body detail-scroll">
          <div v-if="verifying" class="verify-loading">
            <span class="verify-spinner" />
            <span>正在向口袋48服务端校验登录状态…</span>
          </div>

          <div v-else-if="verifyFailed" class="verify-fail">
            <el-icon class="verify-fail-icon">
              <WarningFilled />
            </el-icon>
            <p class="verify-fail-message">
              {{ verifyFailedMessage }}
            </p>
            <p class="verify-fail-hint">
              可立即重新登录；若是网络不通，恢复后重试即可。
            </p>
          </div>

          <div v-else-if="verifiedInfo" class="verify-card">
            <div class="verify-head">
              <span class="verify-avatar" :class="{ 'has-avatar': !!avatarUrl }">
                <img v-if="avatarUrl" :src="avatarUrl" alt="账号头像">
                <el-icon v-else>
                  <User />
                </el-icon>
              </span>
              <div class="verify-idblock">
                <div class="verify-nick">
                  {{ verifiedInfo!.nickname || auth.nickname || '口袋48用户' }}
                  <span v-if="verifiedInfo!.level" class="verify-level">Lv.{{ verifiedInfo!.level }}</span>
                </div>
                <div class="verify-uid">
                  ID {{ verifiedInfo!.userId || '—' }}
                </div>
              </div>
            </div>

            <p v-if="verifiedInfo!.signature" class="verify-signature">
              「{{ verifiedInfo!.signature }}」
            </p>

            <div class="verify-stats">
              <div class="verify-stat">
                <div class="stat-value">
                  {{ verifiedInfo!.moneyOk ? formatCount(String(verifiedInfo!.moneyTotal)) : '—' }}
                </div>
                <div class="stat-label">
                  鸡腿
                </div>
              </div>
              <div class="verify-stat">
                <div class="stat-value">
                  {{ verifiedInfo!.support ? formatCount(verifiedInfo!.support) : '—' }}
                </div>
                <div class="stat-label">
                  鸡翅
                </div>
              </div>
              <div v-if="verifiedInfo!.fans" class="verify-stat">
                <div class="stat-value">
                  {{ formatCount(verifiedInfo!.fans) }}
                </div>
                <div class="stat-label">
                  粉丝
                </div>
              </div>
              <div v-if="verifiedInfo!.likes" class="verify-stat">
                <div class="stat-value">
                  {{ formatCount(verifiedInfo!.likes) }}
                </div>
                <div class="stat-label">
                  获赞
                </div>
              </div>
            </div>

            <div class="verify-links">
              <div class="verify-link">
                <span class="verify-link-name">实名认证</span>
                <span class="verify-link-desc">{{ realnameState.desc }}</span>
                <span class="verify-link-state" :class="realnameState.cls">
                  {{ realnameState.label }}
                </span>
              </div>
              <div class="verify-link">
                <span class="verify-link-name">发言状态</span>
                <span class="verify-link-desc">{{ speakState.desc }}</span>
                <span class="verify-link-state" :class="speakState.cls">
                  {{ speakState.label }}
                </span>
              </div>
            </div>

            <div class="verify-local">
              登录凭证：{{ auth.plainFallback ? '明文保存（保存时系统无加密能力）' : '本机安全加密保存' }}<template v-if="savedDays > 0">
                ，已保存 {{ savedDays }} 天
              </template>
            </div>
          </div>
        </div>

        <div class="detail-dialog-actions is-split">
          <el-button
            v-if="verifiedInfo"
            :loading="followSyncing"
            @click="emit('syncFollow')"
          >
            拉取关注
          </el-button>
          <div class="detail-dialog-actions-group">
            <el-button @click="verifyDialogVisible = false">
              关闭
            </el-button>
            <el-button
              v-if="verifyFailed"
              type="primary"
              @click="reloginFromVerify"
            >
              重新登录
            </el-button>
          </div>
        </div>
      </div>

      <button class="detail-close" title="关闭" @click="verifyDialogVisible = false">
        <el-icon :size="15">
          <Close />
        </el-icon>
      </button>
    </div>
  </el-dialog>
</template>

<style scoped lang="scss">
.account-switch-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.account-switch-row {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 62px;
  border-bottom: 1px solid var(--el-border-color-lighter);

  &:last-child {
    border-bottom: 0;
  }
}

.account-switch-profile {
  display: grid;
  gap: 3px;
  flex: 1;
  min-width: 0;

  strong {
    overflow-wrap: anywhere;
  }

  span {
    font-size: 12px;
    color: var(--el-text-color-secondary);
  }
}

/* 品牌渐变主按钮已全局统一，见 app.scss */

/* ===== 口袋48登录弹窗 ===== */
/* 标题图标：连点 5 次解锁密码登录；默认不可选中，避免误触拖动 */
.login-head-icon {
  cursor: pointer;
  user-select: none;
}

/* 登录方式 Tab：等宽平分弹窗宽度，视觉重心稳定 */
.login-tabs {
  :deep(.el-tabs__nav) {
    display: flex;
    width: 100%;
  }

  :deep(.el-tabs__item) {
    flex: 1;
    justify-content: center;
    font-size: 14px;
    text-align: center;
  }

  :deep(.el-tabs__nav-wrap::after) {
    background-color: var(--el-border-color-lighter);
  }
}

.login-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding-top: 6px;
}

/* 问答题卡片：服务端反爬（2001），题目 + 单选作答 */
.login-captcha {
  padding: 10px 12px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--brand-primary) 4%, transparent);

  .captcha-question {
    display: flex;
    gap: 6px;
    align-items: center;
    margin-bottom: 6px;
    font-size: 13px;
    color: var(--el-text-color-primary);

    .el-icon {
      flex: none;
      font-size: 15px;
      color: var(--el-color-warning);
    }
  }

  .captcha-options {
    display: flex;
    flex-wrap: wrap;
    column-gap: 14px;
  }
}

.login-mobile-row {
  display: flex;
  gap: 8px;

  .login-area {
    flex: 0 0 150px;
  }

  .login-mobile {
    flex: 1;
  }
}

.login-code-row {
  display: flex;
  gap: 8px;

  .login-code-btn {
    flex-shrink: 0;
    /* 固定最小宽度避免 60s 倒计时数字宽度抖动 */
    min-width: 108px;
  }
}

.login-submit {
  width: 100%;
  height: 38px;
  margin-top: 2px;
  font-size: 14px;
  font-weight: 500;
}

.login-password-tip {
  margin: -6px 0 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--el-text-color-secondary);
}

.login-sigua-copy {
  padding: 14px 16px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--brand-primary) 4%, transparent);
}

.login-sigua-title {
  margin: 0 0 6px;
  font-size: 14px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.login-sigua-desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--el-text-color-secondary);
}

.login-token-input {
  :deep(.el-textarea__inner) {
    font-family: var(--el-font-family, monospace);
    font-size: 12px;
    word-break: break-all;
  }
}

.login-hint {
  display: flex;
  gap: 6px;
  align-items: flex-start;
  margin-top: 8px;
  padding-top: 12px;
  border-top: 1px dashed var(--el-border-color-lighter);
  font-size: 12px;
  line-height: 1.5;
  color: var(--el-text-color-secondary);

  p {
    margin: 0;
  }

  .login-hint-icon {
    flex: none;
    margin-top: 2px;
    font-size: 13px;
    color: var(--el-text-color-placeholder);
  }
}

/* 明文存储降级提示 */
.auth-fallback-tag {
  margin-right: 4px;
}

/* 已登录头像：点击触发登录有效性验证 */
.auth-avatar {
  overflow: hidden;
  border-radius: 50%;

  /* 头像图自带圆形裁切：有图时去掉磁贴渐变底色，避免透明四角露出紫色 */
  &.has-avatar {
    background: transparent;
    box-shadow: none;
  }

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    border-radius: inherit;
  }

  &.is-clickable {
    cursor: pointer;
    transition: filter 0.2s;

    &:hover {
      filter: brightness(1.15);
    }
  }

  &.is-verifying {
    cursor: wait;
    filter: grayscale(0.6) brightness(0.85);
  }
}

/* ===== 登录状态验证弹窗 ===== */

.verify-loading {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
  padding: 30px 0 24px;
  font-size: 13px;
  color: var(--el-text-color-secondary);
}

.verify-spinner {
  width: 34px;
  height: 34px;
  border: 3px solid color-mix(in srgb, var(--brand-primary) 25%, transparent);
  border-top-color: var(--brand-primary);
  border-radius: 50%;
  animation: verify-spin 0.9s linear infinite;
}

@keyframes verify-spin {
  to {
    transform: rotate(360deg);
  }
}

/* 验证失败：图标 + 原因 + 一句出路 */
.verify-fail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 20px 6px 8px;
  text-align: center;

  .verify-fail-icon {
    font-size: 40px;
    color: var(--el-color-warning);
  }

  .verify-fail-message {
    margin: 0;
    font-size: 14px;
    font-weight: 600;
    color: var(--el-text-color-primary);
  }

  .verify-fail-hint {
    margin: 0;
    font-size: 12px;
    color: var(--el-text-color-secondary);
  }
}

.verify-head {
  display: flex;
  align-items: center;
  gap: 14px;
}

.verify-avatar {
  display: flex;
  width: 56px;
  height: 56px;
  flex: none;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  border-radius: 50%;

  background: linear-gradient(135deg, var(--brand-primary-light), var(--brand-primary));
  color: #fff;
  font-size: 24px;

  /* 有图时去掉渐变底色，避免透明四角露出紫色 */
  &.has-avatar {
    background: transparent;
    box-shadow: none;
  }

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
}

.verify-idblock {
  min-width: 0;
}

.verify-nick {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 16px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.verify-level {
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  color: #fff;
  background: linear-gradient(135deg, var(--brand-primary-light), var(--brand-primary));
}

.verify-uid {
  margin-top: 3px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
  font-variant-numeric: tabular-nums;
}

/* 个性签名：弱底色引用块 */
.verify-signature {
  margin: 12px 0 0;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--brand-primary) 5%, transparent);
  font-size: 12px;
  line-height: 1.6;
  color: var(--el-text-color-secondary);
}

/* 统计瓦片：鸡腿 / 鸡翅始终展示，粉丝 / 获赞按服务端返回有无展示 */
.verify-stats {
  display: flex;
  gap: 10px;
  margin-top: 14px;
}

.verify-stat {
  flex: 1;
  padding: 12px 10px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--radius-md);
  text-align: center;

  .stat-value {
    font-size: 17px;
    font-weight: 700;
    color: var(--el-text-color-primary);
    font-variant-numeric: tabular-nums;
  }

  .stat-label {
    margin-top: 3px;
    font-size: 11px;
    color: var(--el-text-color-secondary);
  }
}

/* 功能链路：实名、发言状态，纵排留出间距 */
.verify-links {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px dashed var(--el-border-color-lighter);
}

.verify-link {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;

  .verify-link-name {
    font-weight: 600;
    color: var(--el-text-color-primary);
  }

  .verify-link-desc {
    flex: 1;
    color: var(--el-text-color-secondary);
  }

  .verify-link-state {
    font-weight: 600;

    &.is-ok {
      color: var(--el-color-success);
    }

    &.is-bad {
      color: var(--el-color-danger);
    }

    /* 「未标记」：服务端没下发实名标记，但发言不受限——中性色，不吓人 */
    &.is-muted {
      color: var(--el-text-color-secondary);
    }
  }
}

/* 本地凭证：保存方式与保存时长，佐证「这台机器上的登录态」 */
.verify-local {
  margin-top: 10px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--el-text-color-placeholder);
}
</style>
