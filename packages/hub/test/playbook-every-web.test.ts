import { afterEach, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { knowledgeSnapshots, raindownPaths } from '@raindown/core'
import { skillHeaderOf } from '../../core/test/helpers.ts'
import { createFlowSchedule, type FlowSchedule } from '../src/flows/schedule.ts'
import { createInboxReactor } from '../src/inbox/reactor.ts'
import { createScheduler } from '../src/scheduler/index.ts'
import { PLAYBOOK_SAMPLES } from '../src/ui/playbook-samples.ts'
import { WS } from './delivery-fixtures.ts'
import { local, savePageAt } from './flow-schedule-fixtures.ts'
import { doc } from './kb-diff-fixtures.ts'
import { commitAll } from './playbook-fixtures.ts'
import { lateFlows } from './playbook-pages.ts'
import { block, open, playbookEnv, setItems } from './playbook-web-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'
import { formFields } from './ui-fixtures.ts'

/** 项目页写的自己开始，接真的调度、工作流和收件箱（add-playbook-flows 5.6）。 */

const PROJECT = `/ui/projects/${WS.slice('ws/'.length)}`
const PAGE = 'daily-check'
const EDIT = `/ui/knowledge/entry/skills/${PAGE}/edit`
const closing: (() => unknown)[] = []
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close()
})

/** 每天 09:00 的一页，12 月 20 日 08:00 打开（`on` 为假时还关着）；中枢那时在运行。 */
async function setup(on = true) {
  const clock = new FakeClock(local('2026-12-20T08:00'))
  const late = lateFlows()
  let schedule: FlowSchedule | undefined
  const e = await playbookEnv(
    (ws, page) => schedule?.everyState(ws, page) ?? null,
    {},
    {
      late,
      now: clock.now,
      sync: async () => schedule?.sync(),
    },
  )
  const { name, description, body } = PLAYBOOK_SAMPLES.daily
  const text = doc(skillHeaderOf(name, { description }), body)
  await savePageAt(e.home, name, text, local('2026-12-20T07:00'))
  setItems(e, {
    posts: { checker: ['aa'] },
    ...(on
      ? { playbooks: { [PAGE]: { auto: new Date(local('2026-12-20T07:30')).toISOString() } } }
      : {}),
  })
  const reactor = createInboxReactor({ ledger: e.store, flows: late.runtime() })
  reactor.start()
  async function boot() {
    const scheduler = createScheduler({ ledger: e.store, clock, logger: { warn: () => {} } })
    schedule = createFlowSchedule({
      ...{ ledger: e.store, runtime: late.runtime(), scheduler, home: e.home, now: clock.now },
      knowledge: knowledgeSnapshots(raindownPaths(e.home).brain),
      startedAt: clock.now(),
    })
    await schedule.sync()
    await reactor.idle()
    const mine = schedule
    return async () => {
      scheduler.stop()
      await mine.stop()
    }
  }
  let halt = await boot()
  closing.push(
    () => e.cleanup(),
    () => reactor.stop(),
    () => halt(),
  )
  return {
    e,
    clock,
    /** 停到这一刻再启动。 */
    async down(until: string) {
      await halt()
      clock.time = local(until)
      halt = await boot()
    },
    row: async () => {
      const { html } = await open(e, PROJECT)
      const at = html.indexOf(`data-playbook="${PAGE}"`)
      return {
        html: html.slice(at, html.indexOf('</li>', at)),
        said: block(html, `data-playbook="${PAGE}"`, '</li>').replace(/\s+/g, ' '),
      }
    },
  }
}

test('没开成：写原因，链到那条提醒，提醒的按钮回到这一页；收起以后不留打不开的链接', async () => {
  const h = await setup()
  await h.down('2026-12-20T10:00')
  const { html, said } = await h.row()
  for (const part of ['上次没开成', '那时 Raindown 没在运行', '下次 2026-12-21 09:00'])
    expect(said).toContain(part)
  const id = /href="\/ui\/inbox#item-([^"]+)"/.exec(html)?.[1] as string
  const inbox = (await open(h.e, '/ui/inbox')).html
  const item = inbox.slice(inbox.indexOf(`id="item-${id}"`))
  expect(item).toContain(`href="${PROJECT}#playbook-${PAGE}"`)
  expect(block(inbox, `id="item-${id}"`, '</article>')).not.toContain('/ui/projects/')

  await h.e.post(`/ui/items/${id}/act`, { action: 'dismiss' })
  const after = await h.row()
  expect(after.said).toContain('那时 Raindown 没在运行')
  expect(after.html).not.toContain('/ui/inbox')
})

