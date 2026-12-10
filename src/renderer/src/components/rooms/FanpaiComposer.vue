<script setup lang="ts">
// 发翻牌提问弹窗：价格表、回答形式、公开范围、出价。
// 校验顺序与文案对齐 Android（docs/android-fanpai-submit-rules.md），主判据在主进程
// pocket-fanpai-api.submitFanpaiQuestion，这里只做即时反馈以免两端文案漂移。
// 外壳在 app.scss 的 .detail-card-dialog.detail-dialog 下（走默认 680 宽档）：
// el-dialog Teleport 到 body，scoped 样式够不到根节点。
import type { PocketFanpaiCost } from '@preload/ipc-contract'
import { ChatLineSquare, Close, Refresh } from '@element-plus/icons-vue'
import { pocketAuthErrorMessage } from '@renderer/stores/pocket-auth'
import { loadFanpaiPreference, saveFanpaiPreference } from '@renderer/utils/fanpai-preference'
import { trackEvent } from '@renderer/utils/umami'
import { ElMessage, ElMessageBox } from 'element-plus'
import { computed, ref, shallowRef, watch } from 'vue'

const props = defineProps<{
  modelValue: boolean
  memberId: string
  memberName: string
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  'sent': []
}>()

/** Android 输入框硬上限：提问卡 Adapter 的 TextWatcher 截到 200 字 */
const MAX_LENGTH = 200

const ANSWER_TYPES = [
  { value: 1, label: '文字' },
  { value: 2, label: '语音' },
  { value: 3, label: '视频' },
] as const
const VISIBILITIES = [
  { value: 1, label: '公开' },
  { value: 2, label: '私密' },
  { value: 3, label: '匿名' },
] as const

const visible = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

// shallowRef：价格表只整体替换、从不改单项，同时避免元素被包成响应式代理——
// IPC 是结构化克隆边界，Proxy 进去会报 "An object could not be cloned"。
const costs = shallowRef<PocketFanpaiCost[]>([])
const loading = ref(false)
const loadError = ref('')
/** 发言闸门（实名/禁言/青少年）的拦截文案；非空时整张表单换成说明态 */
const blocked = ref('')
const submitting = ref(false)
let loadSeq = 0

const content = ref('')
const answerType = ref(1)
const type = ref(1)
const cost = ref(0)

/** 价格表只保留服务端开放的 answerType */
const availableAnswers = computed(() =>
  ANSWER_TYPES.filter(option => costs.value.some(item => item.answerType === option.value)),
)

/** 最低价：公开 normalCost / 私密 privateCost / 匿名 anonymityCost，按 answerType 取档 */
const minimum = computed(() => {
  const price = costs.value.find(item => item.answerType === answerType.value)
  if (!price)
    return 0
  if (type.value === 1)
    return price.normalCost
  if (type.value === 3)
    return price.anonymityCost
  return price.privateCost
})

const canSubmit = computed(() =>
  !submitting.value
  && !blocked.value
  && !!content.value.trim()
  && cost.value > 0
  && !loading.value
  && !!availableAnswers.value.length,
)

function resetForm() {
  content.value = ''
  type.value = 1
  cost.value = 0
}

function close() {
  if (submitting.value)
    return
  visible.value = false
}

async function loadCosts() {
  if (!props.memberId)
    return
  const seq = ++loadSeq
  loading.value = true
  loadError.value = ''
  try {
    const nextCosts = await window.mainAPI.pocketGetFanpaiCosts(props.memberId)
    if (seq !== loadSeq || !props.modelValue)
      return
    costs.value = nextCosts
    // 上次提交成功的偏好先顶上；记住的回答形式只在本次价格表开放它时才用（各成员开放的档不同）
    const preference = loadFanpaiPreference()
    const remembered = availableAnswers.value.find(option => option.value === preference.answerType)
    const first = availableAnswers.value[0]
    answerType.value = remembered?.value ?? (first ? first.value : 1)
    type.value = preference.type ?? 1
    cost.value = minimum.value
  }
  catch (error) {
    if (seq !== loadSeq || !props.modelValue)
      return
    costs.value = []
    loadError.value = pocketAuthErrorMessage(error)
    // 价格表拉取失败：与服务端拒单分开计
    trackEvent('fanpai:costs_fail', { starName: props.memberName })
  }
  finally {
    if (seq === loadSeq)
      loading.value = false
  }
}

