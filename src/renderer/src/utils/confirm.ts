import type { VNode } from 'vue'
import { ElMessageBox } from 'element-plus'

/**
 * 危险操作的二次确认：统一告警色调与确认框外壳（样式见 app.scss 的 `.app-confirm`）。
 * 用户取消时 resolve false，不留异常给调用方；`type` 仅为兼容既有的 info 档，默认 warning。
 */
export async function confirmDanger(
  message: string | VNode,
  title: string,
  options: { confirmButtonText?: string, cancelButtonText?: string, type?: 'warning' | 'info' } = {},
): Promise<boolean> {
  try {
    await ElMessageBox.confirm(message, title, {
      type: options.type ?? 'warning',
      customClass: 'app-confirm',
      modalClass: 'detail-card-overlay',
      confirmButtonText: options.confirmButtonText ?? '确定',
      cancelButtonText: options.cancelButtonText ?? '取消',
    })
    return true
  }
  catch {
    return false
  }
}
