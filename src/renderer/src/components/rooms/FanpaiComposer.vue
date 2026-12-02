<script setup lang="ts">
// 发翻牌提问弹窗：价格表、回答形式、公开范围、出价。
// 校验顺序与文案对齐 Android（docs/android-fanpai-submit-rules.md），
// 但真正的主判据在主进程 pocket-fanpai-api.submitFanpaiQuestion——这里只做即时反馈，
// 避免两端文案漂移：同一条错误在两处都用同一句话。
// 外壳（宽度 / 圆角 / 蒙版 / EP 内部盒的 padding）写在 app.scss 的 .fanpai-dialog 下：
// el-dialog 是 Teleport 到 body 的，组件 scoped 样式够不到它的根节点。
import type { PocketFanpaiCost } from '@preload/ipc-contract'
import { Close, Refresh } from '@element-plus/icons-vue'
import { pocketAuthErrorMessage } from '@renderer/stores/pocket-auth'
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

/** Android 输入框硬上限：提问卡 Adapter 的 TextWatcher 截到 200 字（smali `const/16 0xc8`） */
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

/** 价格表只保留服务端开放的 answerType（Android 同样按 costMap 决定显示哪几个单选） */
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
    const first = availableAnswers.value[0]
    answerType.value = first ? first.value : 1
    cost.value = minimum.value
  }
  catch (error) {
    if (seq !== loadSeq || !props.modelValue)
      return
    costs.value = []
    loadError.value = pocketAuthErrorMessage(error)
  }
  finally {
    if (seq === loadSeq)
      loading.value = false
  }
}

/**
 * 打开弹窗即验：先过共用发言闸门（实名 / 禁言 / 青少年模式），被拦就直接展示原因，
 * 不让用户白填一遍表单。闸门接口本身失败时不拦人（价格表照常读，最终由服务端判定）。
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
      loading.value = false
      return
    }
  }
  catch {
    if (seq !== loadSeq || !props.modelValue)
      return
    // 闸门查不到（接口挂了 / 字段缺失）就不挡：交给服务端最终判定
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

  // 发言闸门在打开弹窗时已经过了（prepare），这里不再重复问；
  // 主进程提交时仍会兜底一次，防止闸门状态在填写过程中变化。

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
      ElMessage.success('提问成功')
      emit('sent')
      visible.value = false
    }
    catch (error) {
      ElMessage.error(pocketAuthErrorMessage(error))
    }
    finally {
      submitting.value = false
    }
  }).catch(() => {})
}
</script>

<template>
  <!-- 外壳 / 标题头复用 app.scss 的「详情卡片共用」，宽度走 .fanpai-dialog 的单栏变体 -->
  <el-dialog
    v-model="visible"
    class="detail-card-dialog fanpai-dialog"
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
          <span class="detail-pane-title">发翻牌</span>
          <span class="detail-pane-sub">{{ memberName || '成员' }}</span>
          <span class="fanpai-head-hint">价格由成员设定</span>
        </div>

        <div class="fanpai-body">
          <div v-if="blocked" class="fanpai-state">
            <span>{{ blocked }}</span>
            <el-button size="small" @click="close">
              知道了
            </el-button>
          </div>
          <div v-else-if="loading" class="fanpai-state">
            <el-icon class="is-loading">
              <Refresh />
            </el-icon>
            <span>正在读取价格…</span>
          </div>
          <div v-else-if="loadError" class="fanpai-state">
            <span>{{ loadError }}</span>
            <el-button size="small" @click="loadCosts">
              重试
            </el-button>
          </div>
          <div v-else-if="!availableAnswers.length" class="fanpai-state">
            该成员的翻牌已关闭
          </div>

          <template v-else>
            <label class="fanpai-field">
              <span class="fanpai-label">提问内容</span>
              <el-input
                v-model="content"
                type="textarea"
                :rows="4"
                :maxlength="MAX_LENGTH"
                show-word-limit
                placeholder="在这里写下你的问题"
              />
            </label>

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

            <div class="fanpai-field">
              <span class="fanpai-label">鸡腿</span>
              <div class="fanpai-price">
                <el-input-number v-model="cost" :min="Math.max(1, minimum)" :step="1" :precision="0" controls-position="right" />
                <span class="fanpai-hint">最低 {{ minimum }} 个鸡腿</span>
              </div>
            </div>
          </template>
        </div>

        <div class="fanpai-actions">
          <el-button :disabled="submitting" @click="close">
            取消
          </el-button>
          <el-button type="primary" :loading="submitting" :disabled="!canSubmit" @click="submit">
            提问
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
@use '../../assets/css/fluid' as *;

/* 投影跟品牌紫走（--accent 缺省即品牌色）；关闭钮落在浅色标题头上，给深色图标 */
.fanpai-card {
  --detail-close-bg: color-mix(in srgb, var(--el-text-color-primary) 8%, transparent);
  --detail-close-ink: var(--el-text-color-secondary);
}

.fanpai-head-hint {
  margin-left: auto;
  font-size: 11px;
  color: var(--el-text-color-placeholder);
}

/* 表单区自持留白，与精华弹层的列表区同一口径 */
.fanpai-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: fluid(12px, 16px) fluid(14px, 18px) fluid(14px, 18px);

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
  font-size: 11px;
  color: var(--el-text-color-placeholder);
}

/* 底部按钮条：与标题头同样的内距，顶部一条细线把它和表单分开 */
.fanpai-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: fluid(10px, 12px) fluid(14px, 18px) fluid(12px, 16px);
  border-top: 1px solid var(--el-border-color-extra-light);
}

.fanpai-state {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 120px;
  font-size: 13px;
  color: var(--el-text-color-secondary);
}
</style>
