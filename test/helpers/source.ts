import { expect } from 'vitest'

/** 统一换行，避免 Windows 检出为 CRLF 时影响多行源码断言。 */
export function normalizeNewlines(source: string): string {
  return source.replace(/\r\n/g, '\n')
}

/**
 * 断言源码包含指定片段。
 * 失败时只输出预期片段，避免像 `expect(source).toContain(...)` 那样把整份源码（例如 Vue 单文件）打出来。
 */
export function expectSourceContains(source: string, snippet: string, message?: string): void {
  expect(source.includes(snippet), `${message ? `${message}\n` : ''}源码缺少预期片段：\n${snippet}`).toBe(true)
}

/** 断言源码不包含指定片段；失败时只输出该片段。 */
export function expectSourceNotContains(source: string, snippet: string, message?: string): void {
  expect(source.includes(snippet), `${message ? `${message}\n` : ''}源码不应包含片段：\n${snippet}`).toBe(false)
}

/** 每次新建 RegExp，避免调用方传入 /g 或 /y 正则时 lastIndex 残留影响后续断言。 */
function matches(source: string, pattern: RegExp): boolean {
  return new RegExp(pattern.source, pattern.flags).test(source)
}

/** 断言源码匹配指定正则；失败时只输出模式。 */
export function expectSourceMatch(source: string, pattern: RegExp, message?: string): void {
  expect(matches(source, pattern), `${message ? `${message}\n` : ''}源码未匹配模式：${pattern}`).toBe(true)
}

/** 断言源码不匹配指定正则；失败时只输出模式。 */
export function expectSourceNotMatch(source: string, pattern: RegExp, message?: string): void {
  expect(matches(source, pattern), `${message ? `${message}\n` : ''}源码不应匹配模式：${pattern}`).toBe(false)
}
