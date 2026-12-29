import { afterEach, expect, test } from 'bun:test'
import { skillHeaderOf } from '../../core/test/helpers.ts'
import { PLAYBOOK_SAMPLES, type PlaybookSampleKey } from '../src/ui/playbook-samples.ts'
import { OTHER_WS, WS } from './delivery-fixtures.ts'
import { commitBrain, doc, put } from './kb-diff-fixtures.ts'
import {
  block,
  open,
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
async function setup() {
  const e = await playbookEnv()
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
  expect(missing(form.html)).toContain('reviewer')
  expect(form.html).toContain(`href="/ui/projects/${WS.slice('ws/'.length)}#playbooks"`)

  const early = await send(e, form.html)
  expect(early.status).toBeGreaterThanOrEqual(400)
  expect(early.html).toContain('给导入功能出个方案')
  expect(e.store.listTasks({ limit: -1 })).toHaveLength(0)

  swapPerson(e, '  lead:', '  reviewer:\n    - dd\n  lead:')
  // 岗位变了，照旧页面提交先给他看现在的样子。
  const stale = await send(e, form.html)
  expect(text(stale.html)).toContain('刚才变了')
  expect(missing(stale.html)).toBe('')
  const started = await send(e, stale.html)
  expect(started.location).toMatch(/^\/ui\/runs\//)
  expect((await open(e, started.location as string)).text).toContain('给导入功能出个方案')
})

test('带不进去的几样：写明是哪几样、请去掉，写好的都在，没有开始', async () => {
  const e = await setup()
  setItems(e, STAFFED)
  const form = await open(e, FORM)
  expect(form.text).toContain('都带不进去，填了的请去掉')
  // 每一步本来就只读，这一项收起来。
  expect(form.html).toMatch(new RegExp(`data-chosen-except="playbook:${NAME}"(?![^>]* data-on=)`))
  const before = runs(e)
  const r = await send(e, form.html, { assignee: 'aa', sign_off: 'yes', context: '一份资料' })
  const said = text(r.html)
  for (const part of ['“指给谁”', '“参考资料”', '“我要亲自看”']) expect(said).toContain(part)
  expect(said).not.toContain('角色无效')
  expect(r.html).toContain('一份资料')
  expect([r.status, runs(e)]).toEqual([400, before])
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
