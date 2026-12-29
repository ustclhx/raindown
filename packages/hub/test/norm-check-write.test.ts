import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { writeKnowledge } from '@raindown/core'
import { WS } from './delivery-fixtures.ts'
import {
  approveKb,
  CURATOR,
  commitBrain,
  commits,
  fingerprintKb,
  type KbEnv,
  kbEnv,
  ledgerState,
  NORM,
  normDoc,
  proposedKb,
  proposeKb,
  put,
  readBrain,
} from './kb-diff-fixtures.ts'
import { BOOK, bookText, noteText, TERMS } from './playbook-fixtures.ts'

/** 核不了的规范存不进去（add-playbook-pages P6）：本人写、角色提、批准三个入口。 */

setDefaultTimeout(30_000)
const envs: KbEnv[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
})
async function start() {
  const e = await kbEnv()
  envs.push(e)
  const save = (id: string, content: string | null) =>
    writeKnowledge(e.home, { id, content }, { actor: 'user' })
  /** 存不进去：回答里有这几句，`brain/` 没有提交。 */
  const refused = async (id: string, content: string, ...says: string[]) => {
    const before = await commits(e)
    const r = await save(id, content)
    if (r.ok) throw new Error(`不该存进去：${id}`)
    expect(r.error.code).toBe('validation_failed')
    for (const s of says) expect(JSON.stringify(r.error)).toContain(s)
    expect(await commits(e)).toBe(before)
  }
  e.must(await save(TERMS, noteText('活跃：七天内登录过', { workspace: WS })))
  return { e, save, refused }
}
const HOWS = ['remind（提醒，不拦）', 'checker: required_fields', 'reviewer: <角色标识>']
const UNSAID = { check: undefined }
const FIELDS = {
  check: { checker: 'required_fields', fields: ['verified_how'] },
  deliverables: ['weekly-report'],
}
const HOW_FIELD =
  '{ name: verified_how, label: 怎么核的, type: text, max_length: 200, required: true }'
const plain = bookText({ workspace: WS })
const withHow = bookText({ workspace: WS, gives: [HOW_FIELD] })

const WRONG: [string, Record<string, unknown>][] = [
  ['没写 check', UNSAID],
  ['写着 enforced_by', { ...UNSAID, enforced_by: { checker: 'required_fields' } }],
  ['由策略检查', { check: { policy: 'git.push' } }],
]
test.each(WRONG)('%s：本人写、角色提都被拒，列出三种写法，brain 没有提交', async (_, over) => {
  const { e, refused } = await start()
  await refused(NORM, normDoc(1, '正文\n', over), ...HOWS)
  const before = await commits(e)
  const asked = await proposeKb(e, CURATOR, NORM, normDoc(1, '正文\n', over))
  expect(asked.body.error?.code).toBe('validation_failed')
  for (const s of HOWS) expect(asked.text).toContain(s)
  expect(await commits(e)).toBe(before)
})

test('三种写法都存得进，角色也提得上来、批得进', async () => {
  const { e, save } = await start()
  e.must(await save('norms/a', normDoc(1)))
  e.must(await save('norms/b', normDoc(1, '正文\n', { check: { reviewer: 'editor' } })))
  const check = { checker: 'required_fields', fields: ['output'] }
  const id = await proposedKb(
    e,
    CURATOR,
    NORM,
    normDoc(1, '正文\n', { check, deliverables: ['general'] }),
  )
  const done = await approveKb(e, id, { fingerprint: await fingerprintKb(e, id) })
  expect(done.body.ok).toBe(true)
})

test('老规范手改在库里：原样再存被拒，写明选哪一种；选了就存得进', async () => {
  const { e, save, refused } = await start()
  const old = normDoc(1, '正文\n', { ...UNSAID, enforced_by: { checker: 'required_fields' } })
  put(e, `${NORM}.md`, old)
  await commitBrain(e)
  await refused(NORM, normDoc(2, '正文\n', { ...UNSAID }), ...HOWS)
  await refused(NORM, old.replace('version: 1', 'version: 2'), ...HOWS)
  e.must(await save(NORM, normDoc(2)))
})

test('退回到以前的内容：那一版没写怎么核也放行，只有版本号往后加', async () => {
  const { e } = await start()
  const old = normDoc(1, '正文\n', UNSAID)
  put(e, `${NORM}.md`, old)
  await commitBrain(e)
  const id = await proposedKb(e, CURATOR, NORM, normDoc(2, '新的\n'))
  const fingerprint = await fingerprintKb(e, id)
  expect((await approveKb(e, id, { fingerprint })).body.ok).toBe(true)
  const back = await e.call('POST', `/v1/suggestions/${id}/revert`, { kind: 'wrong' })
  expect([back.status, back.body.data?.revert.file]).toEqual([200, 'restored'])
  expect(readBrain(e, `${NORM}.md`)).toBe(old.replace('version: 1', 'version: 3'))
})

