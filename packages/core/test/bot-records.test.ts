import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type BotAnswersConfig,
  PROGRESS_FAILURES,
  type ReadBudget,
  readRecords,
  recordsBudget,
  recordsFailureText,
} from '../src/index.ts'
import {
  answersConfig,
  askData,
  type FakePlatform,
  fakePlatform,
  givesRecords,
  OWNER,
  record,
} from './bot-progress-helpers.ts'
import { fakeStripeKey } from './helpers.ts'

/** 读一个事项的记录（add-platform-signoff D2、D4、D5）：一页怎么读、对不上怎么办、哪些算本人。 */

setDefaultTimeout(30_000)
const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})
function platform(): FakePlatform {
  const root = mkdtempSync(join(tmpdir(), 'raindown-records-'))
  roots.push(root)
  return fakePlatform(root)
}
const AT = '2026-12-20T08:00:00.000Z'
const read = (
  p: FakePlatform,
  o: { over?: Partial<BotAnswersConfig>; after?: string; budget?: ReadBudget; item?: string } = {},
) =>
  readRecords(
    answersConfig(p, o.over),
    o.item ?? 'i-1',
    o.after ?? null,
    o.budget ?? recordsBudget(),
  )
/** 只有一条记录的一页，读出来的那一条或原因。 */
async function one(entry: unknown, over?: Partial<BotAnswersConfig>) {
  const p = platform()
  p.gives('show-i-1', { result: { events: [entry] } })
  const r = await read(p, over === undefined ? {} : { over })
  return r.ok ? r.records[0] : r.reason
}

describe('读一页', () => {
  test('提问、答题和别的记录各读成什么样；从某条之后接着读', async () => {
    const p = platform()
    givesRecords(
      p,
      'i-1',
      [record(1, AT), record('e-2', AT, askData('可以吗？'))],
      [record('e-3', AT, { answers: 'e-2', text: ' 通过 ' }, OWNER)],
    )
    const plain = { at: AT, by_owner: false, questions: [], answers: null, text: null }
    const options = ['通过', '要改'].map((label) => ({ label, extra: false }))
    expect(await read(p)).toEqual({
      ok: true,
      records: [
        { ...plain, id: '1' },
        { ...plain, id: 'e-2', questions: [{ prompt: '可以吗？', options }] },
      ],
    })
    expect(await read(p, { after: 'e-2' })).toEqual({
      ok: true,
      records: [{ ...plain, id: 'e-3', by_owner: true, answers: 'e-2', text: ' 通过 ' }],
    })
    expect(await read(p, { after: 'e-3' })).toEqual({ ok: true, records: [] })
    expect(p.calls()).toEqual(['show-i-1', 'show-i-1-e-2', 'show-i-1-e-3'])
  })

  test('时间换成账本的格式；认不出来的，这一页不收', async () => {
    const cases: [unknown, unknown][] = [
      ['2026-12-20T16:00:00+08:00', AT],
      ['2026-12-20T08:00Z', 'field_invalid'],
      [Date.parse(AT), AT],
      [Date.parse(AT) / 1000, AT],
      ['2026-12-20 08:00:00', 'field_invalid'],
      ['2026-12-20T08:00:00', 'field_invalid'],
      [null, 'field_missing'],
    ]
    for (const [given, want] of cases) {
      const r = await one(record('e-1', given))
      expect([given, typeof r === 'object' ? r.at : r]).toEqual([given, want])
    }
  })

  test('登记的字段对不上就是没读到，不当成没有回答', async () => {
    const q = (questions: unknown) => record('e-1', AT, { ask: { questions } })
    const good = { prompt: '可以吗？', options: [{ label: '通过' }] }
    const cases: [string, unknown, string][] = [
      ['没有编号', record(undefined, AT), 'field_missing'],
      ['编号不能放进命令', record('--all', AT), 'field_invalid'],
      ['编号是别的东西', record({}, AT), 'field_invalid'],
      ['记录不是对象', 'e-1', 'field_invalid'],
      ['题不是列表', q({}), 'field_invalid'],
      ['两题里有一题是空的', q([good, null]), 'field_missing'],
      ['题面没有值', q([{ options: [] }]), 'field_missing'],
      ['题面不是文字', q([{ ...good, prompt: 1 }]), 'field_invalid'],
      ['选项没有名称', q([{ ...good, options: [{ name: '通过' }] }]), 'field_missing'],
      ['选项只是文字', q([{ ...good, options: ['通过'] }]), 'field_invalid'],
      ['选项里有空的', q([{ ...good, options: [{ label: '通过' }, null] }]), 'field_missing'],
      ['答哪题不是编号', record('e-1', AT, { answers: true }), 'field_invalid'],
      ['答复不是文字', record('e-1', AT, { answers: 'e-0', text: ['通过'] }), 'field_invalid'],
      ['往文字里取字段', record('e-1', AT, '通过'), 'field_invalid'],
    ]
    for (const [name, entry, want] of cases) expect([name, await one(entry)]).toEqual([name, want])
    const p = platform()
    p.gives('show-i-1', { result: { items: [] } })
    expect(await read(p)).toEqual({ ok: false, reason: 'items_missing' })
  })

  test('选项除了名称还有内容就标出来；空的不算', async () => {
    const extra = async (option: object, label = 'label') => {
      const fields = { ...answersConfig({ command: () => [] }).fields, label }
      const r = await one(record('e-1', AT, askData('可以吗？', [option])), { fields })
      return typeof r === 'object' ? r.questions[0]?.options[0]?.extra : r
    }
    expect(await extra({ label: '通过', description: null, hint: '' })).toBe(false)
    expect(await extra({ label: '通过', description: '其实是删掉' })).toBe(true)
    expect(await extra({ label: '通过', recommended: false })).toBe(true)
    expect(await extra({ show: { name: '通过' } }, 'show.name')).toBe(false)
    expect(await extra({ show: { name: '通过', note: '说明' } }, 'show.name')).toBe(true)
  })

  test('编号重复、又给出读过的那条：这一页不收', async () => {
    const p = platform()
    p.gives('show-i-1', { result: { events: [record('e-1', AT), record('e-1', AT)] } })
    p.gives('show-i-1-e-1', { result: { events: [record('e-1', AT), record('e-2', AT)] } })
    expect(await read(p)).toEqual({ ok: false, reason: 'duplicate_conflict' })
    expect(await read(p, { after: 'e-1' })).toEqual({ ok: false, reason: 'cursor_invalid' })
  })
})

