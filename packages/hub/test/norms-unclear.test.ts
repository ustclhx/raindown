import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { stringify } from 'yaml'
import { normHeaderOf, writeKbFile } from '../../core/test/helpers.ts'
import { triageRule } from './automation-fixtures.ts'
import { staleNote } from './brain-pages.ts'
import { chatHub } from './chat-hub-rig.ts'
import { entryInFile } from './entry-file.ts'
import { sayTo } from './hub-browser.ts'
import { commitAll } from './playbook-fixtures.ts'
import { cleanRoots, roleSecret, writePrincipal } from './roles-fixtures.ts'
import { type Json, startWakeHub, type WakeHub, WS } from './wake-hub-fixtures.ts'

/**
 * 规范说不清时怎么开单（add-playbook-pages P6）：本人、角色、批准建议、对话里起任务一律拒绝；数据、定时、审查
 * 三种自动开的照常建，没带上的记进 `norms_broken`。都在真实的中枢上走。
 */

setDefaultTimeout(60_000)
const roots: string[] = []
const stops: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
  cleanRoots(roots)
})

const NORM = 'norms/report-how-verified'
const GOOD = 'norms/also'
const [AA, WATCHER, REVIEWER] = [2, 4, 3]

/** 手改：`over` 为空时是写对的一条。 */
async function norm(home: string, over: Record<string, unknown> = {}, id = NORM) {
  writeKbFile(home, `${id}.md`, normHeaderOf({ title: '结果单写明怎么核对', ...over }), '正文\n')
  await commitAll(home)
}
const BAD = { check: '看情况' }

async function start() {
  const h = await startWakeHub(roots, [
    { id: 'aa', n: AA, can: ['task_create'], workspaces: [WS, 'ws/global'] },
    { id: 'reviewer', n: REVIEWER },
    { id: 'watcher', n: WATCHER, can: ['task_propose'] },
  ])
  stops.push(() => h.stop())
  return h
}
const user = (h: WakeHub, path: string, body: unknown = {}) =>
  h.call('POST', path, h.userToken, body)
const role = (h: WakeHub, n: number, path: string, body: unknown = {}) =>
  h.call('POST', path, roleSecret(n), body)
const mine = (h: WakeHub, over: Record<string, unknown> = {}) =>
  user(h, '/v1/delivery-tasks', { goal: '整理周报', workspace: WS, ...over })
const created = async (h: WakeHub): Promise<Json[]> =>
  (await h.events()).filter((e) => e.type === 'task.created')

/** watcher 的数据、定时规则和 reviewer 的审查规则。 */
function automate(home: string) {
  const dir = join(raindownPaths(home).config, 'sources')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'site.yaml'),
    stringify({ name: 'site', workspace: WS, writers: [], origin: 'internal' }),
  )
  staleNote(home, 'old', WS)
  const owner = (id: string, can: string[], automation: unknown[]) =>
    writePrincipal(home, id, { name: id, kind: 'automated', workspaces: [WS], can, automation })
  owner(
    'watcher',
    ['task_propose'],
    [
      triageRule({ when: { on: 'data', source: 'site' } }),
      {
        id: 'tick',
        when: { on: 'schedule', every_minutes: 60, workspace: WS },
        if: { check: 'knowledge_signals' },
        // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
        then: { open: 'task', goal: '看看今天的情况' },
      },
    ],
  )
  owner(
    'reviewer',
    [],
    [
      {
        id: 'audit',
        when: { on: 'delivered' },
        if: { check: 'deliverable_is', names: ['general'] },
        // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
        then: { open: 'review', goal: '看一下 {task} 交的结果单' },
      },
    ],
  )
}
const threeFails = async (h: WakeHub) => {
  for (let i = 0; i < 3; i++)
    expect((await user(h, '/v1/data/site', { samples: [{ status: 'fail' }] })).status).toBe(200)
}
/** 等到规则开出 `kinds` 里的每一种，按种类给出。 */
async function opened(h: WakeHub, kinds: string[]): Promise<Record<string, Json>> {
  for (let i = 0; i < 1000; i++) {
    const found = Object.fromEntries(
      (await created(h)).flatMap((e) =>
        e.payload.automation ? [[e.payload.automation.open, e]] : [],
      ),
    )
    if (kinds.every((k) => k in found)) return found
    await Bun.sleep(20)
  }
  throw new Error(`没有都开出来：${kinds}`)
}
/** watcher 做完交上去：回执里还在等什么，和任务到了哪一步。 */
async function handIn(h: WakeHub, id: string) {
  const claim = (await role(h, WATCHER, `/v1/tasks/${id}/claim`)).body.data
  const fields = Object.fromEntries(
    claim.brief.deliverable.fields.map((f: Json) => [
      f.name,
      f.type === 'choice'
        ? f.options[0]
        : f.type === 'evidence'
          ? ['path:docs/a.md']
          : '见共享文档第三节',
    ]),
  )
  const sent = await role(h, WATCHER, `/v1/tasks/${id}/report`, {
    claim_id: claim.claim.claim_id,
    status: 'ready',
    summary: '看完了',
    fields,
  })
  if (!sent.body.ok) throw new Error(JSON.stringify(sent.body))
  const shown = await h.call('GET', `/v1/tasks/${id}`, h.userToken)
  return [sent.body.data.submission.waiting, shown.body.data.task.stage]
}
/** 拒绝时说清是哪一条、哪一处，而且没有建。 */
const refusedBy = (r: { status: number; body: Json }) => {
  expect([r.status, r.body.error?.code]).toEqual([409, 'norms_unclear'])
  expect(r.body.error.message).toContain(NORM)
  expect(r.body.error.message).toContain('check 只有三种写法')
}

