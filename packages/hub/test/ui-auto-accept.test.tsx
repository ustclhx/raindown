import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type AffectedTasksView, type DailyReport, describeAffected } from '@raindown/core'
import { ProjectNames } from '../src/ui/project-names.ts'
import { fragment } from '../src/ui/render.ts'
import { ReportPage } from '../src/ui/report-views.tsx'
import { AffectedGroups } from '../src/ui/role-views.tsx'
import { AutoAccepted } from '../src/ui/task-actions-view.tsx'
import type { NormOutcome, TaskNormView } from '../src/ui/task-knowledge.ts'
import type { TaskPageModel } from '../src/ui/task-views.tsx'
import { inShell } from './bare-page.ts'
import { readPages, specPage } from './brain-pages.ts'
import { WS } from './delivery-fixtures.ts'
import { cliShow, signOffWordingProblems } from './no-sign-off-wording.ts'
import { type ProbeTarget, portReleased, startTarget } from './probe-target.ts'
import { principalPath } from './roles-fixtures.ts'
import { boardCards, cardHtml, type UiEnv, uiEnv, unescapeHtml } from './ui-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/**
 * 普通任务自动完成的网页部分（add-auto-accept D2–D6；task-board-web "新建任务页""任务详情页""网页上的签收与退回"，
 * suggestions 的预览，daily-report 的一行）：要不要亲自看写在建任务处，自动完成不写成签收，不对能退回。
 */

const BOT = 2
const TRIAGE = 6
const envs: UiEnv[] = []
const targets: ProbeTarget[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) e.cleanup()
  for (const t of targets.splice(0)) {
    await t.close()
    expect(await portReleased(t.port)).toBe(true)
  }
})
async function setup(o: Parameters<typeof uiEnv>[0] = {}) {
  const e = await uiEnv({
    roles: true,
    extraRoles: {
      triage: {
        file: { name: '分诊', kind: 'automated', workspaces: [WS], can: ['task_propose'] },
        creds: [TRIAGE],
      },
    },
    ...o,
  })
  envs.push(e)
  return e
}

/** 一页的可见文字；网页说法守卫一起核。 */
async function text(e: UiEnv, path: string) {
  const r = await e.get(path)
  expect(r.status).toBe(200)
  expect(webWordingProblems(r.html).map((p) => p.word)).toEqual([])
  return visibleText(unescapeHtml(r.html))
}
const writeSpec = (e: UiEnv, name: string, title: string, check: string) =>
  specPage(
    { home: e.home, workspace: WS },
    name,
    `title: ${title}\nfields:\n  - { name: output, label: 产出, type: text }\nchecks:\n  - { checker: required_fields, params: { fields: [output] } }\n  - ${check}\n`,
  )
const HUMAN = '{ checker: human_confirm, }'

async function submit(e: UiEnv, id: string, output = '第一版') {
  const c = await e.roleCall(BOT, 'POST', `/v1/tasks/${id}/claim`, {})
  readPages(e.store, id)
  const r = await e.roleCall(BOT, 'POST', `/v1/tasks/${id}/report`, {
    claim_id: c.body.data.claim.claim_id,
    status: 'ready',
    summary: '整理好了',
    fields: { output },
  })
  if (r.status !== 200) throw new Error(r.text)
  await e.reactor?.idle()
  return r.body.data.submission.submission_id as string
}
const plain = (e: UiEnv, over: Record<string, unknown> = {}) =>
  e.create({ owner_sign_off: false, assignee: 'bot', ...over })
const has = (html: string, form: string) => html.includes(`data-form="${form}"`)

