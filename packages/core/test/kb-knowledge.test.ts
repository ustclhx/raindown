import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { stringify } from 'yaml'
import { git } from '../src/git.ts'
import {
  EMPTY_KNOWLEDGE,
  type KnowledgeSnapshot,
  knowledgeSnapshots,
  NORMS_UNAVAILABLE_MESSAGE,
  normBudgetCheck,
  publicTaskKnowledge,
  type TaskKnowledge,
  taskKnowledgeOf,
  taskKnowledgeWriteProblem,
  UNAVAILABLE_KNOWLEDGE,
} from '../src/kb/knowledge.ts'
import {
  checkText,
  NORMS_SECTION_MAX_BYTES,
  type NormRecord,
  normsSectionBytes,
} from '../src/kb/norms.ts'
import { toEventOut } from '../src/ledger/protocol.ts'

/**
 * 规范与技能随任务固定的纯函数与快照（add-reviewed-knowledge 第 5 节，D8、D9、D15）。临时仓库不读任何全局配置。
 */

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@localhost',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@localhost',
}
const opts = { env: ENV }

const roots: string[] = []
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'raindown-kb-knowledge-'))
  roots.push(d)
  return d
}

function put(dir: string, path: string, content: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true })
  writeFileSync(join(dir, path), content)
}

async function run(dir: string, args: string[]): Promise<string> {
  const r = await git(dir, args, opts)
  if (r.code !== 0) throw new Error(`git ${args[0]} 失败`)
  return r.stdout.trim()
}

async function commitAll(dir: string): Promise<string> {
  await run(dir, ['add', '-A'])
  await run(dir, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'x'])
  return run(dir, ['rev-parse', 'HEAD'])
}

const norm = (over: Record<string, unknown> = {}, body = '结果单里写明怎么核对') =>
  `---\n${stringify({ title: '核对', summary: '写明怎么核对', version: 1, effective_on: '2026-12-01', owner: 'user', ...over })}---\n${body}\n`
const skill = (name: string, over: Record<string, unknown> = {}) =>
  `---\n${stringify({ name, description: '打个招呼', ...over })}---\n用法\n`

const DELIVERABLE = {
  name: 'general',
  spec: {
    checks: [
      { checker: 'required_fields', params: { fields: ['verification'] } },
      { checker: 'human_confirm' },
    ],
  },
} as unknown as Parameters<typeof taskKnowledgeOf>[1]['deliverable']

const input = (over: Partial<Parameters<typeof taskKnowledgeOf>[1]> = {}) => ({
  workspace: 'ws/demo',
  deliverable: DELIVERABLE,
  today: '2026-12-21',
  creator: { kind: 'user' as const },
  ...over,
})

describe('快照', () => {
  test('还没有提交时：ok、没有提交号；按提交缓存，新提交换一份；不是仓库时 unavailable', async () => {
    const brain = tempDir()
    await run(brain, ['init', '-q', '-b', 'main'])
    const snaps = knowledgeSnapshots(brain, opts)
    expect(await snaps.take()).toEqual(EMPTY_KNOWLEDGE)
    put(brain, 'norms/a.md', norm())
    const c1 = await commitAll(brain)
    const first = await snaps.take()
    const again = await snaps.take()
    expect(first === again).toBe(true)
    expect(first.state === 'ok' ? [first.commit, first.norms.map((n) => n.id)] : null).toEqual([
      c1,
      ['norms/a'],
    ])
    // 工作区里没提交的改动不进快照。
    put(brain, 'norms/a.md', norm({ version: 2 }))
    const uncommitted = await snaps.take()
    expect(uncommitted === first).toBe(true)
    const c2 = await commitAll(brain)
    const second = await snaps.take()
    expect(second.state === 'ok' ? [second.commit, second.norms[0]?.header.version] : null).toEqual(
      [c2, 2],
    )
    expect(await knowledgeSnapshots(tempDir(), opts).take()).toEqual({ state: 'unavailable' })
  })

  test('技能：合法的有固定记录（树编号）；项目从 metadata.workspace 取；不合法的没有固定记录', async () => {
    const brain = tempDir()
    await run(brain, ['init', '-q', '-b', 'main'])
    put(brain, 'skills/hello/SKILL.md', skill('hello', { metadata: { version: '3' } }))
    put(brain, 'skills/hello/scripts/hello.sh', 'echo hi\n')
    put(brain, 'skills/demo/SKILL.md', skill('demo', { metadata: { workspace: 'ws/demo' } }))
    put(brain, 'skills/broken/SKILL.md', '没有头部\n')
    await commitAll(brain)
    const snap = await knowledgeSnapshots(brain, opts).take()
    if (snap.state !== 'ok') throw new Error('快照不可用')
    const tree = await run(brain, ['rev-parse', 'HEAD:skills/hello'])
    expect(snap.skills.get('hello')).toEqual({
      name: 'hello',
      workspace: null,
      pin: {
        id: 'skills/hello',
        tree,
        version: 1,
        description: '打个招呼',
        workspace: 'ws/global',
      },
      run: null,
    })
    expect(snap.skills.get('demo')?.workspace).toBe('ws/demo')
    expect(snap.skills.get('broken')?.pin).toBeNull()
  })
})