test('要核的字段在做法里不是必填：存不进，写明先加上；加上就存得进', async () => {
  const { e, save, refused } = await start()
  e.must(await save(BOOK, plain))
  const norm = normDoc(1, '正文\n', FIELDS)
  await refused(NORM, norm, '请先在做法 weekly-report里加上必填的 verified_how')
  // 列着、没写必填也不算。
  e.must(
    await save(
      BOOK,
      bookText({ workspace: WS, gives: [HOW_FIELD.replace('required: true', 'required: false')] }),
    ),
  )
  await refused(NORM, norm, 'verified_how')
  e.must(await save(BOOK, withHow))
  e.must(await save(NORM, norm))
})

test('由程序核的没写管哪几类活、写了没有的活：存不进；交付约定照样核', async () => {
  const { e, save, refused } = await start()
  const of = (over: Record<string, unknown>) => normDoc(1, '正文\n', { ...FIELDS, ...over })
  await refused(NORM, of({ deliverables: undefined }), '要写 deliverables')
  await refused(NORM, of({ deliverables: ['nope'] }), '没有哪份交付约定或做法叫 nope')
  // 两类活各缺一处，一次列全。
  await refused(NORM, of({ deliverables: ['general', 'nope'] }), '交付约定 general', 'nope')
  e.must(await save(BOOK, plain))
  // 别的项目的做法不归它管。
  await refused(NORM, of({ workspace: 'ws/website-saas' }), '没有哪份交付约定或做法叫')
})

test('保存做法时也核：管着它的规范要的字段被拿掉就存不进', async () => {
  const { e, save, refused } = await start()
  e.must(await save(BOOK, withHow))
  e.must(await save(NORM, normDoc(1, '正文\n', FIELDS)))
  await refused(BOOK, plain, NORM, 'verified_how')
  expect(readBrain(e, `${BOOK}/SKILL.md`)).toContain('verified_how')
})

test('批准：提上来以后做法里的字段没了，批准被拒、brain 不变，建议仍待批', async () => {
  const { e, save } = await start()
  e.must(await save(BOOK, withHow))
  const id = await proposedKb(e, CURATOR, NORM, normDoc(1, '正文\n', FIELDS))
  e.must(await save(BOOK, plain))
  const before = await commits(e)
  const r = await approveKb(e, id, { fingerprint: await fingerprintKb(e, id) })
  expect(r.body.ok).toBe(false)
  expect(JSON.stringify(r.body.error)).toContain('verified_how')
  expect([await commits(e), ledgerState(e.store, id).approved]).toEqual([before, 0])
})

test('第 9 条由角色核的：存不进，写明哪个项目、哪类活超过 8 条；提醒的、别的活的不算', async () => {
  const { e, save, refused } = await start()
  const by = (over: Record<string, unknown> = {}) =>
    normDoc(1, '短\n', { title: '核', summary: '核', check: { reviewer: 'editor' }, ...over })
  for (let i = 1; i <= 8; i++) put(e, `norms/r${i}.md`, by())
  await commitBrain(e)
  await refused('norms/r9', by({ workspace: WS }), WS, '9 条，最多 8 条')
  await refused('norms/r9', by({ deliverables: ['general'] }), 'general', '9 条，最多 8 条')
  e.must(await save('norms/r9', by({ check: 'remind', workspace: WS })))
  // 改已有的一条不算多一条。
  e.must(await save('norms/r8', by({ version: 2 })))
})

/** 库里原来的项目怎么写，手改放进去并提交。 */
const inBrain = async (e: KbEnv, over: Record<string, unknown>) => {
  put(e, `${NORM}.md`, normDoc(1, '正文\n', over))
  await commitBrain(e)
}
const BROKEN: [string, unknown][] = [
  ['写成别的字', 'website'],
  ['写成列表', [WS]],
  ['留空', null],
]
test.each(BROKEN)('原来的项目%s：本人重选存得进', async (_, workspace) => {
  const { e, save } = await start()
  await inBrain(e, { workspace })
  e.must(await save(NORM, normDoc(2, '正文\n', { workspace: WS })))
  expect(readBrain(e, `${NORM}.md`)).toContain(`workspace: ${WS}`)
})

test.each([
  ['没写项目（管全局）', {}],
  ['写得对、只是项目已经不在', { workspace: 'ws/gone' }],
])('原来%s：本人也不能换项目', async (_, over) => {
  const { e, refused } = await start()
  await inBrain(e, over)
  await refused(NORM, normDoc(2, '正文\n', { workspace: WS }), 'workspace_changed')
})

test.each(BROKEN)('原来的项目%s：角色改不了，回答和范围外的条目一样', async (_, workspace) => {
  const { e } = await start()
  await inBrain(e, { workspace: 'ws/website-saas' })
  const ask = async (ws?: string) => {
    const r = await proposeKb(e, CURATOR, NORM, normDoc(2, '新的\n', ws ? { workspace: ws } : {}))
    return [r.status, r.body.error]
  }
  const outside = await ask(WS)
  expect(JSON.stringify(outside)).toContain('unknown_workspace')
  await inBrain(e, { workspace })
  const before = await commits(e)
  expect([await ask(WS), await ask()]).toEqual([outside, outside])
  expect(await commits(e)).toBe(before)
})