test('手改写坏了一条：本人、角色、批准建议被拒，建议仍待批；数据、定时、审查照常建，记下是哪一条', async () => {
  const h = await start()
  entryInFile(h.home, WS, 'aa')
  automate(h.home)
  await norm(h.home, {}, GOOD)
  await norm(h.home)
  const before = await mine(h)
  expect(before.body.error).toBeUndefined()
  const task = before.body.data.task.id
  const proposed = await role(h, WATCHER, '/v1/suggestions', {
    workspace: WS,
    kind: 'task',
    task: { goal: '把超时调到 5 秒' },
    why: '最近一周都是超时',
    touches: ['config'],
  })
  const sid = proposed.body.data.suggestion.id as string
  const shown = async () =>
    (await h.call('GET', `/v1/suggestions/${sid}`, h.userToken)).body.data as Json
  const { fingerprint } = (await shown()).candidate

  await norm(h.home, BAD)
  const count = (await created(h)).length
  refusedBy(await mine(h))
  refusedBy(
    await role(h, AA, '/v1/delivery-tasks', {
      goal: '角色建的',
      workspace: WS,
      assignee: 'reviewer',
      idempotency_key: 'k1',
    }),
  )
  refusedBy(
    await user(h, `/v1/suggestions/${sid}/approve`, {
      assignee: 'none',
      readonly: false,
      fingerprint,
    }),
  )
  expect((await shown()).suggestion.state).toBe('pending')
  expect((await created(h)).length).toBe(count)

  await threeFails(h)
  const claim = await role(h, AA, `/v1/tasks/${task}/claim`)
  const sent = await role(h, AA, `/v1/tasks/${task}/report`, {
    claim_id: claim.body.data.claim.claim_id,
    status: 'ready',
    summary: '整理好了',
    fields: { output: '见共享文档第三节' },
  })
  expect(sent.status).toBe(200)
  await h.clock.advance(60_000)
  await h.clock.advance(60 * 60_000)
  const auto = await opened(h, ['triage', 'task', 'review'])
  for (const e of Object.values(auto)) {
    const { state, norms, norms_broken } = e.payload.knowledge
    expect([state, norms.map((n: Json) => n.id)]).toEqual(['ok', [GOOD]])
    expect(norms_broken.map((n: Json) => n.id)).toEqual([NORM])
    expect(norms_broken[0].problem).toContain('check 只有三种写法')
  }
  // 照常做，交齐了等使用者。
  expect(await handIn(h, auto.task?.task_id)).toEqual(['owner', 'waiting-human-review'])
  // 只给本人看：能看到这张任务的角色在合同、历史、事件里都读不到。
  const id = auto.task?.task_id
  const whole = await h.call('GET', `/v1/tasks/${id}`, h.userToken)
  expect(JSON.stringify(whole.body)).toContain(NORM)
  for (const section of ['contract', 'history']) {
    const r = await h.call('GET', `/v1/tasks/${id}?section=${section}`, roleSecret(WATCHER))
    expect([r.status, JSON.stringify(r.body).includes(NORM)]).toEqual([200, false])
  }

  // 改好就能开。
  await norm(h.home)
  expect((await mine(h)).body.ok).toBe(true)
})

test('老规范写着 enforced_by：说明里标“提醒，不拦”，交齐自动完成', async () => {
  const h = await start()
  await norm(h.home, { check: undefined, enforced_by: { checker: 'required_fields' } })
  const task = (await mine(h)).body.data.task.id
  const claim = (await role(h, AA, `/v1/tasks/${task}/claim`)).body.data
  expect(claim.brief.norms.items.map((n: Json) => [n.id, n.check])).toEqual([[NORM, '提醒，不拦']])
  await role(h, AA, `/v1/tasks/${task}/report`, {
    claim_id: claim.claim.claim_id,
    status: 'ready',
    summary: '整理好了',
    fields: { output: '见共享文档第三节' },
  })
  const shown = await h.call('GET', `/v1/tasks/${task}`, h.userToken)
  expect(shown.body.data.task.status).toBe('done')
})

test('坏的是别的项目的、别的活的、还没生效的：照常建成，没有记号；项目也读不出来的算适用', async () => {
  const h = await start()
  for (const over of [
    { workspace: 'ws/other' },
    { deliverables: ['weekly-report'] },
    { effective_on: '2099-01-01' },
  ]) {
    await norm(h.home, { ...BAD, ...over })
    expect((await mine(h)).body.error).toBeUndefined()
    expect((await created(h)).at(-1)?.payload.knowledge.norms_broken).toBeUndefined()
  }
  await norm(h.home, { ...BAD, workspace: 5 })
  refusedBy(await mine(h))
})

