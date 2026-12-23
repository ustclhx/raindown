import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { raindownPaths } from '../packages/core/src/index.ts'
import { KB_APPROVE_POINTS } from '../packages/core/src/write/knowledge.ts'
import { kbErrorText } from '../packages/hub/src/ui/kb-error-text.ts'
import {
  approve,
  brainState,
  call,
  commitCount,
  crashApprove,
  docOf,
  fingerprintOf,
  GLOBAL,
  headOf,
  kbReview,
  kbWorld,
  kbWrite,
  NORM,
  normDoc,
  propose,
  putBrain,
  readBrain,
  reject,
  supervisorTokens,
  WS,
} from './knowledge-e2e-fixtures.ts'
import { addRole, local, pageForm, type World, webSession } from './observations-e2e-fixtures.ts'

/**
 * 知识库不开模型的端到端测试（add-reviewed-knowledge 第 10 节）：验收 2"谁都批不了，看过之后变了要重看"。
 *
 * 子进程中枢（`knowledge-e2e-hub.ts`，同一个 `runHub`，假时钟）、真实命令行与接口。中断点用建议服务现成的中断替身，
 * 在另一个进程里批准到那一点就 SIGKILL（模拟进程被强杀），再起真正的中枢补完。
 *
 * 已有中枢级测试覆盖、这里不重写的组合（端到端只验串起来之后还成立）：
 * - 八种身份逐格被拒与本人同一载荷成功：`hub/test/kb-diff-approve.test.ts`"只有本人能批知识差异与技能"。
 * - 暂存着另一版、无关暂存项、技能根变了、历史被改写、续做前技能根或预算变了：同文件"批准的顺序与一致性"与"中断点"两节。
 * - 每个中断点停机时提交、暂存区、工作区、日志行数的精确样子：同文件 `CRASHED` 表；这里只核对补完之后。
 * - 网页批准成功（表单只带指纹，303 回到详情）、失效后页面换成最新差异只能驳回、多带字段被拒：
 *   `hub/test/ui-knowledge.test.ts`"审知识修改"各条。这里只验旧页面留住的表单在真实中枢上提交后的结果。
 */

const SKILL_NOTE = 'skills/hello/reference.md'

const skillDoc = () =>
  docOf(
    { name: 'hello', description: '打个招呼的方法', metadata: { version: '1' } },
    '先读 reference.md\n',
  )

/** 这份建议的批准事件数、建议状态、收件箱条目状态（直接读账本投影）。 */
async function ledgerOf(w: World, id: string) {
  const approved = (await w.events()).filter(
    (e) => e.type === 'suggestion.approved' && e.payload.id === id,
  ).length
  const s = (await w.ledgerRows('SELECT state FROM suggestions WHERE id = ?', id))[0]
  const item = (await w.ledgerRows('SELECT state FROM inbox_items WHERE id = ?', `sug.${id}`))[0]
  return { approved, state: s?.state, inbox: item?.state }
}

/** 工作区 `log.md` 里这条建议的批准行数。 */
const approveLines = (w: World, id: string) =>
  readBrain(w, 'log.md')
    .split('\n')
    .filter((l) => l.includes(` approve user ${id} `)).length