describe('新建任务页的"我要亲自看"', () => {
  test('缺省不勾；写明不勾会怎样、哪些约定总要你签收；漏填被拒后勾选还在，建成后等你签收', async () => {
    const e = await setup()
    writeSpec(e, 'checked', '要人看的约定', HUMAN)
    const page = await e.get('/ui/tasks/new')
    expect(page.html).toContain('name="sign_off" value="yes" class=')
    const t = await text(e, '/ui/tasks/new')
    expect(t).toContain('检查都通过就自动完成')
    expect(t).toMatch(/“要人看的约定”[^。]*本来就要你签收，不勾也一样/)
    const form = {
      _key: e.hidden(page.html, '_key'),
      workspace: WS,
      goal: '',
      deliverable: 'general',
      assignee: 'bot',
      sign_off: 'yes',
    }
    const bad = await e.post('/ui/tasks', form)
    expect(bad.status).toBe(400)
    expect(bad.html).toContain('name="sign_off" value="yes" checked=""')
    const ok = await e.post('/ui/tasks', { ...form, goal: '要看的活' })
    const id = ok.location?.split('/').at(-1) ?? ''
    expect(e.store.getTask(id)?.contract).toMatchObject({ owner_sign_off: true })
    expect(await text(e, `/ui/tasks/${id}`)).toContain('要你签收（建任务时要求你亲自看）')
    await submit(e, id)
    expect(e.store.getTask(id)?.status).toBe('verifying')
    const waiting = await e.get(`/ui/tasks/${id}`)
    expect([
      has(waiting.html, 'sign-off'),
      waiting.html.includes(`formaction="/ui/tasks/${id}/return"`),
    ]).toEqual([true, true])
    expect(waiting.html).toContain('data-why="owner_sign_off"')
  })

  test('没勾但约定里有人工确认：任务页写明因为约定，仍等你签收', async () => {
    const e = await setup()
    writeSpec(e, 'checked', '要人看的约定', HUMAN)
    const task = await plain(e, { playbook: 'checked' })
    await submit(e, task.id)
    const page = await e.get(`/ui/tasks/${task.id}`)
    expect(page.html).toContain('data-why="human_confirm"')
    expect(await text(e, `/ui/tasks/${task.id}`)).toContain('要你签收（这类活都要你签收）')
  })
})

