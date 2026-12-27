import { afterAll, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { raindownPaths } from '../packages/core/src/index.ts'
import { reportOutcomeLine } from '../packages/core/src/reports/daily.ts'
import { copyHome } from './knowledge-e2e-fixtures.ts'
import {
  addRole,
  type Json,
  noModelCalls,
  type Target,
  target,
  taskOf,
  tempFile,
  tool,
  type World,
  webSession,
} from './observations-e2e-fixtures.ts'
import {
  addDays,
  at,
  createdItems,
  dayOfTally,
  daysAgo,
  deliveries,
  dropObservations,
  HOUR,
  inBackup,
  keepHome,
  latestBackup,
  MIN,
  type OutcomeRecord,
  outcomeItems,
  outcomeWorld,
  probeSource,
  push,
  pushSource,
  reportOf,
  restoreBackup,
  roleSentenceOf,
  sentenceOf,
  singleOutcome,
  WS,
  writeDecision,
} from './outcomes-e2e-fixtures.ts'

/**
 * 决策成效不开模型的端到端总验收（add-decision-outcomes 第 9 节）：9.1 一路追到成效、9.2 换工具接手、9.5 动作不重做。
 *
 * 9.1、9.2、9.5 第一组共用一个世界（子进程中枢、假时钟、本机靶子），按时间顺序推进：
 * F 07:00 靶子 503 → 分诊 → 建议 → 批准出修复任务 → 本人写引用修复任务的决策 → 工具 A 交第一版被退回 →
 * 工具 B 接着交第二版、取证通过、签收 → 本人补度量 → F 08:30 定下 → 观察日 O 分散坏 6 次 → J 08:30 判未达标。
 * 分诊、建议、取证各段本身已有第 4 步 `observations-e2e-fault`、`-evidence`、`-external` 覆盖，这里只串起来。
 */

const STEP = 5 * MIN
const DEMO_FIX = [
  'title: 修好演示官网',
  'fields:',
  '  - { name: output, label: 做了什么, type: text }',
  'checks:',
  '  - { checker: required_fields, params: { fields: [output] } }',
  '  - { checker: hub_probe, params: { source: demo-site } }',
  'observation: { days: 7 }',
  '',
].join('\n')
const TRIAGE_RULE = [
  '- id: site-down',
  '  when: { on: data, source: demo-site }',
  '  if: { check: consecutive_failures, n: 3 }',
  '  then: { open: triage, goal: 演示官网连续 3 次没探通：查一查是什么原因 }',
  '',
].join('\n')
const RETURN_REASON = '探测还是 503，请先把站点修好再交'
const count = <T>(xs: T[], p: (x: T) => boolean) => xs.filter(p).length

/** 9.1 的世界在三个 describe 之间共用（按文件里的先后执行）。 */
const s: {
  w?: World
  site?: Target
  F: string
  O: string
  J: string
  triage?: string
  suggestion?: string
  fix?: string
  claimId?: string
  aa?: string
  v2?: Record<string, unknown>
  v2Receipt?: string
  outcome?: OutcomeRecord
  /** 工具 B 接手时领取的返回、判定前后两次读决策（9.2 断言）。 */
  b?: Json
  k0?: Json
  k1?: Json
} = makeDays()
function makeDays() {
  const F = daysAgo(34)
  return { F, O: addDays(F, 1), J: addDays(F, 2) }
}
const DECISION = 'internal/decisions/fix-demo-site'
const TITLE = '修好演示官网后故障率降下来'

afterAll(async () => {
  await s.site?.close()
  await s.w?.close()
}, 60_000)

describe('9.1 交付合格但未达标（一路追到成效）', () => {
  test('靶子连续 503 → 自动开分诊 → 分诊角色提建议 → 本人批准出修复任务 → 交付、取证通过、签收 → 本人补度量 → 下一批定下 → 观察日 288 次里坏 6 次 → 到期未达标、收件箱 oc. 一条、09:00 那一轮推送一次且渠道实收一致、日报成效一行', async () => {
    const { F, O, J } = s
    const w = await outcomeWorld(at(F, 7, 0))
    s.w = w
    const site = await target(503)
    s.site = site
    await w.start({ notify: true })
    writeFileSync(join(raindownPaths(w.home).config, 'deliverables', 'demo-fix.yaml'), DEMO_FIX)
    await probeSource(w, 'demo-site', site.url(), 5)
    const triageBot = await addRole(w, 'triage-bot', [
      '--kind',
      'automated',
      '--workspace',
      WS,
      '--can',
      'data_query',
      '--can',
      'task_propose',
      '--automation-file',
      tempFile(w, 'triage-rules.yaml', TRIAGE_RULE),
    ])
    const aa = await addRole(w, 'aa', ['--kind', 'automated', '--workspace', WS])
    s.aa = aa.token

    // 1. 靶子连续 503 三次：自动开一张分诊任务，指给 triage-bot。
    await w.runTo(at(F, 7, 15), STEP, 1)
    const triage = (await w.events()).filter(
      (e) => e.type === 'task.created' && e.payload.automation?.rule === 'site-down',
    )
    expect(triage.length).toBe(1)
    s.triage = String(triage[0]?.task_id)
    // 2. 分诊角色领分诊任务、提一条建议（出自这张任务）：让 aa 按 demo-fix 修好站点。
    const tc = await w.api('POST', `/v1/tasks/${s.triage}/claim`, {}, triageBot.token)
    expect([tc.status, tc.body?.data?.claim?.mine]).toEqual([200, true])
    const proposed = await w.api(
      'POST',
      '/v1/suggestions',
      {
        workspace: WS,
        kind: 'task',
        task: {
          goal: '修好演示官网',
          assignee: 'aa',
          deliverable: 'demo-fix',
          owner_sign_off: true,
        },
        why: '演示官网连续 503',
        touches: ['code'],
        from_task: s.triage,
      },
      triageBot.token,
    )
    const proposal = proposed.body?.data?.suggestion
    expect([proposed.status, proposal?.kind, proposal?.by, proposal?.state]).toEqual([
      201,
      'task',
      'triage-bot',
      'pending',
    ])
    expect(proposal.id).toMatch(/.+/)
    s.suggestion = proposal.id
    // 3. 本人批准：建出修复任务。
    const shown = await w.api('GET', `/v1/suggestions/${s.suggestion}`)
    expect([shown.status, shown.body?.data?.content?.from_task]).toEqual([200, s.triage])
    const fingerprint = shown.body?.data?.candidate?.fingerprint
    expect(fingerprint).toMatch(/.+/)
    const before = await w.seq()
    const approved = await w.api('POST', `/v1/suggestions/${s.suggestion}/approve`, {
      fingerprint,
      assignee: 'aa',
      deliverable: 'demo-fix',
    })
    expect(approved.status).toBe(200)
    const created = (await w.events(before)).filter((e) => e.type === 'task.created')
    expect(created.length).toBe(1)
    s.fix = String(created[0]?.task_id)
    expect(approved.body?.data?.id).toBe(s.suggestion)
    expect(approved.body?.data?.effect?.task).toBe(s.fix)
    // 4. 本人先写一条引用修复任务的已批准决策（暂不写度量）。
    await writeDecision(w, DECISION, {
      title: TITLE,
      decided_on: addDays(F, -1),
      sources: [`task:${s.fix}`],
    })
    const token = s.aa as string
    const fix = s.fix as string
    // 5. 修复任务的交付走"换工具接手"（9.2 的断言见下一个 describe）。
    // 工具 A：直接调接口领取、交第一版（靶子还是 503，取证不通过）。
    const a = await w.api('POST', `/v1/tasks/${fix}/claim`, {}, token)
    expect([a.status, a.body?.data?.claim?.mine]).toEqual([200, true])
    s.claimId = String(a.body?.data?.claim?.claim_id)
    const v1 = await w.api(
      'POST',
      `/v1/tasks/${fix}/report`,
      {
        claim_id: s.claimId,
        status: 'ready',
        summary: '重启了服务',
        fields: { output: '重启了服务' },
      },
      token,
    )
    const first = v1.body?.data?.submission
    expect([v1.status, first?.task_id, first?.claim_id, first?.state, first?.status]).toEqual([
      200,
      fix,
      s.claimId,
      'pending',
      'verifying',
    ])
    expect(first.submission_id).toMatch(/.+/)
    await w.settle()
    expect((await taskOf(w, fix))?.delivery?.evidence).toMatchObject({ attempt: 1, state: 'fail' })
    // 本人退回第一版：任务仍在进行，领取还是那一条。
    const returned = await w.api('POST', `/v1/tasks/${fix}/return`, {
      submission_id: v1.body?.data?.submission?.submission_id,
      reason: RETURN_REASON,
    })
    expect([
      returned.status,
      returned.body?.data?.submission?.state,
      returned.body?.data?.submission?.submission_id,
    ]).toEqual([200, 'returned', v1.body.data.submission.submission_id])
    expect((await taskOf(w, fix))?.task?.status).toBe('running')
    // 关掉工具 A（之后不再用它）。工具 B：同一角色凭据经 MCP 领取 → 接手，换新领取编号；说明里有退回理由。
    const b = await tool(w, token, 'task_claim', { id: fix })
    s.b = b.doc
    expect([b.ok, b.doc?.claim?.mine]).toEqual([true, true])
    expect(b.doc.claim.claim_id).not.toBe(s.claimId)
    s.claimId = String(b.doc.claim.claim_id)
    expect(JSON.stringify(b.doc).includes(RETURN_REASON)).toBe(true)
    // 工具 B 读决策：读到条目，这时还没有成效（没写度量）。
    const k0 = await tool(w, token, 'kb_get', { id: DECISION })
    s.k0 = k0.doc
    expect([k0.ok, k0.doc?.id, k0.doc?.title, k0.doc?.outcomes]).toEqual([
      true,
      DECISION,
      TITLE,
      undefined,
    ])
    // 站点恢复后工具 B 交第二版：取证通过，本人签收。
    site.status(200)
    s.v2 = {
      id: fix,
      claim_id: s.claimId,
      status: 'ready',
      summary: '修好了反向代理',
      fields: { output: '修好了反向代理配置，探测已恢复' },
    }
    const v2 = await tool(w, token, 'raindown_report', s.v2)
    expect([
      v2.ok,
      v2.doc?.submission?.task_id,
      v2.doc?.submission?.claim_id,
      v2.doc?.submission?.duplicate,
      v2.doc?.submission?.state,
    ]).toEqual([true, fix, s.claimId, false, 'pending'])
    expect(v2.doc.submission.submission_id).toMatch(/.+/)
    s.v2Receipt = v2.doc.submission.submission_id
    expect(s.v2Receipt).not.toBe(first.submission_id)
    await w.settle()
    expect((await taskOf(w, fix))?.delivery?.evidence).toMatchObject({ attempt: 1, state: 'pass' })
    const accepted = await w.api('POST', `/v1/tasks/${fix}/accept`, { submission_id: s.v2Receipt })
    expect([
      accepted.status,
      accepted.body?.data?.task?.status,
      accepted.body?.data?.submission?.state,
      accepted.body?.data?.submission?.submission_id,
      accepted.body?.data?.submission?.claim_id,
    ]).toEqual([200, 'done', 'accepted', s.v2Receipt, s.claimId])
    const record = (await taskOf(w, fix))?.delivery?.record
    expect(record?.submitted?.submission_id).toBe(s.v2Receipt)
    expect(record?.signed?.by).toBe('user')
    // 6. 本人给原决策补度量。
    // 本人给原决策补度量：sources 仍含修复任务，失败比例，基线 5，目标 2，观察 1 天，至少 100 次。
    await writeDecision(w, DECISION, {
      title: TITLE,
      decided_on: addDays(F, -1),
      sources: [`task:${s.fix}`],
      measure: { source: 'demo-site' },
      judge_on: J,
    })
    await w.runTo(at(F, 8, 35), STEP, 1)
    await reportOf(w, addDays(F, -1))
    const fixed = await singleOutcome(w, DECISION)

    expect([
      fixed.fixed.fixed_on,
      fixed.fixed.first_day,
      fixed.fixed.last_day,
      fixed.fixed.tasks,
      fixed.judged,
    ]).toEqual([F, O, O, [s.fix], null])
    const k1 = await tool(w, token, 'kb_get', { id: DECISION })
    expect([k1.ok, k1.doc?.id]).toEqual([true, DECISION])
    s.k1 = k1.doc
    expect(k1.doc?.outcomes).toEqual([
      { id: fixed.record, state: 'pending', judge_on: J, sentence: roleSentenceOf(fixed) },
    ])

    // 观察日：第 20、60、100、140、180、240 个计划时刻各坏一次。
    const bads = new Set([20, 60, 100, 140, 180, 240])
    const triageBefore = count(await w.events(), (e) => e.type === 'task.created')
    while (w.now < at(J, 8, 25)) {
      const i = Math.round((w.now + STEP - at(O)) / STEP)
      site.status(bads.has(i) ? 503 : 200)
      await w.steps(STEP, 1, 1)
    }
    site.status(200)
    const onO = (await w.samples('demo-site')).filter(
      (x) => x.received_at >= at(O) && x.received_at < at(J),
    )
    expect([
      onO.length,
      onO.filter((x) => x.status === 'fail').length,
      onO[0]?.received_at === at(O),
    ]).toEqual([288, 6, true])
    expect(
      onO.every(
        (x, i) => x.received_at === at(O) + i * STEP && x.status === (bads.has(i) ? 'fail' : 'ok'),
      ),
    ).toBe(true)
    expect(count(await w.events(), (e) => e.type === 'task.created')).toBe(triageBefore)
    const pushedBefore = await deliveries(w)
    const batch = await w.seq()
    await w.runTo(at(J, 8, 31), STEP, 1)
    const report = await reportOf(w, O)
    await w.settle()
    const o = await singleOutcome(w, DECISION)

    s.outcome = o
    expect(dayOfTally(o.tallies[0])).toEqual({
      date: O,
      complete: true,
      reasons: [],
      counted: 288,
      bad: 6,
      unknown: 0,
      gaps: [],
    })
    expect([o.judged?.verdict, o.judged?.judged_on, o.judged?.missing]).toEqual([
      'missed',
      J,
      undefined,
    ])
    // 收件箱恰好一条 oc.<编号>（Decide），没有新任务。
    expect(await deliveries(w)).toBe(pushedBefore)
    const items = await outcomeItems(w)
    expect(items.map((i) => [i.id, i.state, i.level, i.title.includes(TITLE)])).toEqual([
      [`oc.${o.record}`, 'open', 'decide', true],
    ])
    expect(items[0]?.body.includes(sentenceOf(o))).toBe(true)
    // Decide 级按 09:00 那一轮推送：走过 09:00 后，这条恰好推送一次，渠道实收与账本的推送记录一致。
    await w.runTo(at(J, 9, 5), STEP, 1)
    await w.settle()
    const after = await w.events(batch)
    const pushed = after.filter((e) => e.type === 'inbox.pushed' && e.payload.op === 'send')
    expect(
      pushed.filter((e) => (e.payload.item_ids as string[]).includes(`oc.${o.record}`)).length,
    ).toBe(1)
    expect((await deliveries(w)) - pushedBefore).toBe(pushed.length)
    expect(count(after, (e) => e.type === 'task.created')).toBe(0)
    // 日报成效一节有这一行。
    expect(report.payload.outcomes).toEqual([
      { record: o.record, decision: DECISION, title: TITLE, verdict: 'missed' },
    ])
    const shownReport = await w.rd(['report', 'show', '--date', O], { json: false })
    expect(shownReport.code).toBe(0)
    expect(shownReport.out.includes(reportOutcomeLine(report.payload.outcomes[0]))).toBe(true)
    expect(noModelCalls(w)).toBe(true)
  }, 300_000)
})

describe('9.2 换工具接手', () => {
  test('9.1 的修复任务：工具 A（直接调接口）领取、交第一版被本人退回；关掉 A，工具 B（MCP）凭同一角色凭据接手（换新领取编号），读到退回理由与决策；判定前读决策是"在测"，判定后读到"未达标"和那句人话', async () => {
    const w = s.w as World
    const token = s.aa as string
    const o = s.outcome as OutcomeRecord
    const { J } = s
    // 工具 B 接手：换成新的领取编号、说明里有退回理由；读决策时还没有成效。
    expect([s.b?.claim?.mine, s.b?.claim?.claim_id]).toEqual([true, s.claimId])
    expect(JSON.stringify(s.b).includes(RETURN_REASON)).toBe(true)
    expect([s.k0?.title ?? s.k0?.entry?.title, s.k0?.outcomes]).toEqual([TITLE, undefined])
    // 定下后、判定前：在测。
    expect(s.k1?.outcomes?.map((x: Json) => [x.id, x.state, x.verdict])).toEqual([
      [o.record, 'pending', undefined],
    ])
    // 工具 B 再读决策：未达标和那句人话。
    const k2 = await tool(w, token, 'kb_get', { id: DECISION })
    expect([k2.ok, k2.doc?.id]).toEqual([true, DECISION])
    expect(k2.doc?.outcomes).toEqual([
      {
        id: o.record,
        state: 'judged',
        verdict: 'missed',
        late: false,
        judge_on: J,
        sentence: roleSentenceOf(o),
      },
    ])
    expect(roleSentenceOf(o)).toBe(sentenceOf(o))
  }, 300_000)
})

describe('9.1 网页：从故障一路点到成效', () => {
  test('从分诊任务页开始，只点页面里的链接：分诊任务 → 它提出的建议 → 建议批准出的修复任务 → 修复任务的成效 → 成效页的决策条目；每一跳都核对打开的是哪一条', async () => {
    const w = s.w as World
    const o = s.outcome as OutcomeRecord
    if (!s.triage || !s.suggestion || !s.fix) throw new Error('9.1 没有走完')
    const web = await webSession(w)
    /** 页面里所有链接（按出现顺序，解开 &amp;）。 */
    const hrefs = (html: string) =>
      [...html.matchAll(/href="([^"]+)"/g)].map((m) => (m[1] ?? '').replaceAll('&amp;', '&'))
    /** 在当前页里找唯一一条指向 `want` 的链接并打开；返回打开的页面。 */
    const click = async (html: string, want: string) => {
      const hits = hrefs(html).filter((h) => h === want)
      expect([want, hits.length > 0]).toEqual([want, true])
      const page = await web.get(hits[0] as string)
      expect([want, page.status]).toEqual([want, 200])
      return page.html
    }
    const attr = (html: string, name: string) =>
      [...html.matchAll(new RegExp(`${name}="([^"]+)"`, 'g'))].map((m) => m[1])

    // 起点：分诊任务页（入口地址只有这一个，之后都从页面里点）。
    const start = await web.get(`/ui/tasks/${encodeURIComponent(s.triage)}`)
    expect([start.status, attr(start.html, 'data-task-id')]).toEqual([200, [s.triage]])
    // 第一跳：任务页"这张任务提出的建议"里的那条。
    expect(attr(start.html, 'data-suggestion')).toEqual([s.suggestion])
    const sug = await click(start.html, `/ui/suggestions/${encodeURIComponent(s.suggestion)}`)
    // 建议页"详情"里的建议编号，就是这一条。
    expect(/建议编号[\s\S]*?<code[^>]*>([^<]+)<\/code>/.exec(sug)?.[1]).toBe(s.suggestion)
    // 建议页指回出处的分诊任务。
    expect(hrefs(sug).includes(`/ui/tasks/${encodeURIComponent(s.triage)}`)).toBe(true)
    // 第二跳：建议批准后出的修复任务。
    const fix = await click(sug, `/ui/tasks/${encodeURIComponent(s.fix)}`)
    expect(attr(fix, 'data-task-id')).toEqual([s.fix])
    // 约定里的观察期只作记录，页面写明到期检查要靠决策里的成效目标。
    expect(fix.includes('完成后不会自动检查')).toBe(true)
    // 第三跳：修复任务页的成效一节。
    const page = await click(fix, `/ui/outcomes/${o.record}`)
    expect([attr(page, 'data-outcome'), attr(page, 'data-state')]).toEqual([[o.record], ['judged']])
    // 成效页列着这张修复任务，能点回去。
    expect(attr(page, 'data-task')).toEqual([s.fix])
    expect(hrefs(page).includes(`/ui/tasks/${encodeURIComponent(s.fix)}`)).toBe(true)
    // 第四跳：决策条目页。
    const entryHref = hrefs(page).filter((h) => h.startsWith('/ui/knowledge/entry/'))
    expect(entryHref.length).toBe(1)
    const entry = await click(page, entryHref[0] as string)
    expect(decodeURIComponent(entryHref[0] as string)).toBe(`/ui/knowledge/entry/${DECISION}`)
    expect(/<title>([^<]*)<\/title>/.exec(entry)?.[1]?.startsWith(TITLE)).toBe(true)
  }, 120_000)
})

describe('9.5 动作不重做', () => {
  test('判完、条目发完后做一份真实备份；放回同一份备份重启两次：判定、日报、oc. 条目、分诊任务、修复任务各仍只有一份，备份前的事件逐条不变；同一结果单原样重交返回同一回执。正向对照：第一次启动补发了另一天的日报', async () => {
    const w = s.w as World
    const o = s.outcome as OutcomeRecord
    const { J } = s
    const J1 = addDays(J, 1)
    await w.stop()
    // 次日 03:31 起中枢：当天还没有备份，启动时做一份在线备份（判定与条目都已在账本里）。
    w.now = at(J1, 3, 31)
    await w.start({ notify: true })
    const backup = await latestBackup(w)
    await w.stop()
    // 放回前先核对备份里确有这条判定、这条条目和那份日报。
    const inB = await inBackup<{ type: string; n: number }>(
      backup.file,
      `SELECT type, count(*) AS n FROM events WHERE (type = 'outcome.judged' AND json_extract(payload_json, '$.record') = ?)
         OR (type = 'inbox.item_created' AND json_extract(payload_json, '$.item_id') = ?)
         OR (type = 'report.daily' AND json_extract(payload_json, '$.date') = ?) GROUP BY type ORDER BY type`,
      o.record,
      `oc.${o.record}`,
      s.O,
    )
    expect(inB.map((r) => [r.type, r.n])).toEqual([
      ['inbox.item_created', 1],
      ['outcome.judged', 1],
      ['report.daily', 1],
    ])
    const lastInBackup =
      (await inBackup<{ s: number }>(backup.file, 'SELECT max(seq) AS s FROM events'))[0]?.s ?? 0
    const beforeEvents = JSON.stringify((await w.events()).filter((e) => e.seq <= lastInBackup))

    const business = async () => {
      const ev = await w.events()
      return {
        tasks: ev.filter((e) => e.type === 'task.created').map((e) => e.task_id),
        judged: count(ev, (e) => e.type === 'outcome.judged'),
        reportO: count(ev, (e) => e.type === 'report.daily' && e.payload.date === s.O),
        items: count(
          ev,
          (e) => e.type === 'inbox.item_created' && e.payload.item_id === `oc.${o.record}`,
        ),
        triage: count(
          ev,
          (e) => e.type === 'task.created' && e.payload.automation?.rule === 'site-down',
        ),
        fix: count(ev, (e) => e.type === 'task.created' && e.task_id === s.fix),
        accepted: count(ev, (e) => e.type === 'task.accepted' && e.task_id === s.fix),
      }
    }
    if (!s.triage || !s.fix) throw new Error('没有分诊和修复任务编号')
    const once = {
      tasks: [s.triage, s.fix],
      judged: 1,
      reportO: 1,
      items: 1,
      triage: 1,
      fix: 1,
      accepted: 1,
    }

    // 第一次：放回备份、09:00 启动。调度补发 J 那一次（日报日期 J，备份里没有）——正向对照：确实补发了一份。
    restoreBackup(w, backup.file)
    expect(await w.seq()).toBe(lastInBackup)
    w.now = at(J1, 9, 0)
    await w.start({ notify: true, backup: false })
    expect((await reportOf(w, J)).seq).toBeGreaterThan(lastInBackup)
    await w.settle()
    const samePrefix = async () =>
      JSON.stringify((await w.events()).filter((e) => e.seq <= lastInBackup)) === beforeEvents
    expect(await samePrefix()).toBe(true)
    expect(await business()).toEqual(once)
    const reportsJ = async () =>
      count(await w.events(), (e) => e.type === 'report.daily' && e.payload.date === J)
    expect(await reportsJ()).toBe(1)
    // 同一结果单原样重交：同一回执，账本不变。
    const seq0 = await w.seq()
    const again = await tool(w, s.aa as string, 'raindown_report', s.v2 as Json)
    expect([again.ok, again.doc?.submission?.submission_id]).toEqual([true, s.v2Receipt])
    const receipt = again.doc.submission
    expect([
      again.doc.seq,
      receipt.duplicate,
      receipt.task_id,
      receipt.claim_id,
      receipt.state,
      receipt.status,
      receipt.decision?.by,
    ]).toEqual([null, true, s.fix, s.claimId, 'accepted', 'done', 'user'])
    expect(await w.seq()).toBe(seq0)
    await w.stop()

    // 第二次：再起一次（同一天，J 的日报已在）：不再写日报，判定、条目、任务都不多。
    w.now = at(J1, 9, 10)
    const seq1 = await w.seq()
    await w.start({ notify: true, backup: false })
    await w.settle()
    expect(await samePrefix()).toBe(true)
    expect(await business()).toEqual(once)
    expect(await reportsJ()).toBe(1)
    expect(
      (await w.events(seq1)).filter((e) => !['hub.started', 'hub.stopped'].includes(e.type)),
    ).toEqual([])
    expect((await outcomeItems(w)).map((i) => i.id)).toEqual([`oc.${o.record}`])
    expect((await createdItems(w, seq1)).length).toBe(0)
    await w.stop()
    await keepHome(w, {
      dir: '9.1-fault-to-outcome',
      title:
        '从故障一路追到成效：分诊 → 建议已批准 → 修复任务（换工具接手、取证通过、已完成）→ 到期未达标',
      observe_days: [s.O],
      judge_day: J,
      timezone: 'Asia/Shanghai',
      timeline: `${s.F} 故障、分诊、建议已批准、修复交付，补上成效目标后生效；${s.O} 观察，288 次里异常 6 次；${J1} 放回备份重启两次`,
      pages: [
        {
          page: `/ui/tasks/${s.triage}`,
          shows:
            '分诊任务（领取已到期、等你安排）；从这里只点链接，到建议、修复任务、成效页、决策条目页',
        },
        {
          page: `/ui/suggestions/${s.suggestion}`,
          shows: '建议已批准，链回分诊任务、链到修复任务',
        },
        {
          page: `/ui/tasks/${s.fix}`,
          shows: '修复任务已完成；交付约定写着观察期 7 天、只作记录；相关决策的成效一节链到成效页',
        },
        {
          page: `/ui/knowledge/entry/${DECISION}`,
          shows: '决策条目：状态已批准，写着成效目标与判定日',
        },
        {
          page: `/ui/outcomes/${o.record}`,
          shows: '未达标，实测 2.09%（288 次里 6 次），每天统计有效 288 次、其中异常 6 次',
        },
        { page: `/ui/reports/${s.O}`, shows: '日报的成效判定一节一行未达标' },
        { page: '/ui/inbox', shows: `成效未达标一条（oc.${o.record}）；另有分诊任务领取到期一条` },
      ],
    })
  }, 300_000)

  test('观察 3 天的度量记下第 1 天后做一份备份；第 2 天中午采样文件换成空库并放回备份，当天恢复写入、采满第 3 天：第 1 天的计数仍在不重算，第 2 天 not_covered，到期证据不足只列第 2 天。对照组同一份备份放回时采样文件还在、停机短于空档阈值：三天都完整，到期正常判', async () => {
    const G = daysAgo(18)
    const [D1, D2, D3, JG] = [1, 2, 3, 4].map((n) => addDays(G, n)) as [
      string,
      string,
      string,
      string,
    ]
    const ID = 'internal/decisions/meter-three-days'
    // 每天 09:00 做在线备份：第 2 天 08:30 记下第 1 天之后，09:00 的那份就含它。
    const main = await outcomeWorld(at(G, 7, 0), { backupAt: '09:00' })
    const ctl = await outcomeWorld(at(G, 7, 0), { backupAt: '09:00' })
    try {
      await main.start()
      await pushSource(main, 'meter', 60)
      await writeDecision(main, ID, {
        title: '计量推送三天',
        decided_on: addDays(G, -1),
        measure: { source: 'meter', observe_days: 3, min_samples: 50 },
        judge_on: JG,
      })
      // 本人每小时整点推一条（本人写的算数）。
      const hourly = async (w: World, until: number) => {
        while (w.now < until) {
          const next = Math.min(until, (Math.floor(w.now / HOUR) + 1) * HOUR)
          await w.advance(next - w.now)
          if (w.now % HOUR === 0) expect(await push(w, 'meter', [{ status: 'ok' }])).toBe(200)
        }
      }
      expect(await push(main, 'meter', [{ status: 'ok' }])).toBe(200)
      await hourly(main, at(D2, 9, 30))
      await reportOf(main, D1)
      const o1 = await singleOutcome(main, ID)

      expect(o1.tallies.map((t) => dayOfTally(t))).toEqual([
        { date: D1, complete: true, reasons: [], counted: 24, bad: 0, unknown: 0, gaps: [] },
      ])
      const day1Seq = o1.seqs.tallied[0]
      const backup = await latestBackup(main)
      expect(
        (
          await inBackup<{ n: number }>(
            backup.file,
            "SELECT count(*) AS n FROM events WHERE type = 'outcome.tallied' AND seq = ?",
            day1Seq ?? 0,
          )
        )[0]?.n,
      ).toBe(1)
      await hourly(main, at(D2, 12, 0))
      await main.stop()
      // 对照组：同一时刻的整份数据目录。
      copyHome(main, ctl)
      ctl.now = main.now
      // 主组：采样文件换成空库，放回备份；对照组：只放回备份。
      dropObservations(main)
      restoreBackup(main, backup.file)
      restoreBackup(ctl, backup.file)
      for (const w of [main, ctl]) {
        await w.start({ backup: false })
        await hourly(w, at(JG, 8, 31))
        await reportOf(w, D3)
      }
      const m = await singleOutcome(main, ID)
      const c = await singleOutcome(ctl, ID)

      // 主组：第 1 天那条计数仍是备份里的那条（同一序号），没有第二条；第 2 天 not_covered，第 3 天完整。
      expect(m.tallies[0]).toEqual(o1.tallies[0])
      expect(c.tallies[0]).toEqual(o1.tallies[0])
      expect(m.tallies.map((t) => [t.counted, t.bad, t.unknown])).toEqual([
        [24, 0, 0],
        [11, 0, 0],
        [24, 0, 0],
      ])
      expect(m.seqs.tallied[0]).toBe(day1Seq)
      expect(m.tallies.map((t) => [t.date, t.complete, [...t.reasons]])).toEqual([
        [D1, true, []],
        [D2, false, ['not_covered']],
        [D3, true, []],
      ])
      expect([m.judged?.verdict, m.judged?.missing]).toEqual([
        'insufficient',
        { days: [{ date: D2, reasons: ['not_covered'] }] },
      ])
      expect(m.judged?.verdict).not.toBe('missed')
      // 对照组：三天都完整，到期正常判。
      expect(c.seqs.tallied[0]).toBe(day1Seq)
      expect(c.tallies.map((t) => [t.date, t.complete, t.counted])).toEqual([
        [D1, true, 24],
        [D2, true, 24],
        [D3, true, 24],
      ])
      expect([c.judged?.verdict, c.judged?.missing]).toEqual(['met', undefined])
      for (const w of [main, ctl]) await w.stop()
      await keepHome(main, {
        dir: '9.5-restore-swap-samples',
        title: '观察到一半时放回备份、采样文件也换过：第 2 天统计不到全部数据，到期证据不足',
        observe_days: [D1, D2, D3],
        judge_day: JG,
        timezone: 'Asia/Shanghai',
        timeline: `${G} 成效目标生效；${D2} 09:00 备份，12:00 停机、换空采样文件并放回备份`,
        pages: [{ page: `/ui/outcomes/${m.record}`, shows: `证据不足，只列 ${D2}` }],
      })
    } finally {
      await main.close()
      await ctl.close()
    }
  }, 300_000)
})
