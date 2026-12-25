import { ElMessage } from 'element-plus'

/** 开发模式：把当前账号 Token 复制到剪贴板；生产构建调用为空操作 */
export async function copyDevPocketToken(): Promise<void> {
  if (!import.meta.env.DEV)
    return
  const bridge = window.__desktop48Dev
  if (!bridge) {
    ElMessage.warning('开发调试桥未就绪')
    return
  }
  try {
    const result = await bridge.copyPocketToken()
    if (result.ok)
      ElMessage.success('已复制当前账号 Token')
    else
      ElMessage.warning(result.reason || '复制 Token 失败')
  }
  catch (error) {
    ElMessage.error(`复制 Token 失败：${error instanceof Error ? error.message : String(error)}`)
  }
}