describe('自动完成的任务', () => {
  test('看板与任务页写自动完成、通过了哪几项、不写签收；本人签收的仍写已完成', async () => {
    const e = await setup()
    const auto = await plain(e, { goal: '自动完成的' })
    expect(await text(e, `/ui/tasks/${auto.id}`)).toContain('检查都通过就自动完成，有问题再找你')
    await submit(e, auto.id)
    const signed = await plain(e, { goal: '签收的', owner_sign_off: true })
    const sub = await submit(e, signed.id)
    await e.post(`/ui/tasks/${signed.id}/accept`, { _submission: sub })

    const board = await e.get('/ui/board')
    expect(boardCards(board.html).map((c) => c.column)).toEqual(['done', 'done'])
    expect(cardHtml(board.html, auto.id)).toContain('自动完成，没有经过你确认')
    expect(cardHtml(board.html, signed.id)).not.toContain('自动完成')

    const page = await e.get(`/ui/tasks/${auto.id}`)
    const t = await text(e, `/ui/tasks/${auto.id}`)
    expect(t).toContain('没有经过你确认。通过的检查：必填项。')
    expect(t).toContain('已经写进知识库的内容不会撤回，接着做的其他任务也不会停')
    expect(page.html).toContain('<span data-record="signed">自动完成，没有经过你确认</span>')
    expect([has(page.html, 'sign-off'), has(page.html, 'return')]).toEqual([false, true])
    // 先看到结果单，再看到退回。
    expect(page.html.indexOf('data-section="submissions"')).toBeLessThan(
      page.html.indexOf('data-section="actions"'),
    )
    expect(has((await e.get(`/ui/tasks/${signed.id}`)).html, 'return')).toBe(false)
    // 列表接口同样分得开。
    const list = (await e.call('GET', '/v1/tasks')).body.data.tasks as {
      id: string
      auto_accepted?: boolean
    }[]
    expect(list.filter((x) => x.auto_accepted).map((x) => x.id)).toEqual([auto.id])
  })

  test('任务带的规范没核对的分开说：只作提醒的，和没核过的；能点到“按哪几页做”', () => {
    const norm = (id: string, outcome: NormOutcome): TaskNormView => ({
      id: `norms/${id}`,
      title: null,
      version: 1,
      effective_on: '2026-12-01',
      text: '正文',
      outcome,
      now: 'same',
    })
    const remind = norm('a', { kind: 'remind' })
    const missed = norm('b', {
      kind: 'review',
      role: 'editor',
      state: 'unknown',
      why: null,
      external: false,
      review: null,
    })
    const passed = norm('c', { kind: 'program', done: true })
    const said = (norms: TaskNormView[]) => {
      const model = {
        auto_accepted: 's-1',
        submissions: [{ submission_id: 's-1', submitted_by: 'role:bot', checks: [] }],
        knowledge: {
          state: 'ok',
          playbook: null,
          reads: [],
          norms,
          omitted: 0,
          broken: [],
          skills: [],
        },
        task: { id: 't-1', contract: {}, basis: null },
        names: new Map(),
        talk: undefined,
        run: null,
      } as unknown as TaskPageModel
      return fragment(<AutoAccepted model={model} />)
    }
    expect(said([passed])).not.toContain('data-norms-unchecked')
    expect(visibleText(said([passed, remind]))).toMatch(
      /有 1 条规范只作提醒，没有核对 *，具体见 *按哪几页做/,
    )
    expect(visibleText(said([missed]))).toMatch(/有 1 条规范没核过 *，具体见/)
    expect(visibleText(said([remind, missed]))).toContain(
      '有 1 条规范没核过，另有 1 条只作提醒，没有核对',
    )
    expect(said([remind])).toContain('href="#knowledge"')
  })

  test('退回要写原因；退回后指回原来的角色并显示原因；另一个旧窗口再退回不写入', async () => {
    const e = await setup()
    const task = await plain(e)
    const sub = await submit(e, task.id)
    const empty = await e.post(`/ui/tasks/${task.id}/return`, { _submission: sub, _note: ' ' })
    expect(visibleText(empty.html)).toContain('请写明退回原因')
    expect(e.store.getTask(task.id)?.status).toBe('done')

    const r = await e.post(`/ui/tasks/${task.id}/return`, { _submission: sub, _note: '缺少截图' })
    expect(r.status).toBe(303)
    expect(e.store.getTask(task.id)?.status).toBe('queued')
    const t = await text(e, `/ui/tasks/${task.id}`)
    expect(t).toMatch(/你退回了自动完成的结果\s+原因：缺少截图/)
    expect(t).toContain('等它重新领取')

    const count = e.eventCount()
    const old = await e.post(`/ui/tasks/${task.id}/return`, { _submission: sub, _note: '又退' })
    expect(old.status).toBe(409)
    expect(visibleText(old.html)).toContain('这张任务在你打开页面之后变了，这次没有退回')
    expect(e.eventCount()).toBe(count)
  })

  test('建任务时没指给谁：退回后看板与任务页写指给交这一版的角色；角色进不了项目时写明没指给谁', async () => {
    const e = await setup()
    const a = await plain(e, { assignee: undefined })
    const subA = await submit(e, a.id)
    await e.post(`/ui/tasks/${a.id}/return`, { _submission: subA, _note: '不对' })
    expect(e.store.getTask(a.id)?.contract).not.toHaveProperty('assignee')
    expect(cardHtml((await e.get('/ui/board')).html, a.id)).toContain('>自动评审<')
    expect((await e.get(`/ui/tasks/${a.id}`)).html).toContain(
      '<span data-assignee="true">自动评审</span>',
    )

    const b = await plain(e)
    const subB = await submit(e, b.id)
    const { rmSync } = await import('node:fs')
    rmSync(principalPath(e.home, 'bot'))
    // 退回之前不能承诺一定交给它重做。
    expect(await text(e, `/ui/tasks/${b.id}`)).toContain('原角色还能接就指给它，否则由你重新安排')
    await e.post(`/ui/tasks/${b.id}/return`, { _submission: subB, _note: '不对' })
    // 建任务时指给了 bot，退回后不再指给它：不能还显示原来的指派。
    expect(cardHtml((await e.get('/ui/board')).html, b.id)).toContain('没指定')
    expect(await text(e, `/ui/tasks/${b.id}`)).toContain('没有指给任何角色')
  })
})

