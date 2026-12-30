import { afterEach, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readWorkspaceItemsSync } from '@raindown/core'
import { skillHeaderOf } from '../../core/test/helpers.ts'
import type { EveryState } from '../src/flows/schedule.ts'
import { PLAYBOOK_SAMPLES, type PlaybookSampleKey } from '../src/ui/playbook-samples.ts'
import { WS } from './delivery-fixtures.ts'
import { entryInFile } from './entry-file.ts'
import { commitBrain, doc, put } from './kb-diff-fixtures.ts'
import { lateFlows, oldRule, TEAM_ROLES } from './playbook-pages.ts'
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

/** 项目页的“做法”一节：看能不能开始，填岗位，打开关掉（add-playbook-flows 5.4）。 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
const PROJECT = `/ui/projects/${WS.slice('ws/'.length)}`
async function setup(keys: PlaybookSampleKey[], state: () => EveryState | null = () => null) {
  const e = await playbookEnv(state)
  envs.push(e)
  for (const key of keys) {
    const { name, description, body } = PLAYBOOK_SAMPLES[key]
    put(e.e, `skills/${name}/SKILL.md`, doc(skillHeaderOf(name, { description }), body))
  }
  if (keys.length > 0) await commitBrain(e.e)
  return e
}
const file = (e: UiEnv) =>
  readFileSync(join(e.home, 'config', 'workspaces', `${WS.slice('ws/'.length)}.yaml`), 'utf8')
const versionIn = (html: string) => /name="version" value="([^"]*)"/.exec(html)?.[1] as string
const row = (html: string, page: string) => block(html, `data-playbook="${page}"`, '</li>')
/** 岗位那张表单上现在填着的。 */
const postsIn = (html: string) => {
  const at = html.indexOf('data-keep="posts"')
  return formFields(html.slice(at, html.indexOf('</form>', at)))
}
/** 在这一页的岗位表单里把几个岗位改成这几个人，点保存。 */
const post = (e: UiEnv, html: string, change: Record<string, string[]>) => {
  const fields = postsIn(html)
  for (const [name, who] of Object.entries(change))
    for (let i = 1; i <= 8; i++) {
      const field = `who.${name}.${i}`
      if (field in fields || who[i - 1]) fields[field] = who[i - 1] ?? ''
    }
  return e.post(`${PROJECT}/playbooks/post`, fields, { handmade: true })
}
const postsOf = (e: UiEnv) => readWorkspaceItemsSync(e.home, WS)?.posts
/** 照这一页上写的去点；页面上没有按钮的、旧页面留下的也交得过来。 */
const flip = (e: UiEnv, html: string, what: string, to: string, page = 'daily-check') => {
  const forms = html.slice(html.indexOf(`data-switch="${page}/`))
  const plan = /name="plan" value="([^"]*)"/.exec(forms)?.[1] ?? ''
  return e.post(
    `${PROJECT}/playbooks/switch`,
    { version: versionIn(html), page, what, to, plan },
    { handmade: true },
  )
}
/** 这一页在知识库里换成别的内容；不给就删掉。 */
async function rewrite(e: UiEnv, key: PlaybookSampleKey, body: string | null) {
  const { name, description } = PLAYBOOK_SAMPLES[key]
  const path = `skills/${name}/SKILL.md`
  if (body === null) rmSync(join(e.home, 'brain', path))
  else put(e.e, path, doc(skillHeaderOf(name, { description }), body))
  await commitBrain(e.e)
}
/** 这个项目设了总入口。 */
const withEntry = (e: UiEnv) => entryInFile(e.home, WS, 'aa')

test('一页也没有：一句做什么用的，和从样例新建', async () => {
  const e = await setup([])
  const shown = await open(e, PROJECT)
  const own = block(shown.html, 'data-section="playbooks"')
  expect(own).toContain('把一件常做的事写成一页，几个 bot 照着做。')
  expect(own).toContain('从样例新建')
  expect(shown.html).not.toContain('data-section="posts"')
})

