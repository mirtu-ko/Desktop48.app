import { formatPinyin, normalizeWeiboUid, pinyinLine, resolveMemberWeibo } from '@renderer/utils/member-text'
import { describe, expect, it } from 'vitest'

describe('formatPinyin（卡片第二行的姓名拼音）', () => {
  it('整串全小写的补词首大写', () => {
    expect(formatPinyin('zhang yuge')).toBe('Zhang Yuge')
    expect(formatPinyin('chen guanhui')).toBe('Chen Guanhui')
    expect(formatPinyin('wang zi')).toBe('Wang Zi')
  })

  it('已带大写的原样保留，不压平驼峰', () => {
    expect(formatPinyin('Ju JingYi')).toBe('Ju JingYi')
    expect(formatPinyin('Zhang Yuge')).toBe('Zhang Yuge')
  })

  it('只收空白、不改大小写（源数据里有 11 条双空格 / 首尾空格）', () => {
    expect(formatPinyin('Bian  JiaNing')).toBe('Bian JiaNing')
    expect(formatPinyin(' Cheng Yi ')).toBe('Cheng Yi')
  })

  it('空值一律返回空串，交由调用方回退 abbr', () => {
    expect(formatPinyin(undefined)).toBe('')
    expect(formatPinyin('')).toBe('')
    expect(formatPinyin('   ')).toBe('')
  })

  it('不含拉丁字母的值当脏数据丢弃（样本里有 "-" 占位与误填中文的团体条目）', () => {
    expect(formatPinyin('-')).toBe('')
    expect(formatPinyin('—')).toBe('')
    expect(formatPinyin('陆婷玉')).toBe('')
  })

  it('全大写同样规整成词首大写（当前数据没有，防御脏值）', () => {
    expect(formatPinyin('ZHANG YUGE')).toBe('Zhang Yuge')
  })

  it('幂等：搜索结果与展示文本共用的前提', () => {
    for (const raw of ['zhang yuge', 'Ju JingYi', 'Bian  JiaNing', 'ZHANG YUGE', '-', ''])
      expect(formatPinyin(formatPinyin(raw))).toBe(formatPinyin(raw))
  })
})

describe('pinyinLine（卡片第二行 / 搜索共用的文本）', () => {
  it('拼音优先，缺失回退缩写', () => {
    expect(pinyinLine({ pinyin: 'zhang yuge', abbr: 'zyg' })).toBe('Zhang Yuge')
    expect(pinyinLine({ pinyin: '', abbr: 'zyg' })).toBe('zyg')
    expect(pinyinLine({ pinyin: '-', abbr: 'zyg' })).toBe('zyg')
    expect(pinyinLine({ pinyin: '', abbr: '' })).toBe('')
  })
})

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
