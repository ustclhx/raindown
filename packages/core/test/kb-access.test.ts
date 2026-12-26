import { describe, expect, test } from 'bun:test'
import {
  type KbReader,
  type KbRoleFacts,
  kbReaderOf,
  ownerView,
  p10Satisfied,
  publicView,
  readerOrLocal,
  researchVisible,
  researchWritable,
  type TrustedEntryRecord,
  viewFor,
} from '../src/kb/access.ts'
import type { Caller, Principal } from '../src/principals/types.ts'

const role = (over: Partial<KbRoleFacts> = {}): KbRoleFacts => ({
  id: 'aa',
  workspaces: ['ws/demo'],
  reads_external: false,
  can: [],
  ...over,
})
const principal = (over: Partial<Principal> = {}): Principal => ({
  id: 'aa',
  name: 'AA',
  kind: 'automated',
  owner: 'user',
  workspaces: ['ws/demo'],
  can: [],
  reads_external: false,
  claim_minutes: 120,
  ...over,
})
const credential = { id: 'c1', kind: 'automated' as const, delegate: false }

/** design D7 的八种身份：经上一步的调用方描述（`Caller`）或显式构造得到的读取上下文。 */
const IDENTITIES: [string, KbReader, boolean][] = [
  ['本人', kbReaderOf({ kind: 'user' }), true],
  [
    '能读外部内容的角色',
    kbReaderOf({ kind: 'role', principal: principal({ reads_external: true }), credential }),
    true,
  ],
  ['普通角色', kbReaderOf({ kind: 'role', principal: principal(), credential }), false],
  ['派工令牌', { kind: 'task', workspace: 'ws/demo' }, false],
  ['唤醒令牌', kbReaderOf({ kind: 'other', actor: 'wake:aa' } as Caller), false],
  ['其他本机身份', kbReaderOf({ kind: 'other', actor: 'codex' } as Caller), false],
  ['降级身份', kbReaderOf({ kind: 'other', actor: 'user-downgraded' } as Caller), false],
  ['本机未绑定会话', kbReaderOf(undefined), false],
]

describe('P11：外部调研只对本人与有资格的角色存在（逐行覆盖八种身份）', () => {
  for (const [name, reader, visible] of IDENTITIES) {
    test(name, () => {
      expect(researchVisible(reader, 'ws/demo')).toBe(visible)
      // 写：只有本人；能读外部内容的角色没有 kb_research 时也不能写。
      expect(researchWritable(reader, 'ws/demo')).toBe(name === '本人')
    })
  }
  test('项目范围外不可见；有资格角色开了 kb_research 才能写，范围外不能写', () => {
    const r: KbReader = {
      kind: 'role',
      principal: role({ reads_external: true, can: ['kb_research'] }),
    }
    expect(researchVisible(r, 'ws/other')).toBe(false)
    expect(researchWritable(r, 'ws/demo')).toBe(true)
    expect(researchWritable(r, 'ws/other')).toBe(false)
  })
  test('ws/global 的外部调研只有范围里写了 ws/global 的有资格角色看得见', () => {
    const without: KbReader = { kind: 'role', principal: role({ reads_external: true }) }
    const withGlobal: KbReader = {
      kind: 'role',
      principal: role({ reads_external: true, workspaces: ['ws/demo', 'ws/global'] }),
    }
    const plainWithGlobal: KbReader = {
      kind: 'role',
      principal: role({ workspaces: ['ws/global'] }),
    }
    expect(researchVisible(without, 'ws/global')).toBe(false)
    expect(researchVisible(withGlobal, 'ws/global')).toBe(true)
    expect(researchVisible(plainWithGlobal, 'ws/global')).toBe(false)
    expect(researchVisible({ kind: 'user' }, 'ws/global')).toBe(true)
  })
  test('缺省读取上下文按 local', () => {
    expect(readerOrLocal(undefined)).toEqual({ kind: 'local' })
    expect(readerOrLocal(null)).toEqual({ kind: 'local' })
    expect(researchVisible(undefined, 'ws/demo')).toBe(false)
    expect(ownerView(undefined)).toBe(false)
    expect(ownerView({ kind: 'user' })).toBe(true)
  })
})

