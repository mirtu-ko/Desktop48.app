import { normalizeWeiboUid, resolveMemberWeibo } from '@renderer/utils/member-text'
import { describe, expect, it } from 'vitest'

describe('normalizeWeiboUid', () => {
  it('保留非 0 开头的纯数字 uid', () => {
    expect(normalizeWeiboUid('5460991756')).toBe('5460991756')
    expect(normalizeWeiboUid(' 123 ')).toBe('123')
    expect(normalizeWeiboUid(5460991756)).toBe('5460991756')
  })

  it.each([undefined, null, '', '   ', 0, '0', '000', '0123', '-', '--', '—', '/', 'null', '无', 'abc'])('过滤无效 uid (%j)', (raw) => {
    expect(normalizeWeiboUid(raw)).toBe('')
  })
})

describe('resolveMemberWeibo', () => {
  it('返回有效微博 uid 与名称', () => {
    expect(resolveMemberWeibo({ wbUid: '5460991756', wbName: 'SNH48-某成员' })).toEqual({
      uid: '5460991756',
      label: 'SNH48-某成员',
      url: 'https://weibo.com/u/5460991756',
    })
  })

  it('wbName 为空或无效占位时回退展示 uid', () => {
    expect(resolveMemberWeibo({ wbUid: ' 5460991756 ', wbName: '-' })).toEqual({
      uid: '5460991756',
      label: '5460991756',
      url: 'https://weibo.com/u/5460991756',
    })
    expect(resolveMemberWeibo({ wbUid: '123', wbName: '' })).toEqual({
      uid: '123',
      label: '123',
      url: 'https://weibo.com/u/123',
    })
  })

  it.each([
    null,
    undefined,
    { wbUid: '', wbName: 'SNH48-甲' },
    { wbUid: '   ', wbName: 'SNH48-甲' },
    { wbUid: '-', wbName: '-' },
    { wbUid: '--', wbName: '' },
    { wbUid: '—', wbName: '' },
    { wbUid: '/', wbName: '' },
    { wbUid: '0', wbName: '0' },
    { wbUid: '000', wbName: '' },
    { wbUid: '0123', wbName: '' },
    { wbUid: 'null', wbName: '' },
    { wbUid: '无', wbName: '' },
    { wbUid: '暂无', wbName: '' },
    { wbUid: 'abc', wbName: '' },
  ])('无效 wbUid (%j) 返回 null', (member) => {
    expect(resolveMemberWeibo(member)).toBeNull()
  })
})