test('头部有语法错误：看得出管别的项目的照常建；看不出的都拦，角色收到的不写是哪一条', async () => {
  const h = await start()
  const raw = async (yaml: string) => {
    const { brain } = raindownPaths(h.home)
    mkdirSync(join(brain, 'norms'), { recursive: true })
    writeFileSync(join(brain, `${NORM}.md`), `---\n${yaml}\ncheck: [\n---\n正文\n`)
    await commitAll(h.home)
  }
  const byRole = (key: string) =>
    role(h, AA, '/v1/delivery-tasks', {
      goal: '角色建的',
      workspace: WS,
      assignee: 'reviewer',
      idempotency_key: key,
    })
  entryInFile(h.home, WS, 'aa')
  await raw('workspace: ws/other')
  expect((await mine(h)).body.error).toBeUndefined()
  expect((await byRole('k1')).body.error).toBeUndefined()

  await raw(`workspace: "${WS}`)
  const count = (await created(h)).length
  const own = await mine(h)
  expect([own.status, own.body.error.message.includes(NORM)]).toEqual([409, true])
  const asked = await byRole('k2')
  expect([asked.status, asked.body.error.code]).toEqual([409, 'norms_unclear'])
  expect(JSON.stringify(asked.body)).not.toContain('report-how-verified')
  expect(asked.body.error.details.norms).toEqual([
    { problem: '有一条规范写坏了，看不出它管哪个项目，请使用者检查' },
  ])

  // 看得出就是这个项目的，角色照样知道是哪一条。
  await raw(`workspace: ${WS}`)
  expect((await byRole('k3')).body.error.message).toContain(NORM)
  expect((await created(h)).length).toBe(count)
})

test('由程序核的字段在交付约定里不是必填、合计放不下：本人被拒，写明是哪一条、怎么改', async () => {
  const h = await start()
  const how = { checker: 'required_fields', fields: ['verified_how'] }
  await norm(h.home, { check: how, deliverables: ['general'] })
  const loose = await mine(h)
  expect(loose.body.error.code).toBe('norms_unclear')
  expect(loose.body.error.message).toContain(`${NORM}：它由程序核 verified_how`)
  await norm(h.home, { check: { ...how, fields: ['output'] }, deliverables: ['general'] })
  expect((await mine(h)).body.ok).toBe(true)
  for (const id of ['norms/a', 'norms/b', 'norms/c'])
    writeKbFile(h.home, `${id}.md`, normHeaderOf(), `${'长'.repeat(480)}\n`)
  await commitAll(h.home)
  const full = await mine(h)
  expect(full.body.error.code).toBe('norms_unclear')
  expect(full.body.error.message).toContain('放不下')
})

test('知识库读不到：本人得到可重试的错误、没建；数据规则照常开，写着读不到', async () => {
  const h = await start()
  automate(h.home)
  await norm(h.home)
  const git = join(raindownPaths(h.home).brain, '.git')
  renameSync(git, `${git}-away`)
  try {
    const r = await mine(h)
    expect([r.status, r.body.error.code]).toEqual([503, 'hub_busy'])
    expect(r.body.error.message).toContain('读不到知识库')
    expect(await created(h)).toEqual([])
    await threeFails(h)
    const { triage } = await opened(h, ['triage'])
    expect(triage?.payload.knowledge.state).toBe('unavailable')
    expect(await handIn(h, triage?.task_id)).toEqual(['owner', 'waiting-human-review'])
  } finally {
    renameSync(`${git}-away`, git)
  }
  expect((await mine(h)).body.ok).toBe(true)
})

test('对话里起任务：bot 自己起、使用者转成任务都被拒，写明是哪一条；改好以后同一轮起得成', async () => {
  const c = await chatHub(roots)
  stops.push(() => c.stop())
  await norm(c.h.home, BAD)
  const chat = await sayTo(c.web, { workspace: WS, to: 'aa', text: '整理周报' })
  const page = `/ui/chats/${chat}/task`
  const { html } = await c.web.get(`/ui/chats/${chat}`)
  const seen = /name="_?seen" value="(\d+)"/.exec(html)?.[1]
  await c.web.get(`${page}?seen=${seen}&n=1`)
  const turned = await c.web.post(page, { _msgs: '1', _to: 'aa' })
  expect(turned.status).not.toBe(303)
  expect(turned.html).toContain(`href="/ui/knowledge/entry/${NORM}"`)
  const pack = await c.next('aa')
  refusedBy(await c.report('aa', pack, { status: 'start', summary: '整理周报' }))
  expect(await c.created()).toEqual([])
  await norm(c.h.home)
  c.ok(await c.report('aa', pack, { status: 'start', summary: '整理周报' }))
  expect((await c.created()).length).toBe(1)
})