describe('写坏的规范', () => {
  test('格式不对、超长、不是普通文件的都记下来，不带原文', async () => {
    const brain = tempDir()
    await run(brain, ['init', '-q', '-b', 'main'])
    put(brain, 'norms/good.md', norm())
    put(brain, 'norms/bad.md', norm({ check: '保密的写法', workspace: 'ws/demo' }))
    put(brain, 'norms/long.md', norm({}, 'x'.repeat(1501)))
    symlinkSync('good.md', join(brain, 'norms/link.md'))
    await commitAll(brain)
    const snap = await knowledgeSnapshots(brain, opts).take()
    if (snap.state !== 'ok') throw new Error('快照不可用')
    expect(snap.norms.map((n) => n.id)).toEqual(['norms/good'])
    expect(snap.norms_broken.map((n) => n.id)).toEqual(['norms/bad', 'norms/link', 'norms/long'])
    const [bad] = snap.norms_broken
    expect(bad?.header).toEqual({ workspace: 'ws/demo', effective_on: '2026-12-01' })
    expect(bad?.problem).toContain('check 只有三种写法')
    expect(JSON.stringify(snap.norms_broken)).not.toContain('保密的写法')
  })
})

describe('构造 knowledge', () => {
  const record = (id: string, over: Record<string, unknown> = {}, text = '正文'): NormRecord => ({
    id,
    header: {
      title: id,
      summary: id,
      version: 1,
      effective_on: '2026-12-01',
      owner: 'user',
      ...over,
    } as NormRecord['header'],
    text,
    digest: 'd'.repeat(64),
  })
  const pin = (name: string) => ({
    id: `skills/${name}`,
    tree: 'e'.repeat(40),
    version: null,
    description: name,
  })
  const snap = (
    norms: NormRecord[],
    skills: [string, string | null][] = [],
  ): KnowledgeSnapshot => ({
    state: 'ok',
    commit: 'c'.repeat(40),
    norms,
    norms_broken: [],
    notes: new Map(),
    skills: new Map(
      skills.map(([n, ws]) => [n, { name: n, workspace: ws, pin: pin(n), run: null }]),
    ),
  })

  test('按当天、项目与约定判适用；旧规范按提醒', () => {
    const s = snap([
      record('norms/a'),
      record('norms/b', { effective_on: '2027-12-22' }),
      record('norms/c', { workspace: 'ws/other' }),
      record('norms/d', { deliverables: ['review'] }),
      record('norms/e', { enforced_by: { checker: 'hub_probe' } }),
      record('norms/f', { check: { reviewer: 'editor' } }),
    ])
    const r = taskKnowledgeOf(s, input())
    if (!r.ok) throw new Error(r.error.code)
    expect(r.data.norms.map((n) => [n.id, checkText(n.check)])).toEqual([
      ['norms/a', '提醒，不拦'],
      ['norms/e', '提醒，不拦'],
      ['norms/f', '交后复核'],
    ])
    expect([r.data.state, r.data.commit, r.data.norms_omitted]).toEqual(['ok', 'c'.repeat(40), 0])
  })

  test('有带不上的：本人和角色被拒、写明是哪一条，看不出管哪个项目的不告诉角色；中枢照建，记进 norms_broken，不截短', () => {
    const long = 'x'.repeat(1300)
    const s = {
      ...snap(['a', 'b', 'c', 'd'].map((n) => record(`norms/${n}`, {}, long))),
      norms_broken: [{ id: 'norms/z', header: {}, placed: false, problem: 'check 写错了' }],
    } as KnowledgeSnapshot
    for (const creator of [
      { kind: 'user' as const },
      { kind: 'role' as const, workspaces: ['ws/demo'] },
    ]) {
      const refused = taskKnowledgeOf(s, input({ creator }))
      if (refused.ok) throw new Error('不该建成')
      expect([refused.error.kind, refused.error.code]).toEqual(['failure', 'norms_unclear'])
      expect(refused.error.message.includes('norms/z：check 写错了')).toBe(creator.kind === 'user')
      expect(JSON.stringify(refused.error).includes('norms/z')).toBe(creator.kind === 'user')
      expect(refused.error.message).toContain('norms/c：')
    }
    const r = taskKnowledgeOf(s, input({ creator: { kind: 'hub' } }))
    if (!r.ok || r.data.state !== 'ok') throw new Error('中枢该建成')
    expect([r.data.norms.length, r.data.norms_omitted]).toEqual([2, 2])
    expect(r.data.norms_broken?.map((n) => n.id)).toEqual(['norms/z', 'norms/c', 'norms/d'])
    expect(r.data.norms.every((n) => n.text === long)).toBe(true)
    expect(normsSectionBytes(r.data.norms, r.data.norms_omitted) <= NORMS_SECTION_MAX_BYTES).toBe(
      true,
    )
    expect(JSON.stringify(publicTaskKnowledge(r.data, () => true))).not.toContain('norms/z')
  })

  test('技能：存在、项目对、对建任务的人可见；读不到知识库时本人开不了、中枢照常', () => {
    const s = snap(
      [],
      [
        ['hello', null],
        ['demo', 'ws/demo'],
        ['other', 'ws/other'],
      ],
    )
    const names = (r: ReturnType<typeof taskKnowledgeOf>) =>
      r.ok ? r.data.skills.map((x) => x.id) : r.error.message
    expect(names(taskKnowledgeOf(s, input({ skills: ['hello', 'demo'] })))).toEqual([
      'skills/hello',
      'skills/demo',
    ])
    expect(names(taskKnowledgeOf(s, input({ skills: ['other'] })))).toBe('技能 other 不存在')
    expect(names(taskKnowledgeOf(s, input({ skills: ['nope'] })))).toBe('技能 nope 不存在')
    const role = { kind: 'role' as const, workspaces: ['ws/demo'] }
    expect(names(taskKnowledgeOf(s, input({ skills: ['hello'], creator: role })))).toBe(
      '技能 hello 不存在',
    )
    expect(names(taskKnowledgeOf(s, input({ skills: ['demo'], creator: role })))).toEqual([
      'skills/demo',
    ])
    const down: KnowledgeSnapshot = { state: 'unavailable' }
    expect(taskKnowledgeOf(down, input({ creator: { kind: 'hub' } }))).toEqual({
      ok: true,
      data: UNAVAILABLE_KNOWLEDGE,
    })
    const refused = taskKnowledgeOf(down, input())
    expect(refused.ok ? null : [refused.error.kind, refused.error.message]).toEqual([
      'retryable',
      NORMS_UNAVAILABLE_MESSAGE,
    ])
  })
})