test('到点开始了：链到那次运行，不写成没开成', async () => {
  const h = await setup()
  await h.clock.advance(61 * 60_000)
  const started = () => h.e.store.flowRuns({ limit: 10 })[0]
  // 开始要读知识库，和假时钟不同步。
  for (const until = Date.now() + 4000; !started() && Date.now() < until; ) await Bun.sleep(5)
  const run = started()
  const { html, said } = await h.row()
  expect(html).toContain(`href="/ui/runs/${run?.run_id}"`)
  expect(said).not.toContain('没开成')
  expect(said).not.toContain('无法确认')
})

test('过了点还没有记录：写无法确认，不用正常的样子', async () => {
  const h = await setup()
  h.clock.time = local('2026-12-20T10:00')
  const { html, said } = await h.row()
  expect(said).toContain('上次 2026-12-20 09:00 开没开，现在无法确认')
  expect(html).toContain('data-status="unconfirmed"')
  expect(said).not.toContain('符合预期')
})

test('网页上打开，存完看到的就有下次', async () => {
  const h = await setup(false)
  const first = (await open(h.e, PROJECT)).html
  const at = first.indexOf(`data-switch="${PAGE}/auto/on"`)
  const form = first.slice(at, first.indexOf('</form>', at))
  const r = await h.e.post(`${PROJECT}/playbooks/switch`, formFields(form), { handmade: true })
  expect(r.status).toBe(303)
  expect((await h.row()).said).toContain('下次 2026-12-20 09:00')
})

test('网页上改了几点，存完看到的就是新的下次', async () => {
  const h = await setup()
  const { body, ...fields } = formFields((await open(h.e, EDIT)).html)
  const later = { ...fields, body: String(body).replace('daily_at: 09:00', 'daily_at: 11:15') }
  const seen = await h.e.post(EDIT, later)
  expect((await h.e.post(EDIT, formFields(seen.html))).status).toBe(303)
  expect((await h.row()).said).toContain('下次 2026-12-20 11:15')
})

test('那一页在文件夹里改坏了：写没登记上和原因', async () => {
  const h = await setup()
  const { name, description, body } = PLAYBOOK_SAMPLES.daily
  const bad = body.replace('every:', 'evry: 1\nevery:')
  const text = doc(skillHeaderOf(name, { description }), bad)
  await savePageAt(h.e.home, name, text, local('2026-12-20T08:05'))
  await h.down('2026-12-20T08:10')
  const { html, said } = await h.row()
  expect(said).toContain('没登记上，不会自己开始')
  expect(html).toContain(`data-switch="${PAGE}/auto/off"`)
})

const STRAYS: [string, string | null, string, boolean][] = [
  ['整页读不出来', '只剩一句话\n', '这一页写坏了，点进去看哪里要改', true],
  ['删掉了', null, '知识库里没有这一页了', false],
  [
    '不再是做法',
    doc(skillHeaderOf(PAGE, { description: '每日检查' }), '看一眼。\n'),
    '这一页里没有写要交什么，点进去补上',
    true,
  ],
]
for (const [how, text, why, link] of STRAYS)
  test(`开着的一页${how}：还列着，写没登记上、为什么、去哪修，能关掉`, async () => {
    const h = await setup()
    if (text === null) {
      rmSync(join(raindownPaths(h.e.home).brain, 'skills', PAGE), { recursive: true })
      await commitAll(h.e.home)
    } else await savePageAt(h.e.home, PAGE, text, local('2026-12-20T08:05'))
    await h.down('2026-12-20T08:10')
    const { html } = await open(h.e, PROJECT)
    const at = html.indexOf(`data-stray="${PAGE}"`)
    const row = html.slice(at, html.indexOf('</li>', at))
    expect(block(html, `data-stray="${PAGE}"`, '</li>')).toContain(`没登记上，不会自己开始：${why}`)
    expect(row.includes(`href="/ui/knowledge/entry/skills/${PAGE}"`)).toBe(link)
    if (link)
      await h.e.get(`/ui/knowledge/entry/skills/${PAGE}`).then((r) => expect(r.status).toBe(200))
    const off = formFields(row.slice(row.indexOf('<form'), row.indexOf('</form>')))
    const r = await h.e.post(`${PROJECT}/playbooks/switch`, off, { handmade: true })
    expect(r.status).toBe(303)
    expect((await open(h.e, PROJECT)).html).not.toContain(PAGE)
  })
