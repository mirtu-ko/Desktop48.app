/** localStorage 键（带版本后缀：存量格式不兼容时换键即可，不必写迁移） */
export const FANPAI_PREF_STORAGE_KEY = 'fanpai:question-pref:v1'

/** 与 FanpaiComposer 的两组单选项同序：回答形式 1 文字 / 2 语音 / 3 视频 */
export const FANPAI_ANSWER_TYPES = [1, 2, 3] as const

/** 公开范围 1 公开 / 2 私密 / 3 匿名 */
export const FANPAI_VISIBILITIES = [1, 2, 3] as const

export interface FanpaiPreference {
  answerType: number
  type: number
}

function isKnownValue(value: unknown, allowed: readonly number[]): boolean {
  // 存量可能是字符串、null 或对象：一律过 Number() 再认，非整数与表外值都算脏
  const parsed = Number(value)
  return Number.isInteger(parsed) && allowed.includes(parsed)
}

/**
 * 解析存量偏好。两个字段各自校验：回答形式脏了不该连带清掉公开范围。
 * 任何解析失败都回空对象，由调用方回落到默认档。
 */
export function parseFanpaiPreference(raw: string | null | undefined): Partial<FanpaiPreference> {
  if (!raw)
    return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch {
    return {}
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    return {}
  const record = parsed as Record<string, unknown>
  const result: Partial<FanpaiPreference> = {}
  if (isKnownValue(record.answerType, FANPAI_ANSWER_TYPES))
    result.answerType = Number(record.answerType)
  if (isKnownValue(record.type, FANPAI_VISIBILITIES))
    result.type = Number(record.type)
  return result
}

/** 读取上次提交成功的偏好；无 localStorage（Node 测试）/ 隐私模式异常时回空对象 */
export function loadFanpaiPreference(): Partial<FanpaiPreference> {
  try {
    return parseFanpaiPreference(globalThis.localStorage?.getItem(FANPAI_PREF_STORAGE_KEY) ?? null)
  }
  catch {
    return {}
  }
}

/** 只记两个字段，不把界面状态一起写进去；写失败（配额 / 隐私模式）静默忽略 */
export function saveFanpaiPreference(preference: FanpaiPreference): void {
  try {
    const payload = JSON.stringify({ answerType: preference.answerType, type: preference.type })
    globalThis.localStorage?.setItem(FANPAI_PREF_STORAGE_KEY, payload)
  }
  catch {
    // 忽略存储配额 / 隐私模式异常
  }
}
