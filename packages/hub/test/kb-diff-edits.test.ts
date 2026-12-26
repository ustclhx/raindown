import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  type LaneTask,
  loadPrincipal,
  readLaneKnowledge,
  type SuggestionCreated,
  suggestionDigest,
} from '@raindown/core'
import { internalHeaderOf } from '../../core/test/helpers.ts'
import { checkKbProposalFor, editedTextFor } from '../src/suggestions/kb-diff.ts'
import { laneOf, laneTaskOf } from '../src/suggestions/lane.ts'
import { OTHER_WS, WS } from './delivery-fixtures.ts'
import {
  approveKb,
  CURATOR,
  commitBrain,
  doc,
  FR,
  fingerprintKb,
  head,
  type KbEnv,
  kbEnv,
  NARROW,
  put,
  readBrain,
  review,
} from './kb-diff-fixtures.ts'

/** 只写改哪一段（add-knowledge-evolution D3）走真实接口；从账本取自动生效判定要用的事实（D4）。 */

const envs: KbEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
async function setup() {
  const e = await kbEnv()
  envs.push(e)
  return e
}
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const seq = (e: KbEnv) => e.store.eventsAfter(0, {}, 100_000).at(-1)?.seq ?? 0
const ID = 'internal/paging'
const noteDoc = (body: string, over: Record<string, unknown> = {}) =>
  doc(internalHeaderOf('note', { workspace: WS, ...over }), body)
const afterOf = (e: KbEnv, id: string) => {
  const p = e.store.getSuggestion(id)?.payload
  if (p?.kind !== 'kb_diff') throw new Error('没有这条知识修改')
  return p.kb_diff.after
}
const LINES = Array.from({ length: 200 }, (_, i) => `第 ${i + 1} 行`)
const LONG = noteDoc(`${LINES.join('\n')}\n`)

type Edit = { find: string; replace: string }
const edit = (e: KbEnv, n: number, path: string, edits: Edit[], over: object = {}) =>
  e.roleCall(n, 'POST', '/v1/suggestions', {
    kind: 'kb_diff',
    kb_diff: { path, edits, ...over },
    why: '改一处',
  })
async function withNote(text = LONG) {
  const e = await setup()
  put(e, `${ID}.md`, text)
  await commitBrain(e)
  return e
}

