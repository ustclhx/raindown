import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { NO_NEWLINE_MARK, suggestionShowOp } from '@raindown/core'
import { internalHeaderOf, skillHeaderOf } from '../../core/test/helpers.ts'
import { actOnInbox } from '../src/inbox/actions.ts'
import { OTHER_WS, WS } from './delivery-fixtures.ts'
import {
  approveKb,
  BOT2,
  BOTH,
  brainOf,
  brainState,
  CURATOR,
  commitBrain,
  doc,
  FR,
  fingerprintKb,
  GLOBAL,
  KB_ROLES,
  type KbEnv,
  kbEnv,
  ledgerState,
  NARROW,
  NORM,
  normDoc,
  proposedKb,
  proposeKb,
  put,
  readBrain,
  research,
  researches,
  review,
  TASKER,
} from './kb-diff-fixtures.ts'
import { writePrincipal } from './roles-fixtures.ts'

/**
 * 提一份知识差异与审阅（add-reviewed-knowledge D5"提""看"、第 6.2、6.5 节；knowledge-review"提一份知识差异"
 * "审阅只读"、"外部来源的差异批准后"，provenance"普通角色引用不到外部调研"，inbox"知识差异生成条目"）。
 */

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
const err = (r: { status: number; body: { error?: { code?: string } } }) => [
  r.status,
  r.body.error?.code,
]
const taskBody = {
  workspace: WS,
  kind: 'task',
  task: { goal: '把健康检查超时调到 5 秒' },
  why: '连续失败',
  touches: ['config'],
}
const RESOURCE = 'internal/domains/example-com'
const resourceDoc = (over: Record<string, unknown> = {}) =>
  doc(internalHeaderOf('resource', { workspace: WS, ...over }))