test('只在等自动检查：写"自动检查中"、不算等你；没通过后写明为什么要你看', async () => {
  const t = await startTarget((_q, res) => {
    res.statusCode = 500
    res.end('x')
  })
  targets.push(t)
  t.hold()
  const e = await setup({ probe: { timeoutMs: 5_000 } })
  mkdirSync(join(e.home, 'config', 'sources'), { recursive: true })
  writeFileSync(
    join(e.home, 'config', 'sources', 'site.yaml'),
    `name: 站点\nworkspace: ${WS}\norigin: internal\nprobe:\n  url: ${t.url()}\n  every_minutes: 5\n`,
  )
  writeSpec(e, 'probed', '要查网址', '{ checker: hub_probe, params: { source: site } }')
  const task = await plain(e, { playbook: 'probed' })
  await submit(e, task.id)
  const board = await e.get('/ui/board')
  expect(boardCards(board.html).map((c) => c.column)).toEqual(['doing'])
  expect(cardHtml(board.html, task.id)).toContain('自动检查中')
  const wait = await text(e, `/ui/tasks/${task.id}`)
  expect(wait).toContain('现在不用操作：检查通过就自动完成')
  // 页头和这份结果单旁边各写着现在的状态。
  expect(wait).toContain('进行中 · 自动检查中')
  const { html: waiting } = await e.get(`/ui/tasks/${task.id}`)
  const mine = /<p [^>]*data-submitted-by="([^"]+)">([\s\S]*?)<\/p>/.exec(waiting)
  expect(mine?.[1]).toBe(e.store.taskSubmissions(task.id).at(-1)?.submission_id)
  expect(visibleText(mine?.[2] ?? '')).toContain('自动检查中')
  expect(wait).toContain('换手会作废当前结果单')
  const shown = cliShow((await e.call('GET', `/v1/tasks/${task.id}`)).body.data)
  expect(shown).toContain('自动检查中')
  expect(shown).toContain('换手用：当前结果单 s-')
  expect(signOffWordingProblems(wait)).toEqual([])
  expect(signOffWordingProblems(shown)).toEqual([])
  // 查着的时候撤销它的凭据：受影响任务的名单不分在查还是等你，两处都不能统称"等验收"。
  const affected: AffectedTasksView = [
    {
      group: 'verifying',
      actions: ['takeover', 'reassign'],
      tasks: [{ id: task.id, goal: '整理', status: 'verifying', due_at: null }],
    },
  ]
  for (const list of [
    describeAffected(affected),
    visibleText(fragment(<AffectedGroups affected={affected} />)),
  ]) {
    expect(list).toContain('已交结果，正在检查或等你签收')
    expect(list).not.toContain('等验收')
  }

  await t.waitRequests(1)
  t.release()
  await e.evidence?.idle()
  expect(boardCards((await e.get('/ui/board')).html).map((c) => c.column)).toEqual(['waiting_you'])
  expect(await text(e, `/ui/tasks/${task.id}`)).toContain('自动检查没通过，所以没有自动完成')
})

