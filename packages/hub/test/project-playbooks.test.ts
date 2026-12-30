import { afterEach, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { skillHeaderOf } from '../../core/test/helpers.ts'
import type { EveryState } from '../src/flows/schedule.ts'
import { PLAYBOOK_SAMPLES, type PlaybookSampleKey } from '../src/ui/playbook-samples.ts'
import { WS } from './delivery-fixtures.ts'
import { entryInFile } from './entry-file.ts'
import { commitBrain, doc, put } from './kb-diff-fixtures.ts'
import { oldRule, TEAM_ROLES } from './playbook-pages.ts'
import {
  block,
  open,
  playbookEnv,
  STAFFED,
  setItems,
  swapPerson,
  text,
} from './playbook-web-fixtures.ts'
import type { UiEnv } from './ui-fixtures.ts'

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
const post = (e: UiEnv, version: string, name: string, who: string[], more: object = {}) =>
  e.post(
    `${PROJECT}/playbooks/post`,
    {
      ...{ version, post: name },
      ...Object.fromEntries(who.map((id, i) => [`who_${i + 1}`, id])),
      ...more,
    },
    { handmade: true },
  )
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
  const refused = await post(e, versionIn(first.html), 'writer', ['bb', 'dd'])
  expect(refused.status).toBe(409)
  expect(file(e)).toBe(before)
  const form = refused.html.slice(refused.html.indexOf('data-form="post-writer"'))
  expect([...form.matchAll(/value="(\w+)" selected/g)].slice(0, 2).map((m) => m[1])).toEqual([
    'bb',
    'dd',
  ])
  // 别的岗位给的是最新的。
  expect(block(refused.html, 'data-post="reviewer"', '</li>')).toContain('写手cc')

  const saved = await post(e, versionIn(refused.html), 'writer', ['bb', 'dd', ''])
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
  const version = versionIn((await open(e, PROJECT)).html)
  for (const [name, who, said] of [
    ['writer', ['aa', 'aa'], '同一个 bot 选了两次'],
    ['writer', ['aa', 'nobody'], '进不了这个项目'],
    ['writer', ['', 'aa'], '第 1 个还空着'],
    ['ghost', ['aa'], 'ghost 岗位已经没有做法用到了'],
  ] as const) {
    const r = await post(e, version, name, [...who])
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

  const filled = await post(e, versionIn(shown.html), 'clerk', ['aa'])
  expect(filled.status).toBe(303)
  const on = await flip(e, (await open(e, PROJECT)).html, 'entry', 'on', name)
  expect(on.status).toBe(303)
  expect(row((await open(e, PROJECT)).html, name)).toContain('总入口能用')
})

test('保存一个岗位：因此能开始的做法给出链接；别的岗位选了没存的留着', async () => {
  const e = await setup(['daily', 'several'])
  setItems(e, { posts: { writer: ['aa', 'bb'], lead: ['cc'] } })
  const first = await open(e, PROJECT)
  const drafts = JSON.stringify([{ form: 'post-reviewer', fields: { who_1: 'dd' } }])
  const kept = await post(e, versionIn(first.html), 'checker', ['aa'], { _drafts: drafts })
  expect(kept.status).toBe(200)
  expect(text(kept.html)).toContain('岗位已保存')
  expect(text(kept.html)).toContain('能开始了')
  expect(kept.html).toContain('href="#playbook-daily-check"')
  expect(file(e)).toContain('checker')
  expect(file(e)).not.toContain('reviewer')
  const form = kept.html.slice(kept.html.indexOf('data-form="post-reviewer"'))
  expect(/value="(\w+)" selected/.exec(form)?.[1]).toBe('dd')

  const saved = await post(e, versionIn(kept.html), 'reviewer', ['dd'])
  expect(saved.status).toBe(303)
  expect((await open(e, saved.location as string)).html).toContain(
    `href="#playbook-${PLAYBOOK_SAMPLES.several.name}"`,
  )
})

test('岗位刚从做法里去掉：没有保存，选的是谁和原因都还写着', async () => {
  const e = await setup(['daily'])
  const first = await open(e, PROJECT)
  await rewrite(e, 'daily', PLAYBOOK_SAMPLES.daily.body.replace('post: checker', 'post: looker'))
  const r = await post(e, versionIn(first.html), 'checker', ['bb'])
  expect(r.status).toBe(400)
  const said = block(r.html, 'data-lost="checker"', '</div></div>')
  expect(said).toContain('checker 岗位已经没有做法用到了，这次没有保存')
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

test('旧的工作流文件还在：项目页写明没有生效、怎么改写；没有就不提', async () => {
  const e = await setup(['daily'])
  expect((await open(e, PROJECT)).html).not.toContain('data-retired-flows')
  const dir = join(e.home, 'config', 'flows')
  mkdirSync(dir)
  writeFileSync(join(dir, 'weekly.yaml'), 'steps: []\n')
  const said = block((await open(e, PROJECT)).html, 'data-retired-flows', '</div></div>')
  expect(said).toContain('工作流没有生效：weekly.yaml')
  expect(said).toContain('分头写再合稿')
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