describe('是不是本人', () => {
  test('逐项相符才算；位置缺了、为空、类型不对都不算，这一页照样读到', async () => {
    const cases: [unknown, boolean][] = [
      [{ kind: 'owner' }, true],
      [{ kind: 'owner', device: null }, true],
      [{ kind: 'owner', device: 'demo-phone' }, true],
      [{ kind: 'owner', device: 'other-phone' }, false],
      [{ kind: 'owner', device: 1 }, false],
      [{ kind: 'bot' }, false],
      [{ kind: ['owner'] }, false],
      [{ kind: null }, false],
      [{ device: 'demo-phone' }, false],
      [{}, false],
      // 多出没登记的字段，哪怕是空的。
      [{ kind: 'owner', via: 'cli' }, false],
      [{ kind: 'owner', via: null }, false],
      [undefined, false],
      [null, false],
      ['owner', false],
      [[{ kind: 'owner' }], false],
    ]
    const p = platform()
    const entries = cases.map(([actor], i) => ({ id: i + 1, at: AT, actor }))
    p.gives('show-i-1', { result: { events: entries } })
    const r = await read(p)
    if (!r.ok) throw new Error(r.reason)
    expect(r.records.map((x, i) => [cases[i]?.[0], x.by_owner])).toEqual(cases)
    // 位置在一层里面、外面那层是文字。
    const owner = { at: 'data.by', only: { kind: ['owner'] } }
    const fields = { ...answersConfig(p).fields, questions: 'q[]', answers: 'a', text: 't' }
    expect(await one(record('e-1', AT, '文字'), { owner, fields })).toMatchObject({
      by_owner: false,
    })
  })
})

describe('一轮的上限', () => {
  test('读一页扣一条命令和它输出的字节；用完了就不再运行', async () => {
    const p = platform()
    givesRecords(p, 'i-1', [record('e-1', AT)])
    const size = Buffer.byteLength(JSON.stringify({ result: { events: [record('e-1', AT)] } }))
    const budget = { ...recordsBudget(), commands: 2, bytes: size + 1000 }
    expect((await read(p, { budget })).ok).toBe(true)
    expect([budget.commands, budget.bytes]).toEqual([1, 1000])
    expect((await read(p, { budget, after: 'e-1' })).ok).toBe(true)
    expect(await read(p, { budget })).toEqual({ ok: false, reason: 'too_many_pages' })
    for (const [over, reason] of [
      [{ bytes: 0 }, 'output_too_large'],
      [{ deadline: Date.now() - 1 }, 'timeout'],
      [{ signal: AbortSignal.abort() }, 'stopped'],
    ] as const) {
      expect(await read(p, { budget: { ...recordsBudget(), ...over } })).toEqual({
        ok: false,
        reason,
      })
    }
    expect(p.calls()).toHaveLength(2)
    // 输出超过剩下的字节：停在半路，也扣掉。
    const small = { ...recordsBudget(), bytes: size - 1 }
    expect(await read(p, { budget: small })).toEqual({ ok: false, reason: 'output_too_large' })
    expect(small.bytes).toBeLessThan(0)
  })

  test('记录编号、答的是哪条的编号像密钥：这一页不收；也不拿它接着读', async () => {
    const key = fakeStripeKey()
    for (const entry of [record(key, AT), record('e-1', AT, { answers: key, text: '通过' })])
      expect(await one(entry)).toBe('field_invalid')
    const p = platform()
    expect(await read(p, { after: key })).toEqual({ ok: false, reason: 'field_invalid' })
    expect(recordsFailureText('field_invalid')).toContain('像密钥')
  })

  test('事项编号不能用的不运行：像选项、像密钥、被换成了摘要', async () => {
    const p = platform()
    givesRecords(p, 'i-1', [record('e-1', AT)])
    for (const item of ['--all', '有 空格', fakeStripeKey(), `sha256:${'a'.repeat(64)}`]) {
      expect([item, await read(p, { item })]).toEqual([
        item,
        { ok: false, reason: 'field_invalid' },
      ])
    }
    expect((await read(p)).ok).toBe(true)
    expect(p.calls()).toEqual(['show-i-1'])
  })

  test('程序报错、输出不是 JSON：给原因，不带输出；每种原因都有说明', async () => {
    const p = platform()
    expect(await read(p)).toEqual({ ok: false, reason: 'command_failed' })
    p.gives('show-i-1', '不是 JSON')
    expect(await read(p)).toEqual({ ok: false, reason: 'output_invalid' })
    for (const reason of PROGRESS_FAILURES)
      expect(recordsFailureText(reason)).not.toContain('undefined')
  })
})
