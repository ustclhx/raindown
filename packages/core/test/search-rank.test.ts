import { describe, expect, test } from 'bun:test'
import {
  bm25,
  FIELD_WEIGHTS,
  queryTerms,
  type RankDoc,
  rankDocs,
  termFrequencies,
  tokenize,
} from '../src/search/rank.ts'

/** 切词与打分（add-knowledge-finding D2）。例子都是编的。 */

const doc = (id: string, title: string, body = '', aliases = ''): RankDoc<string> => ({
  ref: id,
  id,
  fields: [
    { text: title, weight: FIELD_WEIGHTS.title },
    { text: aliases, weight: FIELD_WEIGHTS.aliases },
    { text: body, weight: FIELD_WEIGHTS.body },
  ],
})
const ids = (query: string, docs: RankDoc<string>[]) => rankDocs(query, docs).map((h) => h.id)

describe('切词', () => {
  test('拉丁字母与数字连续段成词、汉字相邻两字一组、单字就是它自己', () => {
    expect(tokenize('续费 registrar v2，到期前30天')).toEqual([
      '续费',
      'registrar',
      'v2',
      '到期',
      '期前',
      '30',
      '天',
    ])
    expect(tokenize('foo_bar-baz.example')).toEqual(['foo', 'bar', 'baz', 'example'])
    expect(tokenize('，。!? ')).toEqual([])
  })
  test('全角转半角、转小写；带声调的字母不拆；扩展区汉字按字不按编码单元', () => {
    expect(tokenize('ＡＰＩ　Ｋｅｙ１')).toEqual(['api', 'key1'])
    expect(tokenize('Cafe\u0301')).toEqual(['caf\u00e9'])
    expect(tokenize('\u{20000}\u{20001}\u{20002}')).toEqual([
      '\u{20000}\u{20001}',
      '\u{20001}\u{20002}',
    ])
  })
  test('查询的词去重；只有单字、单个字母或符号时没有词', () => {
    expect(queryTerms('续费 续费 a')).toEqual(['续费', 'a', '续', '费'])
    for (const q of ['域', 'a', '？！', '', '域 a']) expect(queryTerms(q)).toEqual([])
  })
})

describe('虚词与单个汉字', () => {
  test('列明的虚词不计；别的词照常；全是虚词时没有词', () => {
    expect(queryTerms('我怎么续费呢')).toEqual(['么续', '续费', '费呢', '续', '费'])
    for (const q of ['怎么', '为什么', '有没有']) expect(queryTerms(q)).toEqual([])
    for (const word of ['应用', '可用', '要点', '上线', '会员', '权限'])
      expect(queryTerms(word)).toContain(word)
  })
  test.each([
    ...[
      '过多',
      '所有',
      '都会',
      '会所',
      '可可',
      '被叫',
      '所得',
      '有向',
      '所在',
      '个别',
      '太太',
      '多地',
    ],
    ...['向上', '地方'],
  ])('由虚字组成的实词和别的词一起搜，两条都找得到：%s', (word) => {
    const docs = [doc('word', word), doc('rule', '规则'), doc('noise', '怎么还没有')]
    expect(ids(`${word} 规则`, docs).sort()).toEqual(['rule', 'word'])
  })
  test.each(['被叫 是谁', '会所 怎么走', '可可 价格', '所得 怎么算'])(
    '由虚字组成的实词和问法一起搜，只找到它：%s',
    (query) => {
      const docs = [doc('word', query.split(' ')[0] as string), doc('noise', '怎么还没有')]
      expect(ids(query, docs)).toEqual(['word'])
    },
  )
  test('只碰上虚词的不算命中', () => {
    const docs = [doc('noise', '怎么还没有'), doc('renew', '域名续费')]
    expect(ids('域名怎么续费', docs)).toEqual(['renew'])
  })
  test('共用一个字的排前面；只共用一个字的不返回', () => {
    const docs = [
      doc('a-plain', '订单', '编号规则'),
      doc('b-refund', '订单', '退款规则'),
      doc('c-only-char', '退货', '地址'),
    ]
    expect(ids('订单退钱', docs)).toEqual(['b-refund', 'a-plain'])
    expect(ids('退钱', docs)).toEqual([])
  })
  test('单个汉字的得分是整词的一半，也不算进长度', () => {
    const { tf, length } = termFrequencies([{ text: '退款', weight: 1 }])
    expect([...tf]).toEqual([
      ['退款', 1],
      ['退', 1],
      ['款', 1],
    ])
    expect(length).toBe(1)
    const stats = {
      docs: 3,
      avgLength: 1,
      df: new Map([
        ['退款', 1],
        ['退', 1],
      ]),
    }
    const word = bm25(tf, length, ['退款'], stats)
    expect(bm25(tf, length, ['退款', '退'], stats)).toBeCloseTo(word * 1.5, 10)
    expect(bm25(tf, length, ['退'], stats)).toBe(0)
  })
})