test('没开成：写在那一页旁边，有缺哪个岗位、去哪填，不放按不动的按钮，没有写正常', async () => {
  const e = await setup(['daily'], () => ({
    next: '2026-12-31T09:00:00+08:00',
    unregistered: null,
    last: {
      planned: '2026-12-30T09:00:00+08:00',
      state: 'missed',
      why: '岗位 checker 还没有人',
      id: 'miss-1',
    },
  }))
  setItems(e, { playbooks: { 'daily-check': { auto: '2099-01-01T00:00:00+08:00' } } })
  const shown = await open(e, PROJECT)
  const own = row(shown.html, 'daily-check')
  for (const said of ['上次没开成', '还不能开始', '岗位 checker 还没有人', '去填', '下次'])
    expect(own).toContain(said)
  for (const no of ['正常', '能看', '现在开一次', '总入口']) expect(own).not.toContain(no)
  expect(shown.html).toContain('href="#post-checker"')
  expect(shown.html).toContain('id="post-checker"')
  // 从缺人的链接跳过来，表单已经展开。
  const form = shown.html.slice(shown.html.indexOf('id="post-checker"'))
  expect(form.slice(0, form.indexOf('</li>'))).toMatch(/<details[^>]* open/)
})

test('没登记上、无法确认：各写各的，不说成没开成', async () => {
  let state: EveryState = { next: null, unregistered: '系统时区读不到', last: null }
  const e = await setup(['daily'], () => state)
  setItems(e, {
    posts: { checker: ['aa'] },
    playbooks: { 'daily-check': { auto: '2099-01-01T00:00:00+08:00' } },
  })
  const off = row((await open(e, PROJECT)).html, 'daily-check')
  expect(off).toContain('没登记上，不会自己开始：系统时区读不到')
  expect(off).not.toContain('· 会自己开始')
  state = {
    next: null,
    unregistered: null,
    last: { planned: '2026-12-30T09:00:00+08:00', state: 'unknown' },
  }
  const own = row((await open(e, PROJECT)).html, 'daily-check')
  expect(own).toContain('无法确认')
  expect(own).not.toContain('没开成')
})

test('填岗位：旧页面上保存不写，给出最新的，写好的留着；照新的再存一次，注释和别的都没动', async () => {
  const e = await setup(['several'])
  setItems(e, STAFFED)
  appendFileSync(
    join(e.home, 'config', 'workspaces', `${WS.slice('ws/'.length)}.yaml`),
    '# 复核的人每月换\n',
  )
  const first = await open(e, PROJECT)
  swapPerson(e, 'dd', 'cc')
  const before = file(e)
  const refused = await post(e, first.html, { writer: ['bb', 'dd'] })
  expect(refused.status).toBe(409)
  expect(file(e)).toBe(before)
  expect(postsIn(refused.html)).toMatchObject({ 'who.writer.1': 'bb', 'who.writer.2': 'dd' })
  // 别的岗位给的是最新的。
  expect(block(refused.html, 'data-post="reviewer"', '</li>')).toContain('写手cc')

  const saved = await post(e, refused.html, {})
  expect(saved.status).toBe(303)
  expect((await open(e, saved.location as string)).text).toContain('岗位已保存')
  expect(file(e)).toContain('# 复核的人每月换')
  expect(block((await open(e, PROJECT)).html, 'data-post="writer"', '</li>')).toContain(
    '写手bb、写手dd',
  )
})

test('选了两次、选了进不来的、中间空着、不存在的岗位：都不写，写明为什么', async () => {
  const e = await setup(['several'])
  setItems(e, STAFFED)
  const before = file(e)
  const { html } = await open(e, PROJECT)
  for (const [name, who, said] of [
    ['writer', ['aa', 'aa'], '同一个 bot 选了两次'],
    ['writer', ['aa', 'nobody'], '进不了这个项目'],
    ['writer', ['', 'aa'], '第 1 个还空着'],
    ['ghost', ['aa'], 'ghost 岗位已经没有做法用到了'],
  ] as const) {
    const r = await post(e, html, { [name]: [...who] })
    expect(r.status).toBe(400)
    expect(text(r.html)).toContain(said)
  }
  expect(file(e)).toBe(before)
})