describe('用 edits 提修改', () => {
  test('200 行里换一句：账本存全文、只有那一处不同，基线是当前文件；本人批准后写进去', async () => {
    const e = await withNote()
    const r = await edit(e, CURATOR, ID, [{ find: '第 88 行\n', replace: '改过的 $& 行\n' }])
    expect(r.status).toBe(201)
    const id = r.body.data.suggestion.id as string
    const want = LONG.replace('第 88 行\n', () => '改过的 $& 行\n')
    const payload = e.store.getSuggestion(id)?.payload as unknown as {
      kb_diff: { base: string; after: string }
    }
    expect([payload.kb_diff.base, payload.kb_diff.after === want]).toEqual([sha(LONG), true])
    expect(JSON.stringify(payload)).not.toContain('"edits"')
    const shown = await review(e, id)
    const changed = shown.diff
      .split('\n')
      .slice(2)
      .filter((l) => /^[-+]/.test(l))
    expect([shown.state, changed]).toEqual(['ready', ['-第 88 行', '+改过的 $& 行']])
    const done = await approveKb(e, id, { fingerprint: await fingerprintKb(e, id) })
    expect([done.status, readBrain(e, `${ID}.md`) === want]).toEqual([200, true])
  })

  test('角色读回：只有目标、理由和状态，没有全文和 edits；用 after 提的照旧给全文；本人看得到全文', async () => {
    const e = await withNote()
    const r = await edit(e, CURATOR, ID, [{ find: '第 88 行\n', replace: '新的一句\n' }])
    const id = r.body.data.suggestion.id as string
    const mine = await e.roleCall(CURATOR, 'GET', `/v1/suggestions/${id}`)
    expect(mine.status).toBe(200)
    expect(mine.body.data.content).toMatchObject({ target: ID, why: '改一处' })
    expect(mine.body.data.content.kb_diff).toEqual({ tier: 'internal', path: ID })
    expect([mine.text.includes('新的一句'), mine.text.includes('第 88 行')]).toEqual([false, false])
    const owner = await e.call('GET', `/v1/suggestions/${id}`)
    expect(owner.body.data.content.kb_diff.after).toContain('新的一句')
    const whole = await e.roleCall(CURATOR, 'POST', '/v1/suggestions', {
      kind: 'kb_diff',
      kb_diff: { path: ID, after: noteDoc('整篇\n') },
      why: '整篇',
    })
    const back = await e.roleCall(
      CURATOR,
      'GET',
      `/v1/suggestions/${whole.body.data.suggestion.id}`,
    )
    expect(back.body.data.content.kb_diff.after).toContain('整篇')
  })

  test('出现两次：写明第几处、几次；after 与 edits 都写、都不写、空的 find、11 处：不合法；账本都不变', async () => {
    const e = await withNote(noteDoc('甲\n乙\n甲\n'))
    const before = seq(e)
    const twice = await edit(e, CURATOR, ID, [{ find: '甲', replace: '丙' }])
    expect([twice.status, twice.body.error?.code]).toEqual([400, 'validation_failed'])
    expect(twice.body.error?.message).toContain('第 1 处的 find 在原文里出现了 2 次')
    const one = { find: '乙', replace: '丙' }
    for (const r of [
      await edit(e, CURATOR, ID, [one], { after: noteDoc('丙\n') }),
      await edit(e, CURATOR, ID, [one], { edits: undefined }),
      await edit(e, CURATOR, ID, [{ find: '', replace: '丙' }]),
      await edit(e, CURATOR, ID, []),
      await edit(e, CURATOR, ID, Array(11).fill(one)),
    ])
      expect([r.status, r.body.error?.code]).toEqual([400, 'invalid_arguments'])
    expect(seq(e)).toBe(before)
  })

  test('看不到的条目：find 有没有都与不存在逐字节相同；改完照样过校验与密钥检查', async () => {
    const e = await withNote()
    put(e, 'internal/theirs.md', noteDoc('甲\n', { workspace: OTHER_WS }))
    await commitBrain(e)
    const got = []
    for (const [path, find] of [
      ['internal/theirs', '甲'],
      ['internal/theirs', '乙'],
      ['internal/none', '甲'],
    ] as const)
      got.push((await edit(e, NARROW, path, [{ find, replace: '丙' }])).text)
    expect(new Set(got).size).toBe(1)
    expect(got[0]).toContain('not_found')
    const moved = await edit(e, CURATOR, ID, [{ find: WS, replace: OTHER_WS }])
    expect(moved.body.error?.code).toBe('validation_failed')
    const fake = ['ghp', 'Zq8RtV2mXk9LpW4sYb7NcD3fGh6JkT1aQe5U'].join('_')
    const secret = await edit(e, CURATOR, ID, [{ find: '第 88 行\n', replace: `${fake}\n` }])
    expect([secret.body.error?.code, secret.text.includes(fake)]).toEqual([
      'secret_detected',
      false,
    ])
    const bad = await edit(e, CURATOR, 'research/product-res/r-0123456789ab', [
      { find: '甲', replace: '乙' },
    ])
    expect(bad.body.error?.code).toBe('invalid_path')
  })

  test('算全文以后库里又有新提交：基线仍是算全文用的那一版，不会拿旧原文配新基线', async () => {
    const e = await withNote(noteDoc('甲\n'))
    const me = await loadPrincipal(e.home, 'curator')
    if (!me.ok) throw new Error(me.error.code)
    const deps = { home: e.home, now: () => new Date() }
    const edited = await editedTextFor(deps, me.data, ID, [{ find: '甲', replace: '乙' }])
    if (!edited.ok) throw new Error(edited.error.code)
    put(e, `${ID}.md`, noteDoc('甲\n\n本人刚补的\n'))
    await commitBrain(e)
    const { after, commit } = edited.data
    const facts = await checkKbProposalFor(deps, me.data, ID, after, false, commit)
    expect(facts.ok && [facts.data.base, facts.data.commit]).toEqual([sha(noteDoc('甲\n')), commit])
  })

  test('原文带不可见字符：入账的是清洗后的全文，旧行因此有变化，差异里看得到，也不能自动生效', async () => {
    const e = await withNote(noteDoc('甲\u200b乙\n'))
    const r = await edit(e, CURATOR, ID, [{ find: '乙\n', replace: '乙\n\n丙\n' }])
    const id = r.body.data.suggestion.id as string
    const after = afterOf(e, id)
    expect(after).toBe(noteDoc('甲乙\n\n丙\n'))
    expect((await review(e, id)).diff).toContain('-甲\u200b乙\n+甲乙\n')
    const knowledge = await readLaneKnowledge(e.home, { id: ID, after, commit: await head(e) })
    const me = await loadPrincipal(e.home, 'curator')
    if (!knowledge.ok || !me.ok) throw new Error('读不出')
    const lane = laneOf(
      e.store,
      me.data,
      { id: ID, after, workspace: WS, external: false },
      knowledge.data,
      new Date(),
    )
    expect(lane.auto === false && lane.reasons).toContain('body_changed')
  })
})