describe('写入收口', () => {
  const ok: TaskKnowledge = { ...UNAVAILABLE_KNOWLEDGE }
  const delivery = (over: Record<string, unknown> = {}) => ({
    contract: { kind: 'delivery', ...over },
  })
  test('非试单交付任务必须带；试单不能带；技能与合同一致、不超过 3 个；规范整节不超过 3072', () => {
    const problem = (p: Parameters<typeof taskKnowledgeWriteProblem>[0]) =>
      taskKnowledgeWriteProblem(p) === null ? 'ok' : 'problem'
    const skillPin = (n: string) => ({
      id: `skills/${n}`,
      tree: 'e'.repeat(40),
      version: null,
      description: '',
      workspace: 'ws/global',
    })
    const withSkills = (names: string[]): TaskKnowledge => ({
      state: 'ok',
      commit: null,
      norms: [],
      norms_omitted: 0,
      skills: names.map(skillPin),
    })
    const bigNorm = {
      id: 'norms/a',
      version: 1,
      effective_on: '2026-12-01',
      digest: 'd'.repeat(64),
      text: 'x'.repeat(3100),
      check: { kind: 'human' as const },
    }
    expect([
      problem(delivery()),
      problem({ ...delivery(), knowledge: ok }),
      problem({ contract: { kind: 'delivery', trial: {} }, knowledge: ok }),
      problem({ contract: { kind: 'delivery', trial: {} } }),
      problem({ ...delivery({ skills: ['a'] }), knowledge: withSkills(['a']) }),
      problem({ ...delivery({ skills: ['a'] }), knowledge: withSkills(['b']) }),
      problem({ ...delivery(), knowledge: withSkills(['a']) }),
      problem({
        ...delivery({ skills: ['a', 'b', 'c', 'd'] }),
        knowledge: withSkills(['a', 'b', 'c', 'd']),
      }),
      problem({ ...delivery(), knowledge: { ...withSkills([]), norms: [bigNorm] } }),
    ]).toEqual(['problem', 'ok', 'problem', 'ok', 'ok', 'problem', 'problem', 'problem', 'problem'])
    expect(taskKnowledgeWriteProblem(delivery())).toContain('taskKnowledgeOf')
  })
})

