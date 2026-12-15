import type { PocketAccountEntry, PocketAccountList } from '@common/pocket-accounts'
import type { PocketVerifyResult } from '@preload/ipc-contract'
import {
  loginByPassword,
  loginByPastedToken,
  loginBySigua,
  loginBySmsCode,
  logoutPocket,
  notifyLoginSuccess,
  pocketAuthErrorMessage,
  pocketAuthState,
  refreshPocketAccounts,
  refreshPocketAuthState,
  removePocketAccount,
  switchPocketAccount,
  switchPocketLinkedAccount,
  switchToGuest as switchPocketToGuest,
  verifyPocketLogin,
} from '@renderer/stores/pocket-auth'
import { confirmDanger } from '@renderer/utils/confirm'
import { debugLog } from '@renderer/utils/debug'
import Tools from '@renderer/utils/tools'
import { trackEvent } from '@renderer/utils/umami'
import { ElMessage } from 'element-plus'
import { computed, getCurrentInstance, onBeforeUnmount, onScopeDispose, reactive, ref, watch } from 'vue'

/**
 * 口袋48账号卡：登录态展示、登录弹窗（短信 / 密码 / 丝瓜 / Token 四条链路）、退出、登录有效性校验。
 * 登录与凭证存储在主进程（stores/pocket-auth.ts 接线）；这里只管表单与流程编排。
 * 签到按钮的防连点与文案在 use-pocket-checkin.ts。
 */

/** 支持的国家/地区区号：保持短列表，避免一个全量国家表喧宾夺主 */
const AREA_OPTIONS = [
  { label: '中国大陆 +86', value: '86' },
  { label: '中国香港 +852', value: '852' },
  { label: '中国澳门 +853', value: '853' },
  { label: '中国台湾 +886', value: '886' },
  { label: '新加坡 +65', value: '65' },
  { label: '日本 +81', value: '81' },
  { label: '韩国 +82', value: '82' },
  { label: '美国/加拿大 +1', value: '1' },
  { label: '英国 +44', value: '44' },
  { label: '澳大利亚 +61', value: '61' },
]

/** 发码节流窗口：与服务端一致，重开弹窗时据此恢复倒计时 */
const SMS_RESEND_MS = 60_000

/** 日志用：手机号脱敏，避免验证码链路打点泄露完整号码；海外号码位数不一，够长即按同规则脱敏并带区号前缀 */
function maskMobileForLog(mobile: string, area = '86'): string {
  const masked = area === '86'
    ? (mobile.length >= 7 ? `${mobile.slice(0, 3)}****${mobile.slice(-4)}` : '***')
    : (mobile.length >= 5 ? `${mobile.slice(0, 2)}****${mobile.slice(-2)}` : '***')
  return area === '86' ? masked : `+${area} ${masked}`
}

/**
 * @param onLoginSuccess 登录成功后的回调（设置页用它触发口袋关注同步）
 */