describe('任务是不是本人签收的', () => {
  const NONE: LaneTask = null
  const task = (over: object = {}) => ({
    workspace: WS,
    external: false,
    accepted_by_owner: true,
    ...over,
  })
  async function facts() {
    const e = await setup()
    const as = async (role: string, id: string) => {
      const me = await loadPrincipal(e.home, role)
      if (!me.ok) throw new Error(me.error.code)
      return laneTaskOf(e.store, me.data, id)
    }
    const accept = async (over = {}) => {
      const v = await e.verifying(over)
      expect((await as('narrow', v.task.id))?.accepted_by_owner).toBe(false)
      const r = await e.post(`/v1/tasks/${v.task.id}/accept`, { submission_id: v.submissionId })
      if (r.status !== 200) throw new Error(JSON.stringify(r.body))
      return v.task.id
    }
    return { e, as, accept }
  }

  test('本人签收的算；没签收、自动完成、先自动完成又退回的不算', async () => {
    const { e, as, accept } = await facts()
    expect(await as('narrow', await accept())).toEqual(task())
    const auto = await e.verifying({ owner_sign_off: false })
    expect((await e.show(auto.task.id)).task.status).toBe('done')
    expect(await as('narrow', auto.task.id)).toEqual(task({ accepted_by_owner: false }))
    const back = await e.post(`/v1/tasks/${auto.task.id}/return`, {
      submission_id: auto.submissionId,
      reason: '不对',
    })
    expect(back.status).toBe(200)
    expect(await as('narrow', auto.task.id)).toEqual(task({ accepted_by_owner: false }))
  })

  test('签收之前退回过：看最后有效的那一版', async () => {
    const { e, as } = await facts()
    const v = await e.verifying()
    await e.post(`/v1/tasks/${v.task.id}/return`, { submission_id: v.submissionId, reason: '补全' })
    const second = await e.submitted(v.task.id, v.claimId, { summary: '补全了' })
    expect((await as('narrow', v.task.id))?.accepted_by_owner).toBe(false)
    await e.post(`/v1/tasks/${v.task.id}/accept`, { submission_id: second })
    expect((await as('narrow', v.task.id))?.accepted_by_owner).toBe(true)
  })

  test('看不到与不存在都是空；带外部内容的写明', async () => {
    const { e, as, accept } = await facts()
    const away = await e.verifying({ workspace: OTHER_WS })
    await e.post(`/v1/tasks/${away.task.id}/accept`, { submission_id: away.submissionId })
    expect([await as('narrow', away.task.id), await as('narrow', 't-none')]).toEqual([NONE, NONE])
    const outside = await e.create({ readonly: true, assignee: 'fr' })
    const claimed = await e.roleCall(FR, 'POST', `/v1/tasks/${outside.id}/claim`, {})
    await e.roleCall(FR, 'POST', `/v1/tasks/${outside.id}/report`, {
      claim_id: claimed.body.data.claim.claim_id,
      status: 'ready',
      summary: '写好了',
      fields: { output: '见共享文档' },
    })
    expect((await as('narrow', outside.id))?.external).toBe(true)
    // 从提修改到判定全程：出处是本人签收过的任务。
    const after = noteDoc('翻页时多取一条\n', {
      title: '列表翻页会漏最后一条',
      summary: '多取一条',
      sources: [`task:${await accept()}`],
    })
    put(e, 'internal/x.md', noteDoc('甲\n'))
    await commitBrain(e)
    const knowledge = await readLaneKnowledge(e.home, { id: ID, after, commit: await head(e) })
    const me = await loadPrincipal(e.home, 'narrow')
    if (!knowledge.ok || !me.ok) throw new Error('读不出')
    const judge = (over: object = {}) =>
      laneOf(
        e.store,
        me.data,
        { id: ID, after, workspace: WS, external: false, ...over },
        knowledge.data,
        new Date(),
      )
    expect(judge()).toEqual({ auto: true })
    expect(judge({ from_task: outside.id })).toEqual({ auto: false, reasons: ['external_task'] })
    expect(judge({ from_task: away.task.id })).toEqual(judge({ from_task: 't-none' }))
    expect(judge({ from_task: 't-none' })).toEqual({
      auto: false,
      reasons: ['from_task_unavailable'],
    })
  })
})

