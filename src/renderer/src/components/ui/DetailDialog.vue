<script setup lang="ts">
import { Close } from '@element-plus/icons-vue'
import { computed } from 'vue'

/**
 * 表单型详情卡弹窗外壳：透明 el-dialog + `.detail-card` 卡面 + `.detail-pane` 标题头 + `.detail-close` 关闭钮，
 * 蒙版统一复用 `.detail-card-overlay`。样式全在 app.scss 的 `.detail-dialog` 一组里。
 *
 * - `#header`（可选）：标题头里的可选项（图标磁贴、副标题、右侧提示）；标题文字走 `title`。
 * - 默认插槽：正文，已套好 `.detail-dialog-body.detail-scroll`。
 * - `#actions`（可选）：底部操作条；`.is-split` 把次操作放左、主操作组靠右。
 *
 * `width` 只有两档：`wide` 680 给表单/列表/诊断，`narrow` 480 给账号列表、登录、登录状态。
 */
const props = defineProps<{
  modelValue: boolean
  /** 标题头文字（与 el-dialog 的 title 同源） */
  title: string
  width?: 'wide' | 'narrow'
  /** 额外的 el-dialog 类名，如沿用旧类名做局部样式覆盖 */
  dialogClass?: string
  /** 关闭钮禁用（提交中） */
  busy?: boolean
  splitActions?: boolean
  closeOnClickModal?: boolean
  closeOnPressEscape?: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  'opened': []
  'closed': []
}>()

/** 两档宽度用类名切，不写内联样式：窄版与宽版的差异还牵涉内距，留在 app.scss 一处 */
const widthClass = computed(() => props.width === 'narrow' ? 'is-narrow' : '')

const visible = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

function close() {
  if (props.busy)
    return
  visible.value = false
}
</script>

<template>
  <el-dialog
    v-model="visible"
    :title="title"
    class="detail-card-dialog detail-dialog" :class="[widthClass, dialogClass]"
    modal-class="detail-card-overlay"
    :show-close="false"
    :close-on-click-modal="closeOnClickModal ?? !busy"
    :close-on-press-escape="closeOnPressEscape ?? !busy"
    align-center
    append-to-body
    @opened="emit('opened')"
    @closed="emit('closed')"
  >
    <div class="detail-card">
      <div class="detail-pane">
        <div class="detail-pane-head">
          <slot name="header">
            <span class="detail-pane-title">{{ title }}</span>
          </slot>
        </div>

        <div class="detail-dialog-body detail-scroll">
          <!-- 再包一层，调用方的 scoped 样式才够得到自己的节点 -->
          <div class="detail-dialog-content">
            <slot />
          </div>
        </div>

        <!-- 不能写 v-if="slots.actions"：setup 首次求值时 slots 尚未建立，会把按钮一起藏掉。空条由 :empty 隐藏 -->
        <div
          class="detail-dialog-actions"
          :class="{ 'is-split': splitActions }"
        >
          <slot name="actions" />
        </div>
      </div>

      <button
        class="detail-close"
        title="关闭"
        :disabled="busy"
        @click="close"
      >
        <el-icon :size="15">
          <Close />
        </el-icon>
      </button>
    </div>
  </el-dialog>
</template>