/**
 * 打开弹窗即验共用发言闸门（实名 / 禁言 / 青少年模式），被拦就直接展示原因，不让用户白填一遍表单。
 * 闸门接口本身失败时不拦人（价格表照常读，最终由服务端判定）。
 */
async function prepare() {
  if (!props.memberId)
    return
  blocked.value = ''
  costs.value = []
  loading.value = true
  const seq = ++loadSeq
  try {
    const permission = await window.mainAPI.pocketGetSpeakPermission()
    if (seq !== loadSeq || !props.modelValue)
      return
    if (!permission.allowed) {
      blocked.value = permission.message
      // reason 是低基数枚举：实名墙拦下多少人只能看这条
      trackEvent('fanpai:blocked', { starName: props.memberName, reason: permission.reason || 'unknown' })
      loading.value = false
      return
    }
  }
  catch {
    if (seq !== loadSeq || !props.modelValue)
      return
  }
  await loadCosts()
}

// 切回答形式 / 公开范围：出价直接改成新档的最低价。
// Android 每次渲染都会把 etPrice 写成 getCurrentMinCost()，手填过的价格也会被覆盖，
// 这里保持一致（用户改价后只要不切档就保留自己的数字）。
watch([answerType, type], () => {
  if (minimum.value > 0)
    cost.value = minimum.value
})

watch(() => props.modelValue, (open) => {
  if (!open) {
    loadSeq++
    loading.value = false
    blocked.value = ''
    resetForm()
    return
  }
  // 与 fanpai:submit 对比可看出「进来了没提交」卡在哪一步
  trackEvent('fanpai:compose_open', { starName: props.memberName })
  void prepare()
})

function submit() {
  if (!canSubmit.value)
    return
  // 客户端先按 Android 的顺序挡一遍，剩下的交给主进程
  if (!content.value.trim()) {
    ElMessage.warning('内容不能为空')
    return
  }
  if (content.value.length > MAX_LENGTH) {
    ElMessage.warning('不能超过200字')
    return
  }
  if (!cost.value) {
    ElMessage.warning('请输入鸡腿')
    return
  }
  if (minimum.value > cost.value) {
    ElMessage.warning(`低于设定鸡腿数（最低 ${minimum.value}）`)
    return
  }

  // 发言闸门已在 prepare 时过；主进程提交时仍兜底一次（闸门状态可能在填写中变化）。

  const answerLabel = ANSWER_TYPES.find(option => option.value === answerType.value)?.label ?? ''
  const visibilityLabel = VISIBILITIES.find(option => option.value === type.value)?.label ?? ''
  ElMessageBox.confirm(
    `以${visibilityLabel}方式向${props.memberName || '该成员'}提问需要 ${cost.value} 个鸡腿，回答形式为${answerLabel}。`,
    '确认提问',
    {
      confirmButtonText: '确定',
      cancelButtonText: '取消',
      type: 'warning',
      customClass: 'app-confirm',
      modalClass: 'detail-card-overlay',
    },
  ).then(async () => {
    submitting.value = true
    try {
      await window.mainAPI.pocketSubmitFanpaiQuestion({
        memberId: props.memberId,
        content: content.value.trim(),
        answerType: answerType.value,
        type: type.value,
        cost: cost.value,
      }, costs.value.map(item => ({ ...item })))
      saveFanpaiPreference({ answerType: answerType.value, type: type.value })
      trackEvent('fanpai:submit', { starName: props.memberName, result: 'ok', answerType: answerType.value, type: type.value })
      ElMessage.success('提问成功')
      emit('sent')
      visible.value = false
    }
    catch (error) {
      // 不带提问内容与鸡腿数额
      trackEvent('fanpai:submit', { starName: props.memberName, result: 'fail', answerType: answerType.value, type: type.value })
      ElMessage.error(pocketAuthErrorMessage(error))
    }
    finally {
      submitting.value = false
    }
  }).catch(() => {})
}
</script>

