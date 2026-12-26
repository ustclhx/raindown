import { beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import type { KbReader } from '../src/kb/access.ts'
import { readKnowledgeAt, taskKnowledgeOf } from '../src/kb/knowledge.ts'
import { DEFAULT_NORM_LABELS } from '../src/kb/norms.ts'
import { supersededFields } from '../src/kb/superseded.ts'
import { getEntry, queryIndex } from '../src/search/index-db.ts'
import { renderEntry, transferResource, writeEntry } from '../src/write/api.ts'
import { commitWrite } from '../src/write/commit.ts'
import { writeKnowledge } from '../src/write/knowledge.ts'
import {
  commitCount,
  initTempHome,
  internalHeaderOf,
  normHeaderOf,
  skillHeaderOf,
  writeWorkspace,
} from './helpers.ts'

/** 取代关系（add-knowledge-finding D1；knowledge-tiers"被取代的内容"）：写时核对、读时再判。 */

const DEMO = 'ws/demo'
const OTHER = 'ws/other'
const note = (over: Record<string, unknown> = {}) =>
  renderEntry(internalHeaderOf('note', { workspace: DEMO, ...over }), '正文\n')
const role = (...workspaces: string[]): KbReader => ({
  kind: 'role',
  principal: { id: 'aa', workspaces, reads_external: false, can: [] },
})

let home = ''
const write = (id: string, content: string | null) =>
  writeKnowledge(home, { id, content }, { actor: 'user' })
const must = async (id: string, content: string | null) => {
  const r = await write(id, content)
  if (!r.ok) throw new Error(r.error.message)
}
/** 被拒：错误码、说明，知识库没有新提交。 */
async function refused(run: () => Promise<{ ok: boolean; error?: unknown }>): Promise<string> {
  const before = await commitCount(join(home, 'brain'))
  const r = (await run()) as { ok: boolean; error?: { code: string; message: string } }
  expect([r.ok, r.error?.code]).toEqual([false, 'validation_failed'])
  expect(await commitCount(join(home, 'brain'))).toBe(before)
  return r.error?.message ?? ''
}

beforeAll(async () => {
  home = await initTempHome('raindown-superseded-')
  for (const id of ['demo', 'other']) {
    writeWorkspace(home, id, { id, kind: 'product', name: id, description: 'd', repos: [] })
  }
  const skill = skillHeaderOf('deploy', { metadata: { workspace: DEMO } })
  const res = internalHeaderOf('resource', { workspace: DEMO })
  const files: Record<string, string> = {
    'internal/r-new.md': renderEntry(res, '正文\n'),
    'internal/r-old.md': renderEntry(
      {
        ...res,
        superseded_by: 'internal/r-new',
        sources: ['internal/r-new', '用户确认（2026-12-01）', 'internal/r-new-2'],
      },
      '旧的\n',
    ),
    'internal/r-own.md': renderEntry({ ...res, superseded: true }, '现行的\n'),
    'internal/b.md': note({ title: '新规矩' }),
    'internal/far.md': note({ workspace: OTHER }),
    'internal/global.md': renderEntry(internalHeaderOf('note'), '正文\n'),
    'skills/deploy/SKILL.md': renderEntry(skill, '步骤\n'),
    'internal/c1.md': note(),
    'internal/c2.md': note({ superseded_by: 'internal/c1' }),
  }
  const seeded = await commitWrite(
    home,
    {
      repo: 'brain',
      op: 'write',
      summary: '样例',
      files: Object.entries(files).map(([path, content]) => ({ op: 'create', path, content })),
    },
    { actor: 'user' },
  )
  if (!seeded.ok) throw new Error(seeded.error.message)
})

describe('写时核对', () => {
  test('不存在、自己、另一个项目、绕成一圈都拒绝并写明是哪一种', async () => {
    const by = (id: string) => note({ superseded_by: id })
    const messages = [
      await refused(() => write('internal/a', by('internal/nope'))),
      await refused(() => write('internal/a', by('internal/a'))),
      await refused(() => write('internal/a', by('internal/far'))),
      await refused(() => write('internal/a', by('internal/global'))),
    ]
    const want = ['不存在', '自己', '另一个项目', '另一个项目']
    expect(messages.map((m, i) => m.includes(want[i] as string))).toEqual([true, true, true, true])
  })

  test('连着取代放行；最后绕回来的拒绝', async () => {
    await must('internal/c3', note({ superseded_by: 'internal/c2' }))
    const text = await refused(() => write('internal/c1', note({ superseded_by: 'internal/c3' })))
    expect(text.includes('一圈')).toBe(true)
  })

  test('能指向技能；决策要同时写 status: superseded', async () => {
    await must('internal/s', note({ superseded_by: 'skills/deploy' }))
    const decision = (status: string) =>
      renderEntry(
        internalHeaderOf('decision', { workspace: DEMO, status, superseded_by: 'internal/b' }),
        '正文\n',
      )
    await refused(() => write('internal/dec', decision('approved')))
    await must('internal/dec', decision('superseded'))
  })

  test('统一写入口同一套规则：单条写、一次写两条互相取代、资源转项目', async () => {
    const header = internalHeaderOf('note', { workspace: DEMO, superseded_by: 'internal/nope' })
    await refused(() =>
      writeEntry(home, { id: 'internal/e', frontmatter: header }, { actor: 'user' }),
    )
    const pair = (a: string, b: string) => ({
      repo: 'brain' as const,
      op: 'write' as const,
      summary: '两条',
      files: [
        { op: 'create' as const, path: 'internal/p1.md', content: a },
        { op: 'create' as const, path: 'internal/p2.md', content: b },
      ],
    })
    const p2 = note({ superseded_by: 'internal/p1' })
    await refused(() =>
      commitWrite(home, pair(note({ superseded_by: 'internal/p2' }), p2), { actor: 'user' }),
    )
    expect((await commitWrite(home, pair(note(), p2), { actor: 'user' })).ok).toBe(true)

    const resource = (over = {}) =>
      renderEntry(internalHeaderOf('resource', { workspace: DEMO, ...over }), '正文\n')
    await must('internal/res', resource({ superseded_by: 'internal/b' }))
    const text = await refused(() =>
      transferResource(home, { resource: 'internal/res', workspace: OTHER }, { actor: 'user' }),
    )
    expect(text.includes('另一个项目')).toBe(true)
  })

  test('常见问法 13 项拒绝、3 项写入；规范加了常见问法也要加版本，问法不进任务带的规范', async () => {
    const aliases = Array.from({ length: 13 }, (_, i) => `问法 ${i}`)
    const text = await refused(() => write('internal/al', note({ aliases })))
    expect(text.includes('最多 12 项')).toBe(true)
    await must('internal/al', note({ aliases: aliases.slice(0, 3) }))

    const norm = (over: Record<string, unknown>) =>
      renderEntry(normHeaderOf({ effective_on: '2026-01-01', ...over }), '规范正文\n')
    await must('norms/x', norm({ version: 1 }))
    await refused(() => write('norms/x', norm({ version: 1, aliases: ['独有问法'] })))
    const written = await write('norms/x', norm({ version: 2, aliases: ['独有问法'] }))
    if (!written.ok) throw new Error(written.error.message)
    const snap = await readKnowledgeAt(join(home, 'brain'), written.data.sha)
    if (!snap.ok) throw new Error(snap.error.message)
    const k = taskKnowledgeOf(snap.data, {
      workspace: DEMO,
      deliverable: { name: 'any', spec: { checks: [] } } as never,
      today: '2026-12-26',
      policyActions: new Set(),
      creator: { kind: 'user' },
      labels: DEFAULT_NORM_LABELS,
    })
    if (!k.ok) throw new Error(k.error.message)
    expect(k.data.norms.map((n) => [n.id, n.version])).toEqual([['norms/x', 2]])
    expect(JSON.stringify(k.data).includes('独有问法')).toBe(false)
  })
})

describe('读时再判', () => {
  const fields = async (id: string, reader: KbReader) => {
    const r = await getEntry(home, id, reader)
    if (!r.ok) throw new Error(r.error.message)
    const f = (r.data as { fields: Record<string, unknown> }).fields
    return [f.superseded, f.superseded_by]
  }
  const sourcesOf = async (reader: KbReader) => {
    const r = await getEntry(home, 'internal/r-old', reader)
    return r.ok ? (r.data as { fields: { sources?: string[] } }).fields.sources : r.error.code
  }
  const LEFT = ['用户确认（2026-12-01）', 'internal/r-new-2']
  const ALL = ['internal/r-new', ...LEFT]

  test('看得到目标时给标识；目标换了项目或删了，非本人只看到已被取代，两种返回相同', async () => {
    const demo = role(DEMO)
    expect(await fields('internal/r-old', demo)).toEqual([true, 'internal/r-new'])
    expect(await sourcesOf(demo)).toEqual(ALL)
    expect(await fields('internal/r-new', demo)).toEqual([undefined, undefined])

    const moved = await transferResource(
      home,
      { resource: 'internal/r-new', workspace: OTHER },
      {
        actor: 'user',
      },
    )
    if (!moved.ok) throw new Error(moved.error.message)
    const afterMove = JSON.stringify(await getEntry(home, 'internal/r-old', demo))
    expect(await fields('internal/r-old', demo)).toEqual([true, undefined])
    // 出处里也写着同一个目标，一起去掉；名字只是开头相同的另一条留着。
    expect(await sourcesOf(demo)).toEqual(LEFT)
    expect(afterMove.includes('"internal/r-new"')).toBe(false)
    expect(await sourcesOf(role(DEMO, OTHER))).toEqual(ALL)
    expect(await sourcesOf({ kind: 'user' })).toEqual(ALL)
    // 字段索引里没有这个标识：按出处查，别的出处查得到，它查不到。
    const query = async (source: string) => {
      const r = await queryIndex(home, [`sources=${source}`], demo)
      return r.ok ? JSON.stringify(r.data).includes('internal/r-old') : r.error.code
    }
    expect([await query('internal/r-new-2'), await query('internal/r-new')]).toEqual([true, false])
    expect(await fields('internal/r-old', role(DEMO, OTHER))).toEqual([true, 'internal/r-new'])

    await must('internal/r-new', null)
    expect(JSON.stringify(await getEntry(home, 'internal/r-old', demo))).toBe(afterMove)
    expect(await fields('internal/r-old', { kind: 'local' })).toEqual([true, undefined])
    expect(await fields('internal/r-old', { kind: 'user' })).toEqual([true, 'internal/r-new'])
  })

  test('资源自己写的 superseded 不算数：现行的读回来没有标记，按它也查不到；原始头部照旧', async () => {
    for (const reader of [role(DEMO), { kind: 'user' } as const]) {
      expect(await fields('internal/r-own', reader)).toEqual([undefined, undefined])
    }
    const owner = await getEntry(home, 'internal/r-own', { kind: 'user' })
    expect(JSON.stringify(owner).includes('superseded: true')).toBe(true)
    const r = await queryIndex(home, ['superseded=true'], role(DEMO))
    expect([
      r.ok,
      JSON.stringify(r).includes('r-own'),
      JSON.stringify(r).includes('r-old'),
    ]).toEqual([true, false, true])
  })

  test('没写目标的被取代决策只有标记；现行条目什么都不加', () => {
    const of = (header: Record<string, unknown>) =>
      supersededFields({ tier: 'internal', header } as never, null, role(DEMO))
    expect(of(internalHeaderOf('decision', { status: 'superseded' }))).toEqual({ superseded: true })
    expect(of(internalHeaderOf('decision', { status: 'rejected' }))).toEqual({})
  })
})