describe('norm_budget_exceeded（第 6 节挂到批准与本人写入上）', () => {
  const rec = (id: string, over: Record<string, unknown>, bytes: number): NormRecord => ({
    id,
    header: {
      title: id,
      summary: id,
      version: 1,
      effective_on: '2026-12-01',
      owner: 'user',
      ...over,
    } as NormRecord['header'],
    text: 'x'.repeat(bytes),
    digest: 'd'.repeat(64),
  })
  test('全部规范当作同时生效：组合超了返回 409 码与每个超了的组合；没超是 ok', () => {
    expect(normBudgetCheck([rec('norms/a', {}, 1000)])).toEqual({ ok: true, data: null })
    const over = normBudgetCheck([
      rec('norms/a', {}, 1400),
      rec('norms/b', { effective_on: '2027-01-01' }, 1400),
      rec('norms/c', { workspace: 'ws/demo' }, 600),
    ])
    expect(over.ok).toBe(false)
    if (over.ok) return
    const details = over.error.details as {
      overflows: { workspace: string | null; over: number }[]
    }
    expect([over.error.code, details.overflows.map((o) => o.workspace)]).toEqual([
      'norm_budget_exceeded',
      ['ws/demo', null],
    ])
    expect(details.overflows[0]?.over ?? 0).toBeGreaterThan(0)
    expect(over.error.message.includes('超了')).toBe(true)
  })
})

describe('建单事件的出口', () => {
  test('本人看到提交号、树编号与摘要；角色与其他读者一律只看到公开形态', () => {
    const knowledge: TaskKnowledge = {
      state: 'ok',
      commit: 'c'.repeat(40),
      norms: [
        {
          id: 'norms/a',
          version: 1,
          effective_on: '2026-12-01',
          digest: 'd'.repeat(64),
          text: '写明怎么核对',
          check: { kind: 'human' },
        },
      ],
      norms_omitted: 0,
      skills: [{ id: 'skills/x', tree: 'e'.repeat(40), version: 'v2', description: '说明' }],
    }
    const event = {
      seq: 1,
      ts: '2026-12-23T00:00:00.000Z',
      type: 'task.created',
      workspace: 'ws/demo',
      task_id: 'tsk_a',
      actor: { kind: 'user' },
      payload: { knowledge },
    } as unknown as Parameters<typeof toEventOut>[0]
    const text = (reader: Parameters<typeof toEventOut>[1]) =>
      JSON.stringify(toEventOut(event, reader))
    const role = { kind: 'role', id: 'r', reads_external: false, can_read_object: true } as const
    const leaks = (t: string) => [
      t.includes('c'.repeat(40)),
      t.includes('d'.repeat(64)),
      t.includes('e'.repeat(40)),
    ]
    expect(leaks(text({ kind: 'user' }))).toEqual([true, true, true])
    expect(leaks(text(role))).toEqual([false, false, false])
    expect(leaks(text({ kind: 'other' }))).toEqual([false, false, false])
    expect(text(role).includes('写明怎么核对')).toBe(true)
  })
})