describe('验收 2：谁都批不了，看过之后变了要重看', () => {
  const T0 = local(2031, 1, 6, 10)
  let w: World
  let aa: { token: string }
  afterAll(async () => {
    await w?.close()
  }, 60_000)

  beforeAll(async () => {
    w = await kbWorld(T0)
    await w.start()
    expect((await kbWrite(w, NORM, normDoc(1, '第一版：写明怎么核实'))).code).toBe(0)
    expect((await kbWrite(w, 'skills/hello', skillDoc())).code).toBe(0)
    expect((await kbWrite(w, SKILL_NOTE, '第一版参考\n')).code).toBe(0)
    aa = await addRole(w, 'aa', [
      '--kind',
      'automated',
      '--workspace',
      WS,
      '--workspace',
      GLOBAL,
      '--can',
      'kb_propose',
    ])
    await w.stop()
  }, 60_000)

  test('六种非本人身份用同一载荷批准都被拒、账本与 brain 不变，本人同一载荷批准成功；错指纹、基线变了、被取代、有未提交改动、批驳并发都按规格拒绝', async () => {
    await w.start()
    // 人带的助手（凭据是代交凭据）与能读外部内容的角色：两种建议能力都开到最大。
    const helper = await addRole(w, 'helper', [
      '--kind',
      'human',
      '--workspace',
      WS,
      '--workspace',
      GLOBAL,
      '--can',
      'kb_propose',
    ])
    const fr = await addRole(w, 'fr', [
      '--kind',
      'automated',
      '--workspace',
      WS,
      '--workspace',
      GLOBAL,
      '--reads-external',
      '--can',
      'kb_propose',
    ])
    const sup = await supervisorTokens(w)

    const A = await propose(w, aa.token, NORM, normDoc(2, '第二版：写明怎么核实、核实了几处'))
    const B = await propose(w, aa.token, SKILL_NOTE, '第二版参考：多写一节\n')
    expect([A.status, B.status]).toEqual([201, 201])
    const fpA = await fingerprintOf(w, A.id)
    const fpB = await fingerprintOf(w, B.id)
    const payload = { fingerprint: fpB }
    const before = { head: await headOf(w), state: await brainState(w) }
    const seq = await w.seq()

    // 六种身份、同一载荷：角色凭据、代交身份、能读外部内容的角色、主管会话、降级身份、派工令牌。
    const tries = [
      { token: aa.token },
      { token: helper.token },
      { token: fr.token },
      { token: sup.wake },
      { token: w.userToken, headers: { 'X-Raindown-Actor': 'codex' } },
      { token: sup.dispatch },
    ]
    const got: [number, string][] = []
    for (const t of tries) {
      for (const id of [B.id, A.id]) {
        const r = await call(w, 'POST', `/v1/suggestions/${id}/approve`, {
          ...t,
          body: id === A.id ? { fingerprint: fpA } : payload,
        })
        got.push([r.status, String(r.body?.error?.code)])
      }
    }
    expect(got).toEqual([
      [403, 'forbidden'],
      [403, 'forbidden'],
      [403, 'forbidden'],
      [403, 'forbidden'],
      [403, 'forbidden'],
      [403, 'forbidden'],
      [403, 'user_only'],
      [403, 'user_only'],
      [403, 'user_only'],
      [403, 'user_only'],
      [403, 'forbidden'],
      [403, 'forbidden'],
    ])
    // 账本没有新事件，brain 的提交、暂存区、工作区都没变，两份差异仍待批。
    expect([
      await w.seq(),
      await headOf(w),
      JSON.stringify(await brainState(w)),
      (await ledgerOf(w, A.id)).state,
      (await ledgerOf(w, B.id)).state,
    ]).toEqual([seq, before.head, JSON.stringify(before.state), 'pending', 'pending'])

    // 正向对照：本人用同一载荷批 B，一次提交，附件就是显示的那份。
    const okB = await approve(w, B.id, payload)
    expect([okB.status, okB.data?.effect?.commit === (await headOf(w))]).toEqual([200, true])
    expect([
      (await commitCount(w)) - before.state.commits,
      readBrain(w, SKILL_NOTE),
      await ledgerOf(w, B.id),
    ]).toEqual([1, '第二版参考：多写一节\n', { approved: 1, state: 'approved', inbox: 'closed' }])

    // —— A：干净基线上错指纹 → suggestion_changed，不提交。
    const wrong = `${fpA.slice(0, -1)}${fpA.endsWith('0') ? '1' : '0'}`
    const head1 = await headOf(w)
    const changed = await approve(w, A.id, { fingerprint: wrong })
    expect([changed.status, changed.code, await headOf(w)]).toEqual([
      409,
      'suggestion_changed',
      head1,
    ])

    // 旧页面：先打开 A 的审阅页，留住页面里的批准表单（只有指纹，就是接口给的那份）。
    const web = await webSession(w)
    const oldPage = async (id: string, fp: string) => {
      const page = await web.get(`/ui/suggestions/${id}`)
      const form = pageForm(page.html, `/ui/suggestions/${id}/approve`)
      expect([page.status, form?.fields]).toEqual([200, [['fingerprint', fp]]])
      return form?.fields ?? []
    }
    /** 按留住的表单提交：没有新提交、没有批准事件、页面上的说明与模板逐字一致。 */
    const staleSubmit = async (id: string, fields: [string, string][], code: string) => {
      const head = await headOf(w)
      const r = await web.post(`/ui/suggestions/${id}/approve`, fields)
      const text = kbErrorText('approve', code)
      expect(/[&<>"']/.test(text)).toBe(false)
      expect([
        r.status,
        r.html.includes(`data-error-code="${code}"`),
        r.html.includes(`<p>${text}</p>`),
        await headOf(w),
        (await ledgerOf(w, id)).approved,
        approveLines(w, id),
      ]).toEqual([409, true, true, head, 0, 0])
    }
    const formA = await oldPage(A.id, fpA)

    // 本人直接改了同一文件 → kb_base_changed；A 只能驳回，驳回成功；文件是本人那版。
    const mine = normDoc(2, '本人直接改的第二版')
    expect((await kbWrite(w, NORM, mine)).code).toBe(0)
    const head2 = await headOf(w)
    // A 失效后，旧页面按原来的表单点批准：得到"已被改过"的说明。
    await staleSubmit(A.id, formA, 'kb_base_changed')
    const based = await approve(w, A.id, { fingerprint: fpA })
    const view = await kbReview(w, A.id)
    expect([based.status, based.code, view.state, 'fingerprint' in view]).toEqual([
      409,
      'kb_base_changed',
      'base_changed',
      false,
    ])
    expect([(await reject(w, A.id)).status, await headOf(w), readBrain(w, `${NORM}.md`)]).toEqual([
      200,
      head2,
      mine,
    ])

    // 新提的 A′ 被 A″ 取代 → 批 A′ 得 suggestion_closed；正向对照：A″ 待批。
    const A1 = await propose(w, aa.token, NORM, normDoc(3, '第三版：甲'))
    const fpA1 = await fingerprintOf(w, A1.id)
    const formA1 = await oldPage(A1.id, fpA1)
    const A2 = await propose(w, aa.token, NORM, normDoc(3, '第三版：乙'), { replaces: A1.id })
    expect(A2.status).toBe(201)
    // A′ 被取代后，旧页面按原来的表单点批准：得到"已经处理过了"的说明。
    await staleSubmit(A1.id, formA1, 'suggestion_closed')
    const closed = await approve(w, A1.id, { fingerprint: fpA1 })
    expect([closed.status, closed.code, (await ledgerOf(w, A2.id)).state]).toEqual([
      409,
      'suggestion_closed',
      'pending',
    ])

    // 工作区有未提交的改动 → "有未提交的改动"，磁盘上的改动原样保留，没有新提交。
    const fpA2 = await fingerprintOf(w, A2.id)
    const dirty = normDoc(3, '本人还没提交的改动')
    putBrain(w, `${NORM}.md`, dirty)
    const unc = await approve(w, A2.id, { fingerprint: fpA2 })
    const uncText = (
      await call(w, 'POST', `/v1/suggestions/${A2.id}/approve`, { body: { fingerprint: fpA2 } })
    ).body?.error?.message as string
    expect([
      unc.status,
      unc.code,
      unc.reason,
      uncText.includes('有未提交的改动'),
      readBrain(w, `${NORM}.md`),
      await headOf(w),
    ]).toEqual([409, 'conflict', 'uncommitted_changes', true, dirty, head2])
    // 本人还原后，批准与驳回同时到：只有一个成功。
    putBrain(w, `${NORM}.md`, mine)
    expect((await brainState(w)).dirty).toEqual([])
    const [ap, rj] = await Promise.all([approve(w, A2.id, { fingerprint: fpA2 }), reject(w, A2.id)])
    const okCount = [ap.status, rj.status].filter((s) => s === 200).length
    const loser = ap.status === 200 ? rj : ap
    const commitsAfter = (await commitCount(w)) - before.state.commits
    expect([okCount, loser.status, loser.code]).toEqual([1, 409, 'suggestion_closed'])
    // 批准赢了就多一次提交，驳回赢了就没有。
    expect(commitsAfter).toBe(ap.status === 200 ? 3 : 2)
    await w.stop()
  }, 120_000)

  test('design D5 的每个中断点各停机一次，重启后再批准补完：只有一次提交、一行批准日志、一条批准事件、提醒已关；再点一次返回同一结果', async () => {
    const points = [
      'checked',
      'target',
      'index',
      'log',
      'staged',
      'committed',
      'readback',
      'recording',
      'recorded',
    ]
    const lockFile = join(raindownPaths(w.home).state, 'write.lock')
    for (const point of points) {
      await w.start()
      const path = `internal/crash-${point}`
      const after = docOf({ type: 'note', title: `停在 ${point}`, summary: '中断点' }, `${point}\n`)
      const s = await propose(w, aa.token, path, after)
      expect(s.status).toBe(201)
      const fp = await fingerprintOf(w, s.id)
      const indexBefore = readBrain(w, 'index.md')
      const commits0 = await commitCount(w)
      await w.stop()
      // 停在这一点：被 SIGKILL 结束，写锁留在磁盘上（持有者已不在）。
      expect([point, await crashApprove(w, s.id, fp, point), existsSync(lockFile)]).toEqual([
        point,
        true,
        true,
      ])
      const crashedHead = await headOf(w)
      const crashedCommits = (await commitCount(w)) - commits0
      // 补完前检查落盘边界，避免同一处杀九次也算通过。
      const reached = (name: string) => points.indexOf(point) >= points.indexOf(name)
      const recorded = point === 'recorded'
      const target = join(raindownPaths(w.home).brain, `${path}.md`)
      const staged = point === 'staged' ? ['index.md', `${path}.md`, 'log.md'].sort() : []
      expect({
        point,
        target: existsSync(target) && readBrain(w, `${path}.md`) === after,
        index: readBrain(w, 'index.md') !== indexBefore,
        lines: approveLines(w, s.id),
        staged: (await brainState(w)).staged,
        commits: crashedCommits,
      }).toEqual({
        point,
        target: reached('target'),
        index: reached('index'),
        lines: Number(reached('log')),
        staged,
        commits: Number(reached('committed')),
      })
      await w.start()
      expect((await ledgerOf(w, s.id)).approved).toBe(Number(recorded))
      const r = await approve(w, s.id, { fingerprint: fp })
      const done = await brainState(w)
      expect({
        point,
        status: r.status,
        commits: done.commits - commits0,
        staged: done.staged,
        dirty: done.dirty,
        lines: approveLines(w, s.id),
        ledger: await ledgerOf(w, s.id),
        file: readBrain(w, `${path}.md`) === after,
        effectIsHead: r.data?.effect?.commit === (await headOf(w)),
        // 停机前已经提交的：补记用那次提交，不再写一遍。
        sameCommit: crashedCommits === 0 || (await headOf(w)) === crashedHead,
      }).toEqual({
        point,
        status: 200,
        commits: 1,
        staged: [],
        dirty: [],
        lines: 1,
        ledger: { approved: 1, state: 'approved', inbox: 'closed' },
        file: true,
        effectIsHead: true,
        sameCommit: true,
      })
      // 再点一次：返回同一个结果，什么都不新增。
      const again = await approve(w, s.id, { fingerprint: fp })
      expect([
        JSON.stringify(again.data) === JSON.stringify(r.data),
        (await commitCount(w)) - commits0,
        (await ledgerOf(w, s.id)).approved,
      ]).toEqual([true, 1, 1])
      // 停机留下的写锁不挡后来的写入（持有者已不在；停在记账之后时补记不用拿锁，锁由这次写入清走）。
      const next = docOf({ type: 'note', title: `之后 ${point}`, summary: '写锁' })
      expect([
        (await kbWrite(w, `internal/after-${point}`, next)).code,
        existsSync(lockFile),
      ]).toEqual([0, false])
      await w.stop()
    }
    // 中断点清单与核心登记的一一对上，另加中枢记账前后两点（新增中断点要在这里补一次停机）。
    expect(points).toEqual([...KB_APPROVE_POINTS, 'recording', 'recorded'])
  }, 120_000)
})