describe('打分', () => {
  test('手算的小例子：稀有词、重复词、全库都含的词', () => {
    // 三篇，长度都是 4（平均也是 4），所以长度那一项恰好是 1。
    const docs = [
      { ref: 1, id: 'a', fields: [{ text: 'all rare x1 x2', weight: 1 }] },
      { ref: 2, id: 'b', fields: [{ text: 'all twice twice y1', weight: 1 }] },
      { ref: 3, id: 'c', fields: [{ text: 'all z1 z2 z3', weight: 1 }] },
    ]
    const score = (q: string) =>
      Object.fromEntries(rankDocs(q, docs).map((h) => [h.id, Number(h.score.toFixed(6))]))
    // ln(1 + (3 - 1 + 0.5) / (1 + 0.5)) = ln(8/3)；词频 1：× 2.2 / 2.2。
    expect(score('rare')).toEqual({ a: 0.980829 })
    // 词频 2：× 4.4 / 3.2 = 1.375。
    expect(score('twice')).toEqual({ b: 1.34864 })
    // 全库都含：ln(1 + 0.5 / 3.5) = ln(8/7)，很小但不是负数。
    expect(score('all')).toEqual({ a: 0.133531, b: 0.133531, c: 0.133531 })
    expect(score('all rare')).toEqual({ a: 1.114361, b: 0.133531, c: 0.133531 })
  })

  test('从词频与统计直接算，和一批文档一起算逐位相同（检索从词表取行走这条路）', () => {
    const docs = [
      doc('a', '域名续费流程', '到期前 30 天在 registrar 后台续费'),
      doc('b', '域名清单', '三个域名'),
      doc('c', '周报', '本周续费了一次'),
    ]
    const query = '域名快到期了要怎么续费'
    const terms = queryTerms(query)
    const counted = docs.map((d) => termFrequencies(d.fields))
    const stats = {
      docs: docs.length,
      avgLength: counted.reduce((n, c) => n + c.length, 0) / docs.length,
      df: new Map(terms.map((t) => [t, counted.filter((c) => c.tf.has(t)).length])),
    }
    const direct = new Map(
      docs.map((d, i) => {
        const c = counted[i] as (typeof counted)[number]
        return [d.id, bm25(c.tf, c.length, terms, stats)]
      }),
    )
    const ranked = rankDocs(query, docs)
    expect(ranked.length).toBe(3)
    for (const h of ranked) expect(h.score).toBe(direct.get(h.id) as number)
  })

  test('标题与常见问法重于正文；权重只乘词频，不算进长度', () => {
    const { tf, length } = termFrequencies(doc('a', 'cat', 'cat dog').fields)
    expect([tf.get('cat'), tf.get('dog'), length]).toEqual([4, 1, 3])
    expect(
      ids('退款', [
        doc('body', '其他', '退款'),
        doc('title', '退款'),
        doc('alias', '其他', '', '退款'),
      ]),
    ).toEqual(['title', 'alias', 'body'])
  })

  test('没有文档、没有词都不出错，同分按标识排', () => {
    expect(rankDocs('退款', [])).toEqual([])
    expect(bm25(new Map(), 0, ['退款'], { docs: 0, avgLength: 0, df: new Map() })).toBe(0)
    expect(ids('退款', [doc('b', '退款'), doc('a', '退款')])).toEqual(['a', 'b'])
  })
})

describe('找得到', () => {
  test('多个词和整句都排在只碰巧含"域名"的前面', () => {
    const docs = [
      doc('a-list', '域名清单', '三个域名'),
      doc('renew', '域名续费流程', '到期前 30 天在 registrar 后台续费'),
    ]
    for (const q of ['续费 registrar', '域名快到期了要怎么续费'])
      expect(ids(q, docs)[0]).toBe('renew')
  })
  test('只写在常见问法里的话搜得到', () => {
    const docs = [doc('a', '售后规则', '七个工作日', '退款多久到账'), doc('b', '周报', '无')]
    expect(ids('退款多久到账', docs)).toEqual(['a'])
  })
  test('半个英文单词、单个汉字、纯符号退回整串子串；有按词命中的就不退', () => {
    const docs = [doc('a', '检查器', '用 KumiChecker 跑'), doc('b', '域名', '100% 完成')]
    expect(ids('ｋｕｍｉ', docs)).toEqual(['a'])
    expect(ids('域', docs)).toEqual(['b'])
    expect(ids('%', docs)).toEqual(['b'])
    expect(ids('  ', docs)).toEqual([])
    expect(ids('kumi', [...docs, doc('c', 'kumi')])).toEqual(['c'])
  })
})