describe('判定随建议入账', () => {
  const created = (e: KbEnv, id: string) => {
    const p = e.store.getSuggestion(id)?.payload as SuggestionCreated | undefined
    if (p?.kind !== 'kb_diff') throw new Error('没有这条知识修改')
    return p
  }
  const propose = async (e: KbEnv, kb_diff: object, over: object = {}) => {
    const r = await e.roleCall(CURATOR, 'POST', '/v1/suggestions', {
      kind: 'kb_diff',
      kb_diff,
      why: '记下来',
      ...over,
    })
    if (r.status !== 201) throw new Error(r.text)
    return { p: created(e, r.body.data.suggestion.id), text: r.text }
  }
  const accepted = async (e: KbEnv) => {
    const v = await e.verifying()
    const r = await e.post(`/v1/tasks/${v.task.id}/accept`, { submission_id: v.submissionId })
    if (r.status !== 200) throw new Error(JSON.stringify(r.body))
    return v.task.id
  }
  const NOTE = { title: '列表翻页会漏最后一条', summary: '多取一条' }

  test('新建和用 edits 补充：够条件的记可以自动生效，不够的记原因；不进摘要，角色看不到', async () => {
    const e = await withNote(noteDoc('甲\n', NOTE))
    const source = `task:${await accepted(e)}`
    const after = noteDoc('乙\n', { ...NOTE, title: '排序不稳定', sources: [source] })
    const good = await propose(e, { path: 'internal/sorting', after })
    expect(good.p.lane).toEqual({ auto: true })
    expect(Object.hasOwn(good.p, 'by_edits')).toBe(false)
    const more = await propose(e, { path: ID, edits: [{ find: '甲\n', replace: '甲\n\n丙\n' }] })
    expect(more.p.lane).toEqual({ auto: false, reasons: ['no_reliable_source'] })
    expect(more.p.by_edits).toBe(true)
    for (const { p, text } of [good, more]) {
      const { lane: _lane, ...rest } = p
      expect(p.digest).toBe(suggestionDigest(rest))
      const mine = await e.roleCall(CURATOR, 'GET', `/v1/suggestions/${p.id}`)
      const list = await e.roleCall(CURATOR, 'GET', '/v1/suggestions')
      expect([mine.status, list.status]).toEqual([200, 200])
      for (const t of [text, mine.text, list.text])
        expect([t.includes('"lane"'), t.includes('by_edits')]).toEqual([false, false])
    }
    // 只记判定，不自动写：还是等本人批，批准照旧。
    expect(e.store.getSuggestion(good.p.id)?.state).toBe('pending')
    const done = await approveKb(e, good.p.id, { fingerprint: await fingerprintKb(e, good.p.id) })
    expect(done.status).toBe(200)
  })

  test('出自带外部内容的任务：记下外部标记；角色自己写 lane 不合法', async () => {
    const e = await setup()
    const outside = await e.create({ readonly: true, assignee: 'fr' })
    const claimed = await e.roleCall(FR, 'POST', `/v1/tasks/${outside.id}/claim`, {})
    await e.roleCall(FR, 'POST', `/v1/tasks/${outside.id}/report`, {
      claim_id: claimed.body.data.claim.claim_id,
      status: 'ready',
      summary: '写好了',
      fields: { output: '见共享文档' },
    })
    const kb = {
      path: ID,
      after: noteDoc('乙\n', { ...NOTE, sources: [`task:${await accepted(e)}`] }),
    }
    const { p } = await propose(e, kb, { from_task: outside.id })
    expect(p.lane).toEqual({ auto: false, reasons: ['external_mark', 'external_task'] })
    for (const body of [
      { kind: 'kb_diff', kb_diff: kb, why: '记', lane: { auto: true } },
      { kind: 'kb_diff', kb_diff: { ...kb, lane: { auto: true } }, why: '记' },
      { kind: 'kb_diff', kb_diff: kb, why: '记', by_edits: true },
    ]) {
      const r = await e.roleCall(CURATOR, 'POST', '/v1/suggestions', body)
      expect([r.status, r.body.error?.code]).toEqual([400, 'invalid_arguments'])
    }
  })

  test('知识库还没有提交：没有已有条目可比，照样能判', async () => {
    const e = await setup()
    const after = noteDoc('乙\n', NOTE)
    const k = await readLaneKnowledge(e.home, { id: ID, after, commit: null })
    const me = await loadPrincipal(e.home, 'curator')
    if (!k.ok || !me.ok) throw new Error('读不出')
    const diff = { id: ID, after, workspace: WS, external: false }
    expect(laneOf(e.store, me.data, diff, k.data, new Date())).toEqual({
      auto: false,
      reasons: ['no_reliable_source'],
    })
  })
})