describe('提一份知识差异', () => {
  test('提一条规范的修改：账本多一条待批 kb_diff，base 是当前文件的 sha256，touches [spec]；brain 不变；收件箱"知识修改：<路径>"', async () => {
    const e = await setup()
    const v1 = normDoc(1)
    put(e, `${NORM}.md`, v1)
    await commitBrain(e)
    const before = await brainState(e)
    const r = await proposeKb(e, CURATOR, NORM, normDoc(2, '正文改了\n'))
    expect(r.status).toBe(201)
    const id = r.body.data.suggestion.id as string
    const s = e.store.getSuggestion(id)
    const p = s?.payload as {
      kind: string
      workspace: string
      touches: string[]
      target: string
      kb_diff: { tier: string; base: string | null }
    }
    expect([p.kind, p.workspace, p.touches, p.target, p.kb_diff.tier, p.kb_diff.base]).toEqual([
      'kb_diff',
      GLOBAL,
      ['spec'],
      NORM,
      'norm',
      sha(v1),
    ])
    expect(await brainState(e)).toEqual(before)
    const item = e.store.getInboxItem(`sug.${id}`)
    expect([item?.title, item?.level, item?.actions, item?.state]).toEqual([
      `知识修改：${NORM}`,
      'decide',
      [],
      'open',
    ])
    // 条目正文不带全文与摘要。
    expect(item?.body.includes('正文改了')).toBe(false)
    // 角色看到的摘要标题也是"知识修改：<路径>"。
    expect(r.body.data.suggestion.title).toBe(`知识修改：${NORM}`)
  })

  test('新建文件：base 为 null；workspace 由中枢推导（内部知识按头部，技能按技能根）', async () => {
    const e = await setup()
    const id = await proposedKb(e, CURATOR, RESOURCE, resourceDoc())
    const p = e.store.getSuggestion(id)?.payload as {
      workspace: string
      touches: string[]
      kb_diff: { base: string | null }
    }
    expect([p.workspace, p.touches, p.kb_diff.base]).toEqual([WS, ['other'], null])
    // 提议者不能自己填 workspace。
    const own = await e.roleCall(CURATOR, 'POST', '/v1/suggestions', {
      kind: 'kb_diff',
      kb_diff: { path: RESOURCE, after: resourceDoc() },
      why: '加',
      workspace: WS,
    })
    expect(err(own)).toEqual([400, 'invalid_arguments'])
  })

  test('没有全局范围的角色提全局规范：与提一个不存在项目的差异返回相同的错误，账本不变', async () => {
    const e = await setup()
    const before = seq(e)
    const global = await proposeKb(e, NARROW, NORM, normDoc(1))
    const missing = await proposeKb(
      e,
      NARROW,
      'internal/domains/nowhere-com',
      resourceDoc({ workspace: 'ws/nowhere' }),
    )
    expect(err(global)).toEqual([422, 'unknown_workspace'])
    expect(global.text).toBe(missing.text)
    // 正向对照：自己项目里的条目能提。
    expect((await proposeKb(e, NARROW, RESOURCE, resourceDoc())).status).toBe(201)
    expect(seq(e) - before).toBeGreaterThan(0)
  })

  test('库里多了角色看不到的规范、别的项目的内部知识和技能：除了撞上同一个名字，提、列、看的返回都不变', async () => {
    const plain = await setup()
    const full = await setup()
    const skillText = (workspace: string) =>
      doc(skillHeaderOf('hidden-skill', { workspace }), '隐藏技能正文\n')
    put(full, `${NORM}.md`, normDoc(1, '隐藏规范正文\n'))
    put(
      full,
      'internal/domains/hidden-com.md',
      doc(internalHeaderOf('resource', { workspace: OTHER_WS, title: '隐藏标题' })),
    )
    put(full, 'skills/hidden-skill/SKILL.md', skillText(OTHER_WS))
    await commitBrain(full, '加角色看不到的条目')
    // 引用看不到的条目、范围外的目标、格式错、正常提交，再列出和查看。
    const refs = (id: string) => resourceDoc({ sources: [id] })
    const run = async (e: KbEnv) => {
      const outs: string[] = []
      const keep = (r: { status: number; text: string }) =>
        outs.push(
          `${r.status} ${r.text}`
            .replace(/sg-[0-9a-f]{12}/g, 'sg-ID')
            .replace(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)/g, 'AT'),
        )
      for (const id of [NORM, 'internal/domains/hidden-com', 'skills/hidden-skill']) {
        keep(await proposeKb(e, NARROW, RESOURCE, refs(id)))
      }
      keep(await proposeKb(e, NARROW, NORM, normDoc(2)))
      keep(
        await proposeKb(
          e,
          NARROW,
          'internal/domains/hidden-com',
          resourceDoc({ workspace: OTHER_WS }),
        ),
      )
      keep(await proposeKb(e, NARROW, 'skills/hidden-skill', skillText(OTHER_WS)))
      keep(await proposeKb(e, NARROW, RESOURCE, resourceDoc({ title: '' })))
      const ok = await proposeKb(e, NARROW, RESOURCE, resourceDoc())
      keep(ok)
      keep(await e.roleCall(NARROW, 'GET', '/v1/suggestions'))
      keep(await e.roleCall(NARROW, 'GET', `/v1/suggestions/${ok.body.data.suggestion.id}`))
      return outs
    }
    const a = await run(plain)
    const b = await run(full)
    expect(a.map((x) => x.slice(0, 3))).toEqual([
      ...['400', '400', '400', '422', '422', '422', '400'],
      ...['201', '200', '200'],
    ])
    expect(a.map((x, i) => x === b[i])).toEqual(a.map(() => true))
    // 撞名：只说范围里没有，与目标在哪个项目、写了什么都无关，也不带出标题。
    const taken = await proposeKb(full, NARROW, 'internal/domains/hidden-com', resourceDoc())
    const takenSkill = await proposeKb(full, NARROW, 'skills/hidden-skill', skillText(WS))
    const nowhere = await proposeKb(
      full,
      NARROW,
      'internal/domains/none-com',
      resourceDoc({ workspace: 'ws/nowhere' }),
    )
    expect(err(taken)).toEqual([422, 'unknown_workspace'])
    expect([taken.text === nowhere.text, takenSkill.text === nowhere.text]).toEqual([true, true])
  })

  test('两种能力分开判：只开 kb_propose 的能提差异不能提任务；两种都开的都能；只开 task_propose 的不能提差异；都没开的入口就被拒；收回后被拒', async () => {
    const e = await setup()
    const after = resourceDoc()
    const got = {
      整理员差异: (await proposeKb(e, CURATOR, RESOURCE, after)).status,
      整理员任务: err(await e.roleCall(CURATOR, 'POST', '/v1/suggestions', taskBody)),
      双开差异: (await proposeKb(e, BOTH, 'internal/domains/b-com', after)).status,
      双开任务: (await e.roleCall(BOTH, 'POST', '/v1/suggestions', taskBody)).status,
      只提任务的差异: err(await proposeKb(e, TASKER, 'internal/domains/c-com', after)),
      都没开差异: err(await proposeKb(e, BOT2, 'internal/domains/d-com', after)),
      都没开任务: err(await e.roleCall(BOT2, 'POST', '/v1/suggestions', taskBody)),
    }
    expect(got).toEqual({
      整理员差异: 201,
      整理员任务: [403, 'forbidden'],
      双开差异: 201,
      双开任务: 201,
      只提任务的差异: [403, 'forbidden'],
      都没开差异: [403, 'forbidden'],
      都没开任务: [403, 'forbidden'],
    })
    // 收回 kb_propose：入口（还有 task_propose）放进来，按 kind 判对应能力被拒。
    writePrincipal(e.home, 'both', { ...KB_ROLES.both.file, can: ['task_propose'] })
    expect(err(await proposeKb(e, BOTH, 'internal/domains/e-com', after))).toEqual([
      403,
      'forbidden',
    ])
    // 全部收回：入口就被拒。
    writePrincipal(e.home, 'curator', { ...KB_ROLES.curator.file, can: [] })
    expect(err(await proposeKb(e, CURATOR, 'internal/domains/f-com', after))).toEqual([
      403,
      'forbidden',
    ])
  })

  test('读文件之后才收回能力：提交被拒，账本不变', async () => {
    const e = await setup()
    const before = seq(e)
    const slow = e.slowRoleCall(CURATOR, '/v1/suggestions', {
      kind: 'kb_diff',
      kb_diff: { path: RESOURCE, after: resourceDoc() },
      why: '加',
    })
    await slow.opened
    writePrincipal(e.home, 'curator', { ...KB_ROLES.curator.file, can: [] })
    slow.release()
    const r = await slow.response
    expect([r.status, seq(e) - before]).toEqual([403, 0])
  })

  test('提差异写外部调研：invalid_path，账本没有新事件；旧格式与保留名同样', async () => {
    const e = await setup()
    const before = seq(e)
    for (const path of ['research/product-app/r-0123456789ab', 'resources/domains/x', 'index']) {
      const r = await proposeKb(e, CURATOR, path, normDoc(1))
      expect([path, ...err(r)]).toEqual([path, 400, 'invalid_path'])
    }
    expect(seq(e)).toBe(before)
  })

  test('用差异改项目：validation_failed，说明换项目只能由本人用 resource transfer', async () => {
    const e = await setup()
    put(e, `${RESOURCE}.md`, resourceDoc())
    await commitBrain(e)
    writePrincipal(e.home, 'curator', {
      ...KB_ROLES.curator.file,
      workspaces: [WS, OTHER_WS, GLOBAL],
    })
    const r = await proposeKb(e, CURATOR, RESOURCE, resourceDoc({ workspace: OTHER_WS }))
    expect(err(r)).toEqual([400, 'validation_failed'])
    expect(r.body.error?.message.includes('resource transfer')).toBe(true)
  })

  test('全文不合目标级的模式：validation_failed；内容没变：validation_failed；疑似密钥：secret_detected 且不回显', async () => {
    const e = await setup()
    put(e, `${NORM}.md`, normDoc(1))
    await commitBrain(e)
    const bad = await proposeKb(e, CURATOR, NORM, doc({ title: '缺字段' }))
    expect(err(bad)).toEqual([400, 'validation_failed'])
    const same = await proposeKb(e, CURATOR, NORM, normDoc(1))
    expect(err(same)).toEqual([400, 'validation_failed'])
    const fake = ['ghp', 'Zq8RtV2mXk9LpW4sYb7NcD3fGh6JkT1aQe5U'].join('_')
    const secret = await proposeKb(e, CURATOR, NORM, normDoc(2, `令牌 ${fake}\n`))
    expect([...err(secret), secret.text.includes(fake)]).toEqual([422, 'secret_detected', false])
  })

  test('跨种取代：用知识修改取代任务建议 invalid_arguments；取代同种成功、旧的条目以 superseded 关闭', async () => {
    const e = await setup()
    const t = await e.roleCall(BOTH, 'POST', '/v1/suggestions', taskBody)
    expect(t.status).toBe(201)
    const cross = await proposeKb(e, BOTH, RESOURCE, resourceDoc(), {
      replaces: t.body.data.suggestion.id,
    })
    expect(err(cross)).toEqual([400, 'invalid_arguments'])
    const a = await proposedKb(e, CURATOR, RESOURCE, resourceDoc())
    const b = await proposeKb(e, CURATOR, RESOURCE, resourceDoc({ summary: '改了摘要' }), {
      replaces: a,
    })
    expect([b.status, b.body.data.superseded, ledgerState(e.store, a)]).toEqual([
      201,
      a,
      { state: 'superseded', approved: 0, inbox: 'closed' },
    ])
  })
})