describe('P10：开 kb_research 的角色必须能读外部内容', () => {
  test('四种组合', () => {
    expect(p10Satisfied({ can: ['kb_research'], reads_external: true })).toBe(true)
    expect(p10Satisfied({ can: ['kb_research'], reads_external: false })).toBe(false)
    expect(p10Satisfied({ can: ['data_query'], reads_external: false })).toBe(true)
    expect(p10Satisfied({ can: [], reads_external: true })).toBe(true)
  })
  test('手改绕过 P10 的角色写不了', () => {
    const r: KbReader = {
      kind: 'role',
      principal: role({ can: ['kb_research'], reads_external: false }),
    }
    expect(researchWritable(r, 'ws/demo')).toBe(false)
  })
})

describe('公开视图', () => {
  const R = 'research/demo/r-0123456789ab'
  const record = (sources: string[] | undefined, type = 'resource'): TrustedEntryRecord => ({
    id: 'internal/domains/example-com',
    tier: 'internal',
    header: {
      type,
      title: 'example.com',
      summary: '主站域名',
      workspace: 'ws/demo',
      ...(sources === undefined ? {} : { sources }),
      verified_on: null,
      resource_kind: 'domain',
    },
    body: '正文',
    raw_header: 'type: resource\n',
    digest: 'a'.repeat(64),
    bytes: 123,
    commit: 'b'.repeat(40),
    author: 'Raindown (user)',
  })
  test('不含原始头部、摘要、字节数、提交号、写入者', () => {
    const v = publicView(record(['用户确认（2026-12-01）']))
    expect(Object.keys(v).sort()).toEqual(['body', 'fields', 'id', 'summary', 'tier', 'title'])
    const text = JSON.stringify(v)
    for (const hidden of ['a'.repeat(64), 'b'.repeat(40), 'Raindown (user)', 'type: resource\n']) {
      expect(text.includes(hidden)).toBe(false)
    }
  })
  test('引用了外部调研的条目与只写了另一项的条目同形', () => {
    const a = publicView(record(['用户确认（2026-12-01）', R]))
    const b = publicView(record(['用户确认（2026-12-01）']))
    expect(JSON.stringify(a)).toBe(JSON.stringify(b))
    expect(a.fields.sources).toEqual(['用户确认（2026-12-01）'])
  })
  test('笔记过滤后没有出处就省略键，与没写出处的笔记同形', () => {
    const a = publicView(record([R], 'note'))
    const b = publicView(record(undefined, 'note'))
    expect('sources' in a.fields).toBe(false)
    expect(JSON.stringify(a)).toBe(JSON.stringify(b))
  })
  test('常见问法照给；被取代的只标 superseded，不带目标标识（看不看得到要另外判）', () => {
    const rec = record(['用户确认（2026-12-01）'])
    const v = publicView({
      ...rec,
      header: { ...rec.header, aliases: ['主站'], superseded_by: 'internal/other' },
    })
    expect([v.fields.aliases, v.fields.superseded]).toEqual([['主站'], true])
    expect(JSON.stringify(v).includes('internal/other')).toBe(false)
    expect('superseded' in publicView(rec).fields).toBe(false)
  })
  test('本人拿完整记录，其他读者拿公开视图', () => {
    const rec = record(['用户确认（2026-12-01）', R])
    expect(viewFor({ kind: 'user' }, rec)).toBe(rec)
    for (const [name, reader] of IDENTITIES) {
      if (name === '本人') continue
      expect(viewFor(reader, rec)).toEqual(publicView(rec))
    }
    expect(viewFor(undefined, rec)).toEqual(publicView(rec))
  })
})
