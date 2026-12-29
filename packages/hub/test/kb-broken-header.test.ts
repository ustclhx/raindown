import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeKnowledge } from '@raindown/core'
import { skillHeaderOf } from '../../core/test/helpers.ts'
import { WS } from './delivery-fixtures.ts'
import {
  brainOf,
  CURATOR,
  commitBrain,
  commits,
  doc,
  type KbEnv,
  kbEnv,
  normDoc,
  proposeKb,
  readBrain,
} from './kb-diff-fixtures.ts'
import { noteText } from './playbook-fixtures.ts'

/**
 * 已有文件的头部读不出时，它属于哪个项目判不出来，不能当成全局：能进全局的角色提修改、填进出处，
 * 得到的回答都和范围外的一样。
 */

setDefaultTimeout(30_000)
const envs: KbEnv[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
})

const OTHER = 'ws/website-saas'
const UNPARSED = '---\nworkspace: [broken\n---\n正文\n'
const NOT_TEXT = Buffer.from([0x2d, 0x2d, 0x2d, 0x0a, 0xff, 0xfe, 0x0a])
const skill = (ws?: string) =>
  doc({ ...skillHeaderOf('hello'), ...(ws ? { metadata: { workspace: ws } } : {}) }, '打招呼\n')
const note = (over: Record<string, unknown> = {}) => noteText('一句话', over)

/** 每一类：读不出时库里有哪些文件，提的是哪一条，新的全文怎么写。 */
const CASES: [string, string, Record<string, string | Buffer>, (ws?: string) => string][] = [
  [
    '规范',
    'norms/a',
    { 'norms/a.md': UNPARSED },
    (ws) => normDoc(2, '新\n', ws ? { workspace: ws } : {}),
  ],
  [
    '内部知识',
    'internal/a',
    { 'internal/a.md': UNPARSED },
    (ws) => note(ws ? { workspace: ws } : {}),
  ],
  [
    '内部知识不是文字',
    'internal/a',
    { 'internal/a.md': NOT_TEXT },
    (ws) => note(ws ? { workspace: ws } : {}),
  ],
  ['技能入口', 'skills/hello', { 'skills/hello/SKILL.md': UNPARSED }, skill],
  [
    '技能的附加信息写坏',
    'skills/hello',
    {
      'skills/hello/SKILL.md': doc({ ...skillHeaderOf('hello'), metadata: 'broken' }, '打招呼\n'),
    },
    skill,
  ],
  [
    '技能的附加信息写成列表',
    'skills/hello',
    {
      'skills/hello/SKILL.md': doc(
        { ...skillHeaderOf('hello'), metadata: [{ workspace: OTHER }] },
        '打招呼\n',
      ),
    },
    skill,
  ],
  [
    '技能里的文件，入口的附加信息写成列表',
    'skills/hello/list.md',
    {
      'skills/hello/SKILL.md': doc(
        { ...skillHeaderOf('hello'), metadata: [{ workspace: OTHER }] },
        '打招呼\n',
      ),
      'skills/hello/list.md': '清单\n',
    },
    () => '新清单\n',
  ],
  [
    '技能里的文件，入口读不出',
    'skills/hello/list.md',
    { 'skills/hello/SKILL.md': UNPARSED, 'skills/hello/list.md': '清单\n' },
    () => '新清单\n',
  ],
  [
    '技能里的文件，入口不在',
    'skills/hello/list.md',
    { 'skills/hello/list.md': '清单\n' },
    () => '新清单\n',
  ],
]

async function start(files: Record<string, string | Buffer>) {
  const e = await kbEnv()
  envs.push(e)
  const all = {
    'internal/outside.md': note({ workspace: OTHER }),
    'internal/website.md': note({ workspace: 'website' }),
    ...files,
  }
  for (const [path, text] of Object.entries(all)) {
    const abs = join(brainOf(e), path)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, text)
  }
  await commitBrain(e)
  const ask = async (id: string, after: string) => {
    const r = await proposeKb(e, CURATOR, id, after)
    return [r.status, r.body.error]
  }
  return { e, ask }
}

test.each(CASES)('%s：角色提修改，和范围外的、项目写坏的同一个回答', async (_, id, files, text) => {
  const { e, ask } = await start(files)
  const before = await commits(e)
  const outside = await ask('internal/outside', note({ workspace: WS }))
  expect(JSON.stringify(outside)).toContain('unknown_workspace')
  const got = [
    await ask('internal/website', note()),
    await ask(id, text()),
    await ask(id, text(WS)),
  ]
  expect(got).toEqual([outside, outside, outside])
  expect(await commits(e)).toBe(before)
})

test.each(CASES)('%s：角色填进出处，和填一个不存在的同一个回答', async (_, id, files) => {
  const { ask } = await start(files)
  const cite = (ref: string) => ask('internal/new', note({ sources: [ref] }))
  const missing = await cite('internal/nope')
  expect(missing[0]).toBe(400)
  expect(await cite(id)).toEqual(missing)
})

test('本人仍能把读不出的改好', async () => {
  // 技能里的文件自己没有头部，要改的是入口。
  for (const [, id, files, text] of CASES.filter(([, id]) => !id.endsWith('.md'))) {
    if (Object.values(files).includes(NOT_TEXT)) continue
    const { e } = await start(files)
    e.must(await writeKnowledge(e.home, { id, content: text(WS) }, { actor: 'user' }))
    expect(readBrain(e, Object.keys(files)[0] as string)).toContain(WS)
  }
})