describe('外部调研的引用与来源标记', () => {
  test('普通角色引用外部调研：与引用不存在的条目同一回复（provenance"普通角色引用不到外部调研"）', async () => {
    const e = await setup()
    const rid = await research(e, '0123456789ab')
    const withRef = (ref: string) => resourceDoc({ sources: ['用户确认（2026-12-01）', ref] })
    const seen = await proposeKb(e, CURATOR, RESOURCE, withRef(rid))
    const absent = await proposeKb(
      e,
      CURATOR,
      RESOURCE,
      withRef('research/product-app/r-ba9876543210'),
    )
    expect(err(seen)).toEqual([400, 'validation_failed'])
    expect(seen.text).toBe(absent.text)
  })

  test('能读外部内容的角色引用外部调研：带 kb: 标记；本人批准后 provenance_cleared、文件不带标记、外部调研文件不变', async () => {
    const e = await setup()
    const rid = await research(e, '0123456789ab')
    const researchFile = readFileSync(join(brainOf(e), `${rid}.md`), 'utf8')
    const after = resourceDoc({ sources: [rid, '用户确认（2026-12-01）'] })
    const id = await proposedKb(e, FR, RESOURCE, after)
    const mark = e.store.getSuggestion(id)?.payload.provenance
    expect([
      mark?.external,
      mark?.via.includes(`kb:${rid}`),
      mark?.via.includes('role:fr'),
    ]).toEqual([true, true, true])
    // 本人审阅：来源提示列出这条外部调研。
    expect((await review(e, id)).research).toEqual([rid])
    const r = await approveKb(e, id, { fingerprint: await fingerprintKb(e, id) })
    expect(r.status).toBe(200)
    const approved = e.store
      .eventsAfter(0, {}, 100_000)
      .find((ev) => ev.type === 'suggestion.approved')
    const written = readBrain(e, `${RESOURCE}.md`)
    expect([
      (approved?.payload as { provenance_cleared?: boolean } | undefined)?.provenance_cleared,
      written === after,
      written.includes(rid),
      written.includes('provenance'),
      readFileSync(join(brainOf(e), `${rid}.md`), 'utf8') === researchFile,
      // 建议本身仍带标记。
      e.store.getSuggestion(id)?.payload.provenance?.external,
    ]).toEqual([true, true, true, false, true, true])
  })

  test('引用太多外部调研：能读外部内容的角色（标记已有 role: 一项）列 8 条被拒、说明最多还能引用 7 条；7 条成功、via 恰好 8 项', async () => {
    const e = await setup()
    const ids = await researches(e, 8)
    const eight = await proposeKb(
      e,
      FR,
      RESOURCE,
      resourceDoc({ sources: ['用户确认（2026-12-01）', ...ids] }),
    )
    expect([...err(eight), eight.body.error?.message.includes('最多还能引用 7 条')]).toEqual([
      400,
      'validation_failed',
      true,
    ])
    const seven = await proposeKb(
      e,
      FR,
      RESOURCE,
      resourceDoc({ sources: ['用户确认（2026-12-01）', ...ids.slice(0, 7)] }),
    )
    expect(seven.status).toBe(201)
    const via = e.store.getSuggestion(seven.body.data.suggestion.id)?.payload.provenance?.via
    expect(via?.length).toBe(8)
  })
})