export function usePocketAccount(onLoginSuccess?: () => void) {
  // ===== 展示 =====

  /** 服务端返回的头像多为相对路径，归一成完整 URL 供展示 */
  const avatarUrl = computed(() => Tools.sourceUrl(pocketAuthState.value.avatar))

  const rowTitle = computed(() => {
    const s = pocketAuthState.value
    return s.loggedIn && s.nickname ? s.nickname : '游客模式'
  })

  // ===== 多账号（已保存的不同口袋账号） =====

  const accountsDialogVisible = ref(false)
  const accounts = ref<PocketAccountEntry[]>([])
  const loadingAccounts = ref(false)
  const accountsError = ref('')
  const switchingAccountId = ref('')
  const removingAccountId = ref('')
  const switchingToGuest = ref(false)
  const switchingUserId = ref('')

  /** 任一账号操作进行中：统一锁住切换 / 移除 / 添加入口 */
  const accountBusy = computed(() =>
    !!(switchingAccountId.value || removingAccountId.value || switchingUserId.value || switchingToGuest.value),
  )

  async function loadAccounts() {
    if (loadingAccounts.value)
      return
    loadingAccounts.value = true
    accountsError.value = ''
    try {
      accounts.value = await window.mainAPI.pocketListAccounts()
    }
    catch (error) {
      accountsError.value = pocketAuthErrorMessage(error)
    }
    finally {
      loadingAccounts.value = false
    }
  }

  async function switchAccount(accountId: string) {
    if (accountBusy.value)
      return
    const target = accounts.value.find(item => item.id === accountId)
    if (target?.active)
      return
    switchingAccountId.value = accountId
    try {
      const state = await switchPocketAccount(accountId)
      ElMessage.success(state.nickname ? `已切换到 ${state.nickname}` : '已切换账号')
      // 切换成功即关弹窗：用户目的已达成，留着只会挡住宿主页面
      accountsDialogVisible.value = false
      onLoginSuccess?.()
    }
    catch (error) {
      ElMessage.error(pocketAuthErrorMessage(error))
    }
    finally {
      switchingAccountId.value = ''
    }
  }

  async function removeAccount(accountId: string) {
    if (accountBusy.value)
      return
    const target = accounts.value.find(item => item.id === accountId)
    const name = target?.nickname || (target?.userId ? `口袋用户 ${target.userId}` : '该账号')
    const active = !!target?.active
    try {
      await confirmDanger(
        active ? `确定退出账号「${name}」？退出后会从已保存列表移除，需要重新登录。` : `确定移除账号「${name}」？移除后需要重新登录。`,
        active ? '退出账号' : '移除账号',
        { confirmButtonText: active ? '退出' : '移除' },
      )
    }
    catch {
      return
    }
    removingAccountId.value = accountId
    try {
      await removePocketAccount(accountId)
      await loadAccounts()
      ElMessage.success(active ? '已退出账号' : '已移除账号')
    }
    catch (error) {
      ElMessage.error(pocketAuthErrorMessage(error))
    }
    finally {
      removingAccountId.value = ''
    }
  }

  async function enterGuest() {
    if (accountBusy.value)
      return
    if (!pocketAuthState.value.loggedIn) {
      accountsDialogVisible.value = false
      return
    }
    switchingToGuest.value = true
    try {
      await switchPocketToGuest()
      accountsDialogVisible.value = false
      ElMessage.success('已切换为游客身份')
      onLoginSuccess?.()
    }
    catch (error) {
      ElMessage.error(pocketAuthErrorMessage(error))
    }
    finally {
      switchingToGuest.value = false
    }
  }

  /** 从多账号弹窗进入登录弹窗：登录成功后按 userId 去重保存并激活 */
  function addAccount() {
    accountsDialogVisible.value = false
    openLoginDialog()
  }

  // ===== 已绑定账号（同一口袋账号下大小号切换，与多账号共用一个切换弹窗） =====

  const linkedAccounts = ref<PocketAccountList>({ activeUserId: '', accounts: [] })
  const loadingLinked = ref(false)
  const linkedError = ref('')

  async function loadLinkedAccounts() {
    if (loadingLinked.value)
      return
    loadingLinked.value = true
    linkedError.value = ''
    try {
      linkedAccounts.value = await window.mainAPI.pocketGetLinkedAccounts()
    }
    catch (error) {
      linkedError.value = pocketAuthErrorMessage(error)
    }
    finally {
      loadingLinked.value = false
    }
  }

  function openAccountsDialog() {
    accountsDialogVisible.value = true
    accounts.value = []
    linkedAccounts.value = { activeUserId: '', accounts: [] }
    linkedError.value = ''
    void loadAccounts()
    // 已登录时才刷新大小号绑定列表；游客态下该接口必然失败，直接留空
    if (pocketAuthState.value.loggedIn)
      void loadLinkedAccounts()
  }

  async function selectLinkedAccount(userId: string) {
    if (accountBusy.value || userId === linkedAccounts.value.activeUserId)
      return
    switchingUserId.value = userId
    try {
      const state = await switchPocketLinkedAccount(userId)
      ElMessage.success(state.nickname ? `已切换到 ${state.nickname}` : '已切换账号')
      accountsDialogVisible.value = false
      onLoginSuccess?.()
    }
    catch (error) {
      ElMessage.error(pocketAuthErrorMessage(error))
    }
    finally {
      switchingUserId.value = ''
    }
  }

  watch(() => pocketAuthState.value.loggedIn, (loggedIn) => {
    if (!loggedIn) {
      linkedAccounts.value = { activeUserId: '', accounts: [] }
      linkedError.value = ''
      accountsDialogVisible.value = false
    }
  })

  // ===== 登录弹窗 =====

  const loginDialogVisible = ref(false)
  const loginTab = ref<'sms' | 'password' | 'sigua' | 'token'>('sms')

  /** 上次成功发码时刻（ms）；0 = 本次会话还没发过 */
  const smsSentAt = ref(0)

  /** 短信登录表单状态 */
  const smsForm = reactive({
    area: '86',
    mobile: '',
    code: '',
    sending: false,
    loggingIn: false,
    countdown: 0,
    /**
     * 验证码发出后锁定区号：服务端按 (区号+手机号) 存码，发码后切区号会让登录双键失配
     * （报「验证码错误」且烧按号计的 5 次预算）。手机号不锁——改号即换服务端计数器。
     */
    areaLocked: false,
    /** 反爬问答题：发送命中 2001 时置位，用户作答后随下一次发送提交 */
    captcha: null as null | { question: string, options: string[], answer: string },
  })
  /** 密码登录表单状态（官方密码页无区号，仅大陆 11 位；密码不落盘） */
  const passwordForm = reactive({
    mobile: '',
    password: '',
    loggingIn: false,
  })
  /** token 粘贴登录表单状态 */
  const tokenForm = reactive({
    token: '',
    mobile: '',
    loggingIn: false,
  })
  /** 丝瓜账号登录：没有表单，点按钮打开官方 OAuth 窗口 */
  const siguaForm = reactive({
    loggingIn: false,
  })

  /**
   * 反爬问答题待作答：不允许重发（不带答案必然再回同一道题），但题目解析失败时 options 为空，不能因此禁用按钮。
   */
  const captchaPending = computed(() =>
    !!smsForm.captcha && smsForm.captcha.options.length > 0 && !smsForm.captcha.answer,
  )

  /** 手机号是否可发送验证码：中国大陆仍按 11 位校验，其他区号只要求数字主体有效 */
  const smsSendable = computed(() => {
    // 与主进程同口径（sendSms 会 trim）：粘贴带空格的号码不该被判成无效
    const mobile = smsForm.mobile.trim()
    return smsForm.area === '86' ? /^\d{11}$/.test(mobile) : /^\d{4,15}$/.test(mobile)
  })

  const smsLoginable = computed(() => smsSendable.value && smsForm.code.trim().length > 0)
  /** token 登录按钮可用性 */
  const tokenLoginable = computed(() => tokenForm.token.trim().length > 0)
  /** 密码登录按钮可用性：官方密码页无区号，仅大陆 11 位 */
  const passwordLoginable = computed(() =>
    /^\d{11}$/.test(passwordForm.mobile.trim()) && passwordForm.password.trim().length > 0,
  )

  function openLoginDialog() {
    smsForm.code = ''
    smsForm.captcha = null
    // 重开一律回到短信页：@opened 只自动聚焦短信页手机号，停在密码/丝瓜/Token 页聚焦会落空
    loginTab.value = 'sms'
    tokenForm.token = ''
    passwordForm.password = ''
    clearCountdown()
    // 服务端发码节流按 60s 计：重开弹窗时按剩余时间续上倒计时并保持区号锁定，
    // 否则用户会被允许立刻重发，拿到「发送过于频繁」这类与操作无关的报错
    const remaining = Math.ceil((SMS_RESEND_MS - (Date.now() - smsSentAt.value)) / 1000)
    if (smsSentAt.value && remaining > 0)
      startCountdown(remaining)
    else
      smsForm.areaLocked = false
    loginDialogVisible.value = true
  }

  /** 发送验证码；命中反爬问答题时展示题目，作答后可重发 */
  async function sendCode() {
    if (smsForm.sending || smsForm.countdown > 0)
      return
    // 问答题未作答就重发必然再吃一次 2001：直接挡在本地，别让用户以为按钮坏了
    if (captchaPending.value) {
      ElMessage.warning('请先完成下方验证')
      return
    }
    smsForm.sending = true
    debugLog('pocket-auth', '发送验证码：', JSON.stringify({
      mobile: maskMobileForLog(smsForm.mobile, smsForm.area),
      hasCaptchaAnswer: !!smsForm.captcha?.answer,
    }))
    try {
      const result = await window.mainAPI.pocketSendSms(
        smsForm.mobile,
        smsForm.area,
        smsForm.captcha?.answer || undefined,
      )
      debugLog('pocket-auth', '发送验证码结果：', JSON.stringify({
        needCaptcha: result.needCaptcha,
        optionCount: result.options.length,
        message: result.message,
      }))
      if (result.needCaptcha) {
        // 选项为空 = 题目解析失败，用户无从作答：清掉，让重发按钮可点
        const answerable = result.options.length > 0
        smsForm.captcha = answerable ? { question: result.question, options: result.options, answer: '' } : null
        ElMessage.warning(answerable ? '需要先完成下方验证' : '验证题目未取到，请稍后重试')
        return
      }
      smsForm.captcha = null
      ElMessage.success('验证码已发送，请留意短信')
      smsForm.areaLocked = true
      smsSentAt.value = Date.now()
      startCountdown()
    }
    catch (error) {
      debugLog('pocket-auth', '发送验证码失败：', error)
      ElMessage.error(pocketAuthErrorMessage(error))
    }
    finally {
      smsForm.sending = false
    }
  }

  /** 验证码倒计时定时器：弹窗关闭 / 组件卸载必须清，否则空转着改响应式状态 */
  let countdownTimer: ReturnType<typeof setInterval> | null = null

  function clearCountdown() {
    if (countdownTimer) {
      clearInterval(countdownTimer)
      countdownTimer = null
    }
    smsForm.countdown = 0
  }

  function startCountdown(seconds = 60) {
    clearCountdown()
    smsForm.countdown = seconds
    countdownTimer = setInterval(() => {
      smsForm.countdown--
      if (smsForm.countdown <= 0)
        clearCountdown()
    }, 1000)
  }

  // 弹窗关闭即停表（倒计时期间关窗是常态）；组件销毁 / 副作用域结束时兜底清理。
  // 用 getCurrentInstance 守卫而非裸调用：本 composable 要在单测的裸调用下也不报错
  watch(loginDialogVisible, (visible) => {
    if (visible)
      return
    clearCountdown()
    // 关窗即清密码：不留在内存里等下次打开
    passwordForm.password = ''
  })
  if (getCurrentInstance()) {
    onBeforeUnmount(clearCountdown)
    onScopeDispose(clearCountdown)
  }

  /** 登录成功后共用的收尾：关弹窗、回读登录态、同步关注 */
  async function afterLogin(state: Parameters<typeof notifyLoginSuccess>[0]) {
    loginDialogVisible.value = false
    notifyLoginSuccess(state)
    void refreshPocketAccounts()
    onLoginSuccess?.()
  }

  async function submitSmsLogin() {
    if (smsForm.loggingIn)
      return
    smsForm.loggingIn = true
    debugLog('pocket-auth', '提交验证码登录：', JSON.stringify({
      mobile: maskMobileForLog(smsForm.mobile, smsForm.area),
      codeLength: smsForm.code.trim().length,
    }))
    try {
      const state = await loginBySmsCode(smsForm.mobile, smsForm.code, smsForm.area)
      // Umami 事件：口袋登录成功率（不带任何账号信息）
      trackEvent('pocket:login', { method: 'sms', result: 'ok' })
      await afterLogin(state)
    }
    catch (error) {
      trackEvent('pocket:login', { method: 'sms', result: 'fail' })
      debugLog('pocket-auth', '验证码登录失败：', error)
      ElMessage.error(pocketAuthErrorMessage(error))
    }
    finally {
      smsForm.loggingIn = false
    }
  }

  async function submitPasswordLogin() {
    if (passwordForm.loggingIn)
      return
    passwordForm.loggingIn = true
    debugLog('pocket-auth', '提交密码登录：', JSON.stringify({
      mobile: maskMobileForLog(passwordForm.mobile),
      passwordLength: passwordForm.password.trim().length,
    }))
    try {
      const state = await loginByPassword(passwordForm.mobile, passwordForm.password)
      trackEvent('pocket:login', { method: 'password', result: 'ok' })
      await afterLogin(state)
    }
    catch (error) {
      trackEvent('pocket:login', { method: 'password', result: 'fail' })
      debugLog('pocket-auth', '密码登录失败：', error)
      ElMessage.error(pocketAuthErrorMessage(error))
    }
    finally {
      passwordForm.loggingIn = false
    }
  }

  async function submitSiguaLogin() {
    if (siguaForm.loggingIn)
      return
    siguaForm.loggingIn = true
    debugLog('pocket-auth', '打开丝瓜账号登录窗口')
    try {
      const state = await loginBySigua()
      trackEvent('pocket:login', { method: 'sigua', result: 'ok' })
      await afterLogin(state)
    }
    catch (error) {
      const message = pocketAuthErrorMessage(error)
      // 用户主动关窗是取消，不是故障：用 info 提示，也不计入登录失败率
      if (message.includes('已取消')) {
        ElMessage.info(message)
        return
      }
      trackEvent('pocket:login', { method: 'sigua', result: 'fail' })
      debugLog('pocket-auth', '丝瓜账号登录失败：', error)
      ElMessage.error(message)
    }
    finally {
      siguaForm.loggingIn = false
    }
  }

  async function submitTokenLogin() {
    if (tokenForm.loggingIn)
      return
    tokenForm.loggingIn = true
    debugLog('pocket-auth', '提交 token 登录：', JSON.stringify({
      mobile: maskMobileForLog(tokenForm.mobile),
      tokenLength: tokenForm.token.trim().length,
    }))
    try {
      const state = await loginByPastedToken(tokenForm.token, tokenForm.mobile)
      trackEvent('pocket:login', { method: 'token', result: 'ok' })
      await afterLogin(state)
    }
    catch (error) {
      trackEvent('pocket:login', { method: 'token', result: 'fail' })
      debugLog('pocket-auth', 'token 登录失败：', error)
      ElMessage.error(pocketAuthErrorMessage(error))
    }
    finally {
      tokenForm.loggingIn = false
    }
  }

  async function confirmLogout() {
    if (!await confirmDanger('退出后直播互动消息将不可用；仅退出当前账号，其它已保存账号不受影响。确定退出？', '退出登录', { confirmButtonText: '退出' }))
      return
    try {
      await logoutPocket()
      // 登录有 pocket:login，登出同样要有：否则账号留存 / 主动登出率永远算不出来
      trackEvent('pocket:logout', { result: 'ok' })
      ElMessage.success('已退出登录')
    }
    catch (error) {
      trackEvent('pocket:logout', { result: 'fail' })
      debugLog('pocket-auth', '退出登录失败：', error)
      ElMessage.error(pocketAuthErrorMessage(error))
    }
  }

  // ===== 登录有效性验证（点击已登录头像触发） =====

  const verifying = ref(false)
  const verifyDialogVisible = ref(false)
  /** 最近一次验证结果；null = 尚未验证 */
  const verifyResult = ref<PocketVerifyResult | null>(null)
  /** 验证过程中的网络异常（与「服务端判定失效」分开呈现） */
  const verifyError = ref('')

  /** 验证失败：网络异常，或服务端明确判定登录失效 */
  const verifyFailed = computed(() => !verifying.value && (!!verifyError.value || (!!verifyResult.value && !verifyResult.value.valid)))
  const verifyFailedMessage = computed(() => verifyError.value || verifyResult.value?.message || '登录已失效，请重新登录')

  /** 凭证在本机的保存天数（savedAt 为 0 时不展示） */
  const savedDays = computed(() => {
    const savedAt = pocketAuthState.value.savedAt
    if (!savedAt)
      return 0
    return Math.max(0, Math.floor((Date.now() - savedAt) / 86_400_000))
  })

  /**
   * 真实请求需登录的接口（token 校验 + IM 凭据 + 口袋钱包）验证登录态：有效时展示服务端资料与余额
   * （本地存的只是上次登录的快照），失效时给出重登入口。
   */
  async function verifyLogin() {
    if (verifying.value)
      return
    verifying.value = true
    verifyError.value = ''
    verifyResult.value = null
    verifyDialogVisible.value = true
    try {
      const result = await verifyPocketLogin()
      verifyResult.value = result
      if (result.valid) {
        // 服务端资料可能比本地快照新（改过头像/昵称）：主进程已回写，这里回读刷新展示
        await refreshPocketAuthState()
      }
    }
    catch (error) {
      verifyError.value = pocketAuthErrorMessage(error)
    }
    finally {
      verifying.value = false
    }
  }

  /** 验证失败后直接从结果弹窗跳转登录弹窗，少一次关闭操作 */
  function reloginFromVerify() {
    verifyDialogVisible.value = false
    openLoginDialog()
  }

  return {
    avatarUrl,
    rowTitle,
    accountsDialogVisible,
    accounts,
    loadingAccounts,
    accountsError,
    switchingAccountId,
    removingAccountId,
    switchingToGuest,
    accountBusy,
    openAccountsDialog,
    loadAccounts,
    switchAccount,
    removeAccount,
    enterGuest,
    addAccount,
    linkedAccounts,
    loadingLinked,
    linkedError,
    switchingUserId,
    loadLinkedAccounts,
    selectLinkedAccount,
    loginDialogVisible,
    loginTab,
    areaOptions: AREA_OPTIONS,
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
  }
}