test('打开自己开始：先写明什么时候；没配齐打不开；开了能关，关完整项去掉', async () => {
  const e = await setup(['daily'])
  const empty = await open(e, PROJECT)
  expect(empty.html).not.toContain('data-switch="daily-check/auto/on"')
  expect((await flip(e, empty.html, 'auto', 'on')).status).toBe(409)
  expect(file(e)).not.toContain('playbooks')

  setItems(e, { posts: { checker: ['aa'] } })
  const ready = await open(e, PROJECT)
  expect(row(ready.html, 'daily-check')).toContain('打开后每天 09:00 自己开始。')
  const on = await flip(e, ready.html, 'auto', 'on')
  expect([on.status, on.location]).toEqual([303, `${PROJECT}#playbook-daily-check`])
  const opened = await open(e, PROJECT)
  expect(opened.html).toContain('data-switch="daily-check/auto/off"')
  const stale = await flip(e, ready.html, 'auto', 'on')
  expect(stale.status).toBe(409)
  expect(text(stale.html)).toContain('项目设置刚才变了，这次没有生效')

  expect((await flip(e, opened.html, 'auto', 'off')).status).toBe(303)
  expect(file(e)).not.toContain('daily-check')
})

test('看过以后这一页改了、删了又重建：不打开，给出现在的，再点一次才开', async () => {
  const e = await setup(['daily'])
  setItems(e, { posts: { checker: ['aa'] } })
  const { body } = PLAYBOOK_SAMPLES.daily
  const refused = async (html: string) => {
    const before = file(e)
    const r = await flip(e, html, 'auto', 'on')
    expect([r.status, file(e)]).toEqual([409, before])
    expect(text(r.html)).toContain('这一页做法刚才变了，这次没有打开')
    return r.html
  }
  const first = await open(e, PROJECT)
  await rewrite(e, 'daily', body.replace('daily_at: 09:00', 'daily_at: 07:30'))
  const changed = await refused(first.html)
  expect(row(changed, 'daily-check')).toContain('打开后每天 07:30 自己开始。')
  // 内容一字不差地重建，也不是他看到的那一页了。
  await rewrite(e, 'daily', null)
  // 提交时间只到秒，隔开一秒才是两次创建；同一秒里删了又重建，人做不出来，不处理。
  await Bun.sleep(1100)
  await rewrite(e, 'daily', body.replace('daily_at: 09:00', 'daily_at: 07:30'))
  const again = await refused(changed)
  expect((await flip(e, again, 'auto', 'on')).status).toBe(303)
})

test('单步页写了由谁做却没人：不能让总入口用，本人照旧能新建任务；没设总入口的不提总入口', async () => {
  const e = await setup([])
  await rewrite(e, 'one', PLAYBOOK_SAMPLES.one.body.replace('gives:', 'post: clerk\ngives:'))
  const { name } = PLAYBOOK_SAMPLES.one
  expect(row((await open(e, PROJECT)).html, name)).not.toContain('总入口')
  withEntry(e)
  const shown = await open(e, PROJECT)
  expect(row(shown.html, name)).toContain('clerk 岗位还没有人')
  expect(row(shown.html, name)).toContain('按这页新建任务')
  expect(shown.html).not.toContain(`data-switch="${name}/entry/on"`)
  const plan = /name="plan" value="([^"]*)"/
  expect(plan.test(shown.html)).toBe(false)
  expect((await flip(e, shown.html, 'entry', 'on', name)).status).toBe(409)
  expect(file(e)).not.toContain(name)

  const filled = await post(e, shown.html, { clerk: ['aa'] })
  expect(filled.status).toBe(303)
  const on = await flip(e, (await open(e, PROJECT)).html, 'entry', 'on', name)
  expect(on.status).toBe(303)
  expect(row((await open(e, PROJECT)).html, name)).toContain('总入口能用')
})

