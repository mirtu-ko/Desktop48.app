import { describe, expect, it } from 'vitest'
import { extractSiguaCode, SIGUA_LOGIN_BRIDGE_METHOD } from '../src/common/sigua-login'

describe('extractSiguaCode', () => {
  it('解析 dsbridge 包装后的 {data:{code}} 并 trim', () => {
    const args = JSON.stringify({ data: { code: '  oauth-code  ', validationType: 'sgLogin' } })
    expect(extractSiguaCode(SIGUA_LOGIN_BRIDGE_METHOD, args)).toBe('oauth-code')
  })

  it('兼容未包装的 {code}', () => {
    expect(extractSiguaCode(SIGUA_LOGIN_BRIDGE_METHOD, JSON.stringify({ code: 'abc' }))).toBe('abc')
  })

  it('忽略非登录 bridge 方法与非法 JSON', () => {
    expect(extractSiguaCode('snhSiguaBindParams', JSON.stringify({ data: { code: 'abc' } }))).toBe('')
    expect(extractSiguaCode(SIGUA_LOGIN_BRIDGE_METHOD, 'not-json')).toBe('')
    expect(extractSiguaCode(SIGUA_LOGIN_BRIDGE_METHOD, JSON.stringify({ data: {} }))).toBe('')
    expect(extractSiguaCode(SIGUA_LOGIN_BRIDGE_METHOD, JSON.stringify({ code: 42 }))).toBe('')
  })
})