describe('审阅只读：本人看完整差异，提议的角色看按当前范围构造的内容', () => {
  test('命令行把手改基线的控制字符显示为码点，批准只写清洗后的新内容', async () => {
    const e = await setup()
    put(e, `${NORM}.md`, normDoc(1, '旧\r行\n'))
    await commitBrain(e)
    const after = normDoc(2, '新行\n')
    const id = await proposedKb(e, CURATOR, NORM, after.replace('新行', '新\u200b行'))
    const shown = await e.call('GET', `/v1/suggestions/${id}`)
    const text = suggestionShowOp.human?.(shown.body.data)
    expect(text).toContain('旧\\u{d}行')
    expect(text).toContain('+新行')
    expect(
      (await approveKb(e, id, { fingerprint: shown.body.data.kb_review.fingerprint })).status,
    ).toBe(200)
    expect(readFileSync(join(brainOf(e), `${NORM}.md`), 'utf8')).toBe(after)
  })
  test('本人：完整差异（删改、新增、末尾没有换行）、当前全文、ready 与指纹；角色：没有基线、摘要、指纹与审阅', async () => {
    const e = await setup()
    put(e, `${NORM}.md`, normDoc(1, '第一行\n第二行\n'))
    await commitBrain(e)
    const after = normDoc(2, '第一行\n第二行改了').replace(/\n$/, '')
    const id = await proposedKb(e, CURATOR, NORM, after)
    const rv = await review(e, id)
    expect([
      rv.state,
      typeof rv.fingerprint,
      rv.current === normDoc(1, '第一行\n第二行\n'),
      rv.diff.includes(`--- a/${NORM}.md`),
      rv.diff.includes('-第二行'),
      rv.diff.includes('+第二行改了'),
      rv.diff.includes('-version: 1'),
      rv.diff.includes('+version: 2'),
      rv.diff.includes(NO_NEWLINE_MARK),
    ]).toEqual(['ready', 'string', true, true, true, true, true, true, true])
    const role = await e.roleCall(CURATOR, 'GET', `/v1/suggestions/${id}`)
    expect(role.status).toBe(200)
    const content = role.body.data.content
    expect([
      'base' in content.kb_diff,
      'after_digest' in content.kb_diff,
      'digest' in content,
      'kb_review' in role.body.data,
      role.text.includes(rv.fingerprint as string),
      content.kb_diff.after === after,
    ]).toEqual([false, false, false, false, false, true])
    // 批准后角色看不到提交号。
    await approveKb(e, id, { fingerprint: rv.fingerprint })
    const done = await e.roleCall(CURATOR, 'GET', `/v1/suggestions/${id}`)
    const user = await e.call('GET', `/v1/suggestions/${id}`)
    expect([
      'effect' in done.body.data,
      done.text.includes(user.body.data.effect.commit),
      user.body.data.effect.kind,
    ]).toEqual([false, false, 'kb_diff'])
  })

  test('知识修改的事件只给本人：角色读 suggestion.created 与不存在的序号同一回复', async () => {
    const e = await setup()
    const id = await proposedKb(e, CURATOR, RESOURCE, resourceDoc())
    const created = e.store
      .eventsAfter(0, {}, 100_000)
      .find((ev) => ev.type === 'suggestion.created' && (ev.payload as { id: string }).id === id)
    const read = (s: number) => e.roleCall(CURATOR, 'GET', `/v1/events/${s}`)
    const hidden = await read(created?.seq ?? 0)
    const missing = await read(999_999)
    expect([hidden.status, JSON.stringify(hidden.body) === JSON.stringify(missing.body)]).toEqual([
      403,
      true,
    ])
    // 本人能读。
    expect((await e.call('GET', `/v1/events/${created?.seq}`)).status).toBe(200)
  })
})