<template>
  <el-dialog
    v-model="visible"
    title="发翻牌"
    class="detail-card-dialog detail-dialog"
    modal-class="detail-card-overlay"
    :show-close="false"
    :close-on-click-modal="false"
    :close-on-press-escape="!submitting"
    align-center
    append-to-body
  >
    <div class="detail-card fanpai-card">
      <div class="detail-pane">
        <div class="detail-pane-head">
          <span class="icon-tile" :style="{ '--tile-color': 'var(--color-messages)' }">
            <el-icon :size="16"><ChatLineSquare /></el-icon>
          </span>
          <span class="detail-pane-title">发翻牌</span>
          <span class="detail-pane-sub">{{ memberName || '成员' }}</span>
          <span class="fanpai-head-hint">价格由成员设定</span>
        </div>

        <div class="detail-dialog-body detail-scroll">
          <div v-if="blocked" class="detail-dialog-state">
            <span>{{ blocked }}</span>
          </div>
          <div v-else-if="loading" class="detail-dialog-state">
            <el-icon class="is-loading">
              <Refresh />
            </el-icon>
            <span>正在读取价格…</span>
          </div>
          <div v-else-if="loadError" class="detail-dialog-state is-error">
            <span>{{ loadError }}</span>
            <el-button size="small" @click="loadCosts">
              重试
            </el-button>
          </div>
          <div v-else-if="!availableAnswers.length" class="detail-dialog-state">
            该成员的翻牌已关闭
          </div>

          <template v-else>
            <label class="fanpai-field">
              <span class="fanpai-label">翻牌内容</span>
              <el-input
                v-model="content"
                type="textarea"
                :rows="8"
                :maxlength="MAX_LENGTH"
                show-word-limit
                placeholder="在这里写下你的问题"
              />
            </label>

            <div class="fanpai-row">
              <div class="fanpai-field">
                <span class="fanpai-label">回答形式</span>
                <el-radio-group v-model="answerType">
                  <el-radio-button v-for="option in availableAnswers" :key="option.value" :value="option.value">
                    {{ option.label }}
                  </el-radio-button>
                </el-radio-group>
              </div>

              <div class="fanpai-field">
                <span class="fanpai-label">公开范围</span>
                <el-radio-group v-model="type">
                  <el-radio-button v-for="option in VISIBILITIES" :key="option.value" :value="option.value">
                    {{ option.label }}
                  </el-radio-button>
                </el-radio-group>
              </div>
            </div>

            <div class="fanpai-field">
              <span class="fanpai-label">鸡腿</span>
              <div class="fanpai-price">
                <el-input-number v-model="cost" :min="Math.max(1, minimum)" :step="1" :precision="0" controls-position="right" />
                <span class="fanpai-hint">最低 {{ minimum }} 个鸡腿</span>
              </div>
            </div>
          </template>
        </div>

        <div class="detail-dialog-actions">
          <el-button :disabled="submitting" @click="close">
            取消
          </el-button>
          <el-button type="primary" :loading="submitting" :disabled="!canSubmit" @click="submit">
            发送
          </el-button>
        </div>
      </div>

      <button class="detail-close" title="关闭" :disabled="submitting" @click="close">
        <el-icon :size="15">
          <Close />
        </el-icon>
      </button>
    </div>
  </el-dialog>
</template>

<style scoped lang="scss">
/* 关闭钮落在浅色标题头上，给深色图标 */
.fanpai-card {
  --detail-close-bg: color-mix(in srgb, var(--el-text-color-primary) 8%, transparent);
  --detail-close-ink: var(--el-text-color-secondary);
}

.fanpai-head-hint {
  margin-left: auto;
  font-size: 12px;
  color: var(--el-text-color-placeholder);
}

/* 共享内距之外再补一层纵向排布：正文只有表单项，给它们统一间距 */
.detail-dialog-body {
  display: flex;
  flex-direction: column;
  gap: 14px;

  /* 输入框右下角是字数统计，拖拽柄会压在「0/200」上 */
  :deep(.el-textarea__inner) {
    resize: none;
  }
}

.fanpai-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

/* 分段组只按内容宽：column flex 默认 stretch 会把 EP 的 inline-flex 组拉满整列，
 * 原生无底色时看不出来，胶囊容器有了白底描边后就成了一条空长条 */
.fanpai-field :deep(.el-radio-group) {
  align-self: flex-start;
}

/* 宽版两列：回答形式与公开范围并排，右半边不再空着；
 * 弹窗被窗口压窄（92vw 时）回落单列，radio 组不至于挤成两行 */
.fanpai-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px 16px;
}

@container (width < 460px) {
  .fanpai-row {
    grid-template-columns: minmax(0, 1fr);
  }
}

.fanpai-label {
  font-size: 12px;
  color: var(--el-text-color-regular);
}

.fanpai-price {
  display: flex;
  align-items: center;
  gap: 10px;
}

.fanpai-hint {
  font-size: 12px;
  color: var(--el-text-color-placeholder);
}
</style>
