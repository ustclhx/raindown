import { afterEach, expect, test } from 'bun:test'
import { skillHeaderOf } from '../../core/test/helpers.ts'
import { PLAYBOOK_SAMPLES, type PlaybookSampleKey } from '../src/ui/playbook-samples.ts'
import { OTHER_WS, WS } from './delivery-fixtures.ts'
import { commitBrain, doc, put } from './kb-diff-fixtures.ts'
import {
  block,
  open,
  PEOPLE,
  playbookEnv,
  STAFFED,
  setItems,
  swapPerson,
  text,
} from './playbook-web-fixtures.ts'
import { formFields, type UiEnv } from './ui-fixtures.ts'

/** 新建任务页选一页会开成运行的做法（add-playbook-flows 5.4）。 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
const NAME = PLAYBOOK_SAMPLES.several.name
const FORM = `/ui/tasks/new?workspace=${encodeURIComponent(WS)}&playbook=${NAME}`
const write = async (
  e: UiEnv,
  key: PlaybookSampleKey,
  change: (body: string) => string = (b) => b,
  name = PLAYBOOK_SAMPLES[key].name,
) => {
  const { description, body } = PLAYBOOK_SAMPLES[key]
  put(e.e, `skills/${name}/SKILL.md`, doc(skillHeaderOf(name, { description }), change(body)))
  await commitBrain(e.e)
}
async function setup(people: object = {}) {
  const e = await playbookEnv(undefined, people)
  envs.push(e)
  await write(e, 'several')
  return e
}
const missing = (html: string) => block(html, `data-run-missing="${WS}"`, '</div>')
const send = (e: UiEnv, html: string, more: Record<string, string> = {}) =>
  e.post(
    '/ui/tasks',
    { ...formFields(html), goal: '给导入功能出个方案', deliverable: `playbook:${NAME}`, ...more },
    { handmade: true },
  )
const runs = (e: UiEnv) => e.eventCount()
/** 这一项此刻显示着没有：包着它的几层里有一层收着就不算。 */
function shownFor(html: string, name: string): boolean {
  const at = html.search(new RegExp(`name="${name}"|data-field="${name}"`))
  if (at < 0) return false
  const open: boolean[] = []
  for (const [tag, close] of html.slice(0, at).matchAll(/<(\/?)div\b[^>]*>/g))
    if (close) open.pop()
    else open.push(tag.includes('data-chosen') && !/ data-on[=\s>]/.test(tag))
  return !open.includes(true)
}