test('一次保存改过的几个岗位：清空的也写进去，没改的不动，因此能开始的给出链接', async () => {
  const e = await setup(['daily', 'several'])
  setItems(e, { posts: { writer: ['aa', 'bb'], reviewer: ['dd'] } })
  const first = await open(e, PROJECT)
  const saved = await post(e, first.html, { checker: ['aa'], reviewer: [] })
  expect(saved.status).toBe(303)
  expect(postsOf(e)).toEqual({ writer: ['aa', 'bb'], checker: ['aa'] })
  const next = await open(e, saved.location as string)
  expect(next.text).toContain('岗位已保存')
  expect(next.html).toContain('href="#playbook-daily-check"')
  expect(next.html).not.toContain(`href="#playbook-${PLAYBOOK_SAMPLES.several.name}"`)
})

test('有一个岗位不合格：都不写，那一个写明为什么，别的改动和清空的都留着', async () => {
  const e = await setup(['several'])
  setItems(e, STAFFED)
  const before = file(e)
  const first = await open(e, PROJECT)
  const r = await post(e, first.html, { writer: ['bb', 'bb'], lead: ['aa'], reviewer: [] })
  expect([r.status, file(e)]).toEqual([400, before])
  expect(block(r.html, 'data-unsaved')).toContain('这次都没有保存')
  expect(block(r.html, 'data-post="writer"', '</li>')).toContain('同一个 bot 选了两次')
  expect(postsIn(r.html)).toMatchObject({
    ...{ 'who.writer.1': 'bb', 'who.writer.2': 'bb', 'who.lead.1': 'aa', 'who.reviewer.1': '' },
  })
  expect((await post(e, r.html, { writer: ['bb', 'aa'] })).status).toBe(303)
  expect(postsOf(e)).toEqual({ writer: ['bb', 'aa'], lead: ['aa'] })
})

test('有人进不了这个项目了：没动它的照样能存别的岗位', async () => {
  const e = await setup(['several'])
  setItems(e, { posts: { writer: ['aa', 'gone'], lead: ['cc'] } })
  const first = await open(e, PROJECT)
  expect(first.text).toContain('gone 进不了这个项目了，请换一个')
  expect((await post(e, first.html, { reviewer: ['dd'] })).status).toBe(303)
  expect(postsOf(e)).toEqual({ writer: ['aa', 'gone'], lead: ['cc'], reviewer: ['dd'] })
})

test('点开关时岗位改了没保存：选的和清空的都留着', async () => {
  const e = await setup(['daily', 'several'])
  setItems(e, { posts: { checker: ['aa'], reviewer: ['dd'] } })
  const first = await open(e, PROJECT)
  const fields = { ...postsIn(first.html), 'who.reviewer.1': '', 'who.lead.1': 'cc' }
  const { version: _, ...picked } = fields as Record<string, string>
  const at = first.html.indexOf('data-switch="daily-check/auto/on"')
  const on = formFields(first.html.slice(at, first.html.indexOf('</form>', at)))
  const r = await e.post(
    `${PROJECT}/playbooks/switch`,
    { ...on, _drafts: JSON.stringify([{ form: 'posts', fields: picked }]) },
    { handmade: true },
  )
  expect(r.status).toBe(200)
  expect(postsIn(r.html)).toMatchObject({
    ...{ 'who.reviewer.1': '', 'who.lead.1': 'cc', 'who.checker.1': 'aa' },
  })
  expect((await post(e, r.html, {})).status).toBe(303)
  expect(postsOf(e)).toEqual({ checker: ['aa'], lead: ['cc'] })
})

test('别的做法后来开了很多次：这一页的上次还在', async () => {
  const late = lateFlows()
  const e = await playbookEnv(() => null, {}, { late })
  envs.push(e)
  for (const name of ['daily-check', 'other-check']) {
    const { description, body } = PLAYBOOK_SAMPLES.daily
    put(e.e, `skills/${name}/SKILL.md`, doc(skillHeaderOf(name, { description }), body))
  }
  await commitBrain(e.e)
  setItems(e, { posts: { checker: ['aa'] } })
  const { service } = late.runtime()
  const runOnce = async (page: string, n: number) => {
    const by = { kind: 'user' } as const
    const r = await service.startRun({ workspace: WS, page, by, ask: '看一遍', key: `k${n}` })
    if (!r.ok) throw new Error(r.error.message)
    const run = service.run(r.data.run_id)
    if (!run.ok) throw new Error(run.error.message)
    await service.decide(r.data.run_id, { op: 'stop' }, run.data.seq)
    return r.data.run_id
  }
  const old = await runOnce('daily-check', 0)
  for (let n = 1; n <= 51; n++) await runOnce('other-check', n)
  const { html } = await open(e, PROJECT)
  const at = html.indexOf('data-playbook="daily-check"')
  expect(html.slice(at, html.indexOf('</li>', at))).toContain(`/ui/runs/${old}`)
})