describe('建议页', () => {
  const propose = async (e: UiEnv, task: Record<string, unknown>) => {
    const r = await e.roleCall(TRIAGE, 'POST', '/v1/suggestions', {
      workspace: WS,
      kind: 'task',
      task: { goal: '调一下超时', ...task },
      why: '最近常超时',
      touches: ['config'],
    })
    if (r.status !== 201) throw new Error(r.text)
    return r.body.data.suggestion.id as string
  }
  const approval = (html: string) =>
    unescapeHtml(/name="approval" value="([^"]*)"/.exec(html)?.[1] ?? '')

  test('提议要求亲自看：预览写明、不能去掉，批准后的任务等你签收', async () => {
    const e = await setup()
    const id = await propose(e, { owner_sign_off: true })
    const page = await e.get(`/ui/suggestions/${id}`)
    expect(page.html).toContain('要你签收（提议里要求你亲自看）')
    expect(page.html).toMatch(/name="sign_off"[^>]*checked=""[^>]*disabled=""/)
    const ok = await e.post(`/ui/suggestions/${id}/approve`, {
      assignee: 'none',
      deliverable: 'general',
      approval: approval(page.html),
    })
    expect(ok.status).toBe(303)
    const task = e.store.getTask(ok.location?.split('/').at(-1) ?? '')
    expect(task?.contract).toMatchObject({ owner_sign_off: true })
  })

  test('没要求的：预览写会自动完成；你勾上重新看再批准，任务等你签收；只勾不重看不建任务', async () => {
    const e = await setup()
    const id = await propose(e, {})
    const first = await e.get(`/ui/suggestions/${id}`)
    expect(visibleText(first.html)).toContain('检查都通过就自动完成，有问题再找你')
    const form = { assignee: 'none', deliverable: 'general', sign_off: 'true' }
    const skipped = await e.post(`/ui/suggestions/${id}/approve`, {
      ...form,
      approval: approval(first.html),
    })
    expect(skipped.status).toBe(409)
    const again = await e.get(
      `/ui/suggestions/${id}?assignee=none&deliverable=general&sign_off=true`,
    )
    expect(again.html).toContain('要你签收（你勾了“我要亲自看”）')
    const ok = await e.post(`/ui/suggestions/${id}/approve`, {
      ...form,
      approval: approval(again.html),
    })
    expect(ok.status).toBe(303)
    expect(e.store.getTask(ok.location?.split('/').at(-1) ?? '')?.contract).toMatchObject({
      owner_sign_off: true,
    })
  })
})

test('日报页：自动完成的逐张列标题和入口，最多 10 条，写明还有几张', async () => {
  const e = await setup()
  const base = await e.reports.today()
  const ids = Array.from({ length: 10 }, (_, i) => `task-${i}`)
  const report: DailyReport = {
    ...base,
    tasks: { ...base.tasks, auto_accepted: { count: 12, tasks: ids } },
  }
  const html = fragment(
    inShell(
      <ReportPage
        model={{
          date: report.date,
          today: false,
          report,
          prev: null,
          next: null,
          latest: null,
          reportTime: '08:30',
          projects: new ProjectNames([]),
          names: new Map(),
          titles: new Map(ids.slice(1).map((id) => [id, `标题 ${id}`])),
          questions: new Map(),
          changes: new Map(),
          pages: new Map(),
          outcomes: new Map(),
        }}
      />,
    ),
  )
  const section = html.slice(html.indexOf('data-report-auto="12"'))
  expect(
    [...section.matchAll(/href="\/ui\/tasks\/([^"]+)"[^>]*>([^<]+)</g)].map((m) => m[2]),
  ).toEqual(['task-0', ...ids.slice(1).map((id) => `标题 ${id}`)])
  expect(section).toContain('还有 2 张没列出')
  // 只写一次：命令行那一行不再出现在网页上。
  expect(html.split('自动完成 12 张')).toHaveLength(2)
})

test('试单：交前交后，网页、命令行和给角色的说明都写交了就自动结束，不要人确认', async () => {
  const e = await setup()
  const started = await e.trials?.start('bot')
  if (!started?.ok) throw new Error('试单没有开始')
  const id = e.store
    .listTasks({ trial: 'only', limit: -1 })
    .find((x) => x.contract.kind === 'delivery' && x.contract.trial?.part === 'main')?.id as string
  const check = async () => {
    const page = visibleText(unescapeHtml((await e.get(`/ui/tasks/${id}`)).html))
    const shown = cliShow((await e.call('GET', `/v1/tasks/${id}`)).body.data)
    for (const t of [page, shown]) {
      expect(t).toContain('交了就自动结束，无需签收')
      expect(signOffWordingProblems(t)).toEqual([])
    }
  }
  await check()
  const c = await e.roleCall(BOT, 'POST', `/v1/tasks/${id}/claim`, {})
  expect(c.body.data.brief.record.signed_by).toBe('交了就自动结束，无需签收')
  expect(signOffWordingProblems(JSON.stringify(c.body.data.brief))).toEqual([])
  const r = await e.roleCall(BOT, 'POST', `/v1/tasks/${id}/report`, {
    claim_id: c.body.data.claim.claim_id,
    status: 'ready',
    summary: '试过了',
    fields: { code: 'x', denied: 'not_found' },
  })
  expect(r.status).toBe(200)
  await check()
})