test('三步的做法：写明各由谁做、哪个岗位还缺人、去哪填；填好再提交，开出一次运行', async () => {
  const e = await setup()
  setItems(e, { posts: { writer: ['aa', 'bb'], lead: ['cc'] } })
  const form = await open(e, FORM)
  expect(form.html).toMatch(new RegExp(`<option value="playbook:${NAME}"[^>]* selected=""`))
  const note = block(form.html, `data-run-note="${NAME}"`, '</ol>')
  expect(note).toContain('一共 3 步、4 份活')
  for (const who of ['writer 岗位的 2 个 bot 各做一份', 'lead 岗位', 'reviewer 岗位'])
    expect(note).toContain(who)
  expect(form.text).toContain('writer 岗位是 写手aa、写手bb')
  expect(missing(form.html).match(/reviewer 岗位还没有人/g)).toHaveLength(1)
  expect(form.html).toContain(`href="/ui/projects/${WS.slice('ws/'.length)}#post-reviewer"`)

  const early = await send(e, form.html)
  expect(early.status).toBeGreaterThanOrEqual(400)
  expect(early.html).toContain('给导入功能出个方案')
  expect(e.store.listTasks({ limit: -1 })).toHaveLength(0)

  swapPerson(e, '  lead:', '  reviewer:\n    - dd\n  lead:')
  // 岗位变了，照旧页面提交先给他看现在的样子。
  const stale = await send(e, form.html)
  expect(stale.status).toBe(409)
  expect(missing(stale.html)).toBe('')
  const started = await send(e, stale.html)
  expect(started.location).toMatch(/^\/ui\/runs\//)
  expect((await open(e, started.location as string)).text).toContain('给导入功能出个方案')
})

test('带不进去的几样：写明是哪几样、请去掉，写好的都在，没有开始', async () => {
  const e = await setup()
  setItems(e, STAFFED)
  const form = await open(e, FORM)
  expect(form.text).not.toContain('带不进去')
  // 用不上的几项都收着。
  for (const name of ['assignee', 'sign_off', 'skills', 'context', 'parent'])
    expect(shownFor(form.html, name)).toBe(false)
  const before = runs(e)
  const r = await send(e, form.html, { assignee: 'aa', sign_off: 'yes', context: '一份资料' })
  const said = text(r.html)
  for (const part of ['“指给谁”', '“参考资料”', '“我要亲自看”']) expect(said).toContain(part)
  expect(said).not.toContain('角色无效')
  expect(r.html).toContain('一份资料')
  expect([r.status, runs(e)]).toEqual([400, before])
  // 填过的才显示，旁边写明带不了；没填的照旧收着。
  for (const name of ['assignee', 'sign_off', 'context']) expect(shownFor(r.html, name)).toBe(true)
  for (const name of ['skills', 'parent']) expect(shownFor(r.html, name)).toBe(false)
  expect(said).toContain('选的这页做法带不了这一项，请去掉')
})

test('表单只带选着的那一个组合；换了项目先给他看那个项目由谁做，写好的留着，再点才开始', async () => {
  const e = await setup(PEOPLE([WS, OTHER_WS, 'ws/global']))
  setItems(e, STAFFED)
  setItems(e, { posts: { writer: ['cc', 'dd'], lead: ['aa'], reviewer: ['bb'] } }, OTHER_WS)
  const form = await open(e, FORM)
  expect(form.html.match(/name="_seen"/g)).toHaveLength(1)
  expect(formFields(form.html)._seen).toStartWith(`${WS} ${NAME} `)
  const before = runs(e)
  const other = await send(e, form.html, { workspace: OTHER_WS })
  expect([other.status, runs(e)]).toEqual([409, before])
  expect(text(other.html)).toContain('还没有开始')
  expect(other.html).toContain('给导入功能出个方案')
  expect(text(other.html)).toContain('writer 岗位是 写手cc、写手dd')
  expect((await send(e, other.html, { workspace: OTHER_WS })).location).toMatch(/^\/ui\/runs\//)
})

test('没带看过的版本：不开始，连点也一样', async () => {
  const e = await setup()
  setItems(e, STAFFED)
  const form = await open(e, FORM)
  const before = runs(e)
  for (const _seen of ['', `${WS} other-page x`, 'x']) {
    const r = await send(e, form.html, { _seen })
    expect([r.status, runs(e)]).toEqual([409, before])
  }
})

test('页面和提交之间改成了几步的：建任务的那一刻也不悄悄开', async () => {
  const e = await setup()
  setItems(e, STAFFED)
  await write(e, 'one', undefined, NAME)
  const args = { workspace: WS, goal: '出个方案', playbook: NAME }
  const user = { caller: { kind: 'user' as const }, only_task: true }
  await write(e, 'several')
  const before = runs(e)
  const r = await e.e.delivery.createTask(args as never, user as never)
  expect(r.ok ? null : r.error.code).toBe('flow_changed')
  expect(runs(e)).toBe(before)
})

test('打开页面时是一张普通任务，提交前改成了几步的：不悄悄开运行，先给他看', async () => {
  const e = await setup()
  setItems(e, STAFFED)
  await write(e, 'one', undefined, NAME)
  const form = await open(e, FORM)
  expect(form.html).not.toContain('data-run-note')
  await write(e, 'several')
  const before = runs(e)
  const r = await send(e, form.html)
  expect([r.status, runs(e)]).toEqual([409, before])
  expect(r.html).toContain(`data-run-note="${NAME}"`)
  expect((await send(e, r.html)).location).toMatch(/^\/ui\/runs\//)
})

test('这个项目用不了这一页：不建，选项回到没选', async () => {
  const e = await setup()
  setItems(e, STAFFED)
  put(
    e.e,
    `skills/${NAME}/SKILL.md`,
    doc(
      skillHeaderOf(NAME, { description: '出方案', metadata: { workspace: WS } }),
      PLAYBOOK_SAMPLES.several.body,
    ),
  )
  await commitBrain(e.e)
  const form = await open(e, FORM)
  const before = runs(e)
  const r = await send(e, form.html, { workspace: OTHER_WS })
  expect([r.status, runs(e)]).toEqual([400, before])
  expect(r.html).toContain('data-unavailable="deliverable"')
})

test('同一张表单再交：原样的回到那次运行；改了目标的不开，给出上次那次，再点一次才另开', async () => {
  const e = await setup()
  setItems(e, STAFFED)
  const { html } = await open(e, FORM)
  const first = await send(e, html)
  expect((await send(e, html)).location).toBe(first.location as string)
  const changed = await send(e, html, { goal: '换一件事' })
  expect(changed.status).toBe(409)
  expect(changed.html).toContain(`href="${first.location}"`)
  expect(text(changed.html)).toContain('改过的没有开始')
  expect(text(changed.html)).not.toContain('换一个号')
  expect(changed.html).toContain('换一件事')
  const again = await send(e, changed.html, { goal: '换一件事' })
  expect(again.location).toMatch(/^\/ui\/runs\//)
  expect(again.location).not.toBe(first.location as string)
})