test('岗位刚从做法里去掉：没有保存，选的是谁和原因都还写着', async () => {
  const e = await setup(['daily'])
  const first = await open(e, PROJECT)
  await rewrite(e, 'daily', PLAYBOOK_SAMPLES.daily.body.replace('post: checker', 'post: looker'))
  const r = await post(e, first.html, { checker: ['bb'] })
  expect(r.status).toBe(400)
  const said = block(r.html, 'data-lost="checker"', '</div></div>')
  expect(said).toContain('checker 岗位已经没有做法用到了')
  expect(said).toContain('写手bb')
  expect(file(e)).not.toContain('checker')
})

test('升级前写的到点就开：角色页写明不会执行、怎么改写成做法，不和配置写坏混在一起', async () => {
  const { file, creds } = TEAM_ROLES['team-check']
  const e = await playbookEnv(() => null, {
    'team-check': { file: { ...file, workspaces: [WS], automation: [oldRule(WS)] }, creds },
  })
  envs.push(e)
  const { html } = await open(e, '/ui/roles/team-check')
  const said = block(html, 'data-rule-retired', '</div>')
  expect(said).toContain('这条现在不会执行')
  expect(html).toContain('sample=daily')
  expect(html).not.toContain('data-rule-problems')
})

test('旧的工作流文件还在：每个项目页只写自己的，对不上项目的不写；没有就不提', async () => {
  const e = await setup(['daily'])
  const MARK = 'data-retired-flows'
  expect((await open(e, PROJECT)).html).not.toContain(MARK)
  const mine = WS.slice('ws/'.length)
  const files = { [mine]: 'weekly.yaml', other: 'launch.yaml', gone: 'lost.yaml' }
  writeFileSync(
    join(e.home, 'config/workspaces/other.yaml'),
    file(e).replace(/^id: .*$/m, 'id: other'),
  )
  for (const [folder, name] of Object.entries(files)) {
    mkdirSync(join(e.home, 'config/flows', folder), { recursive: true })
    writeFileSync(join(e.home, 'config/flows', folder, name), 'steps: []\n')
  }
  for (const folder of [mine, 'other']) {
    const { html } = await open(e, `/ui/projects/${folder}`)
    expect(html.split(MARK).length - 1).toBe(1)
    const said = block(html, MARK, '</div></div>')
    expect(said).toContain(`旧工作流没有生效：${files[folder]}`)
    expect(said).toContain('分头写再合稿')
    for (const name of Object.values(files))
      if (name !== files[folder]) expect(html).not.toContain(name)
  }
})

test('角色页：选了做法的规则写那一页的标题，不写文件名', async () => {
  const { file, creds } = TEAM_ROLES['team-check']
  const rule = {
    ...oldRule(WS),
    if: { check: 'knowledge_signals' },
    // biome-ignore lint/suspicious/noThenProperty: 角色文件里的字段名就叫 then
    then: { open: 'task', goal: '整理昨天的情况', playbook: 'only-one' },
  }
  const e = await playbookEnv(() => null, {
    'team-check': { file: { ...file, workspaces: [WS, 'ws/global'], automation: [rule] }, creds },
  })
  envs.push(e)
  put(
    e.e,
    'skills/only-one/SKILL.md',
    doc(skillHeaderOf('only-one', { description: '整理一遍' }), PLAYBOOK_SAMPLES.one.body),
  )
  await commitBrain(e.e)
  const shown = await open(e, '/ui/roles/team-check')
  expect(shown.text).toContain('按“整理一遍”做')
  expect(shown.text).not.toContain('only-one')
})