describe('收件箱：只有"打开"与"忽略"', () => {
  test('条目没有批准、驳回的动作；忽略只关条目，建议仍待批、本人仍能批准', async () => {
    const e = await setup()
    const id = await proposedKb(e, CURATOR, RESOURCE, resourceDoc())
    for (const [body, code] of [
      [{ action: 'approve' }, 'invalid_arguments'],
      [{ action: 'deny' }, 'invalid_arguments'],
      [{ action: 'reply', text: '同意' }, 'action_not_available'],
    ] as const) {
      const r = await e.call('POST', `/v1/inbox/sug.${id}/act`, body)
      expect([body.action, r.body.error?.code]).toEqual([body.action, code])
    }
    const dismissed = await actOnInbox(e.inboxDeps, `sug.${id}`, { action: 'dismiss' }, 'user')
    expect(dismissed.ok).toBe(true)
    expect([e.store.getSuggestion(id)?.state, e.store.getInboxItem(`sug.${id}`)?.state]).toEqual([
      'pending',
      'closed',
    ])
    const r = await approveKb(e, id, { fingerprint: await fingerprintKb(e, id) })
    expect([r.status, e.store.getSuggestion(id)?.state]).toEqual([200, 'approved'])
  })
})

describe('被谁取代（add-knowledge-finding D1）', () => {
  const NEWER = 'internal/domains/new-com'
  const OLDER = 'internal/domains/old-com'
  const note = (over: Record<string, unknown> = {}) =>
    doc(internalHeaderOf('note', { workspace: WS, ...over }))

  async function seeded() {
    const e = await setup()
    put(e, `${NEWER}.md`, resourceDoc())
    put(e, 'internal/far.md', note({ workspace: OTHER_WS }))
    await commitBrain(e)
    return e
  }

  test('角色提：不存在、在另一个项目、看不到逐字节相同；自己另说；没写 sources 也核；账本不变', async () => {
    const e = await seeded()
    const before = seq(e)
    const by = (id: string) => proposeKb(e, NARROW, 'internal/n', note({ superseded_by: id }))
    const absent = await by('internal/nope')
    const far = await by('internal/far')
    expect(err(absent)).toEqual([400, 'validation_failed'])
    expect(absent.body.error?.message.includes('superseded_by')).toBe(true)
    expect(far.text).toBe(absent.text)
    // 进得了那个项目的角色也是同一句。
    writePrincipal(e.home, 'narrow', { ...KB_ROLES.narrow.file, workspaces: [WS, OTHER_WS] })
    expect((await by('internal/far')).text).toBe(absent.text)
    const self = await by('internal/n')
    expect(err(self)).toEqual([400, 'validation_failed'])
    expect(self.body.error?.message.includes('自己')).toBe(true)
    expect(seq(e)).toBe(before)
    expect((await by(NEWER)).status).toBe(201)
  })

  test('先查密钥再核取代关系', async () => {
    const e = await seeded()
    const fake = ['ghp', 'Zq8RtV2mXk9LpW4sYb7NcD3fGh6JkT1aQe5U'].join('_')
    const text = `${note({ superseded_by: 'internal/nope' })}令牌 ${fake}\n`
    expect(err(await proposeKb(e, CURATOR, 'internal/n', text))).toEqual([422, 'secret_detected'])
  })

  test('等批期间取代它的条目没了：批准返回 validation_failed 并说明，知识库没有新提交，建议仍待批', async () => {
    const e = await seeded()
    const id = await proposedKb(e, CURATOR, OLDER, resourceDoc({ superseded_by: NEWER }))
    rmSync(join(brainOf(e), `${NEWER}.md`))
    await commitBrain(e, '删掉')
    const before = await brainState(e)
    const r = await approveKb(e, id, { fingerprint: await fingerprintKb(e, id) })
    expect(r.body.error?.code).toBe('validation_failed')
    expect(r.body.error?.message.includes('superseded_by 写的条目不存在')).toBe(true)
    expect(await brainState(e)).toEqual(before)
    expect(ledgerState(e.store, id).state).toBe('pending')
  })

  test('已批准的不受目标后来变化影响：批准过的修改仍是已批准', async () => {
    const e = await seeded()
    const id = await proposedKb(e, CURATOR, OLDER, resourceDoc({ superseded_by: NEWER }))
    const fingerprint = await fingerprintKb(e, id)
    // 提交已写进知识库、还没记账时停机。
    e.crash.at = 'recording'
    await approveKb(e, id, { fingerprint }).catch(() => undefined)
    e.crash.at = null
    expect(ledgerState(e.store, id).state).toBe('pending')
    rmSync(join(brainOf(e), `${NEWER}.md`))
    await commitBrain(e, '删掉')
    expect((await approveKb(e, id, { fingerprint })).status).toBe(200)
    expect(ledgerState(e.store, id).state).toBe('approved')
  })

  test('只在出处里引用的条目换了项目：角色看自己的修改也整份遮住；本人照看', async () => {
    const e = await seeded()
    const after = resourceDoc({ sources: ['用户确认（2026-12-01）', NEWER] })
    const id = await proposedKb(e, CURATOR, OLDER, after)
    const show = () => e.roleCall(CURATOR, 'GET', `/v1/suggestions/${id}`)
    expect((await show()).text.includes(NEWER)).toBe(true)
    put(e, `${NEWER}.md`, resourceDoc({ workspace: OTHER_WS }))
    await commitBrain(e, '换项目')
    const hidden = await show()
    expect([hidden.text.includes(NEWER), hidden.text.includes('全文不再给你显示')]).toEqual([
      false,
      true,
    ])
    const owner = await e.call('GET', `/v1/suggestions/${id}`)
    expect(JSON.stringify(owner.body).includes(NEWER)).toBe(true)
  })

  test('角色看自己提过的修改：取代目标还看得到时给全文，换了项目后整份遮住；本人照看', async () => {
    const e = await seeded()
    const id = await proposedKb(e, CURATOR, OLDER, resourceDoc({ superseded_by: NEWER }))
    const show = () => e.roleCall(CURATOR, 'GET', `/v1/suggestions/${id}`)
    expect((await show()).text.includes(NEWER)).toBe(true)
    put(e, `${NEWER}.md`, resourceDoc({ workspace: OTHER_WS }))
    await commitBrain(e, '换项目')
    const hidden = await show()
    expect([
      hidden.status,
      hidden.text.includes(NEWER),
      hidden.text.includes('全文不再给你显示'),
    ]).toEqual([200, false, true])
    const owner = await e.call('GET', `/v1/suggestions/${id}`)
    expect(JSON.stringify(owner.body).includes(NEWER)).toBe(true)
  })
})
