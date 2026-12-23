import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathReadable, scanHomeBrain } from '../src/entries.ts'
import {
  classifyBrainPath,
  classifyEntryId,
  entryIdToPath,
  getEntry,
  pathToEntryId,
  queryIndex,
  readFileAt,
  readPatrolTree,
  runDoctor,
  searchIndex,
  validateBrain,
} from '../src/index.ts'
import { validateKbFile } from '../src/kb/schema.ts'
import { hasUncommitted, patrolHeadCommit } from '../src/validate.ts'
import { commitWrite } from '../src/write/commit.ts'
import { cleanup, codeOf, data, registered } from './bot-archive-helpers.ts'
import { doctorOptions } from './doctor-helpers.ts'
import { isolateHub, writeText } from './helpers.ts'

/** 存档不是知识（add-bot-archive D1；knowledge-tiers"存档不是知识"）。 */

setDefaultTimeout(60_000)
const restores: (() => void)[] = []
afterEach(() => {
  for (const r of restores.splice(0)) r()
  cleanup()
})

const NAMES = [
  'bots/demo-bot/MEMORY.md',
  'bots/demo-bot/记忆/今天 的事.md',
  `bots/demo-bot/${'长'.repeat(300)}.md`,
  'bots/demo-bot/skills/x/run.sh',
  'bots/demo-bot/a\\b\u0007.md',
  'bots/readme.md',
]

describe('路径分类', () => {
  test('bots/ 下的一切（中文、空格、长名）都是存档；大小写变体和绕路的仍是旧格式', () => {
    for (const p of NAMES) {
      expect(classifyBrainPath(p)).toEqual({ kind: 'bot_archive' })
      expect(pathToEntryId(p)).toBeNull()
      expect(validateKbFile(p, 'x').ok).toBe(false)
    }
    for (const p of [
      'Bots/demo/MEMORY.md',
      'BOTS/x.md',
      'bots.md',
      'bots',
      'bots/../norms/x.md',
      'bots//x.md',
    ])
      expect(classifyBrainPath(p)).toEqual({ kind: 'legacy' })
    for (const id of ['bots/demo-bot/MEMORY', 'bots/demo-bot/MEMORY.md']) {
      expect(classifyEntryId(id)).toBeNull()
      expect(entryIdToPath(id)).toBeNull()
    }
  })
})

test('检索、读取、查询、巡检、doctor、知识写入都当它不存在', async () => {
  const w = await registered()
  restores.push(isolateHub(w.home))
  const doctor = async () => {
    const r = await runDoctor(w.home, 'RAINDOWN_HOME', doctorOptions(w.home))
    const { checks } = (r.ok ? r.data : r.error.details) as {
      checks: { id: string; ok: boolean }[]
    }
    return checks.filter((c) => !c.ok).map((c) => c.id)
  }
  const clean = { doctor: await doctor(), patrol: data(await validateBrain(w.home)) }
  const note =
    '---\ntype: note\ntitle: 独特词汇\nsummary: 独特词汇\n---\n独特词汇 [[internal/none]]\n'
  w.put('MEMORY.md', note)
  w.put('记忆/今天 的事.md', note)
  w.put('norms/x.md', note)
  w.put('skills/s/SKILL.md', note)
  data(await w.archive.sync('demo-bot'))

  expect(data(await searchIndex(w.home, { query: '独特词汇' })).results).toEqual([])
  expect(data(await queryIndex(w.home, ['type=note'])).results).toEqual([])
  const scan = data(await scanHomeBrain(w.home))
  expect([scan.entries, scan.invalid, scan.legacy, scan.attachments]).toEqual([[], [], [], []])
  // 工作区巡检与提交巡检都没有因它多出问题；有存档没提交也不算"改动没生效"。
  expect(data(await validateBrain(w.home))).toEqual(clean.patrol)
  expect(await patrolHeadCommit(w.home)).toMatchObject({ ok: true, issues: [] })
  expect(await doctor()).toEqual(clean.doctor)
  writeText(join(w.brain, 'bots/demo-bot/extra.md'), 'x')
  expect(await hasUncommitted(w.brain)).toBe(false)
  writeText(join(w.brain, 'internal/extra.md'), 'x')
  expect(await hasUncommitted(w.brain)).toBe(true)

  // 读一条存档与读一条不存在的，说法逐字相同（只差标识本身）。
  for (const id of [
    'bots/demo-bot/MEMORY',
    'bots/demo-bot/记忆/今天 的事',
    'bots/demo-bot/norms/x',
  ]) {
    const read = await getEntry(w.home, id)
    const missing = await getEntry(w.home, 'internal/none')
    expect(JSON.stringify(read).replace(id, 'ID')).toBe(
      JSON.stringify(missing).replace('internal/none', 'ID'),
    )
  }
  const at = { commit: w.head() }
  expect(await readFileAt(w.brain, at, 'bots/demo-bot/MEMORY.md')).toEqual(
    await readFileAt(w.brain, at, 'internal/none.md'),
  )
  expect(await pathReadable(w.brain, 'bots/demo-bot/MEMORY.md')).toBe(false)
  // 知识的整棵树里连名字都没有：下游的知识页、任务说明、差异都从这里取。
  const { tree, blobs } = data(await readPatrolTree(w.brain, w.head(), {}))
  expect(tree.filter((e) => e.path.startsWith('bots'))).toEqual([])
  expect([...blobs.values()].some((b) => b.includes('独特词汇'))).toBe(false)

  const head = w.head()
  for (const actor of ['user', 'demo-role'])
    for (const file of [
      { op: 'replace' as const, path: 'bots/demo-bot/MEMORY.md', content: 'x' },
      { op: 'create' as const, path: 'bots/demo-bot/记忆/新 的.md', content: 'x' },
      { op: 'delete' as const, path: 'bots/demo-bot/MEMORY.md' },
    ]) {
      const r = await commitWrite(
        w.home,
        { repo: 'brain', op: 'write', summary: 'x', files: [file] },
        { actor },
      )
      expect(codeOf(r)).toBe('invalid_path')
    }
  expect(w.head()).toBe(head)
  expect(readFileSync(join(w.brain, 'bots/demo-bot/MEMORY.md'), 'utf8')).toBe(note)

  // 别的知识写入照常，不把存档带进索引和提交。
  data(
    await commitWrite(
      w.home,
      {
        repo: 'brain',
        op: 'journal',
        summary: 'x',
        files: [{ op: 'append', path: 'journal/2026-12-20.md', content: '一条\n' }],
      },
      { actor: 'user' },
    ),
  )
  expect(readFileSync(join(w.brain, 'index.md'), 'utf8')).not.toContain('bots')
})
