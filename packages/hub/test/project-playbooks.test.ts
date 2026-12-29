import { afterEach, expect, test } from 'bun:test'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { skillHeaderOf } from '../../core/test/helpers.ts'
import { PLAYBOOK_SAMPLES, type PlaybookSampleKey } from '../src/ui/playbook-samples.ts'
import type { EveryState } from '../src/ui/playbook-use.ts'
import { WS } from './delivery-fixtures.ts'
import { commitBrain, doc, put } from './kb-diff-fixtures.ts'
import { oldRule, TEAM_ROLES } from './playbook-pages.ts'
import { block, open, playbookEnv, STAFFED, setItems, swapPerson } from './playbook-web-fixtures.ts'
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
const post = (e: UiEnv, version: string, name: string, who: string[]) =>
  e.post(`${PROJECT}/posts`, { version, post: name, who } as never)
const flip = (e: UiEnv, version: string, what: string, to: string, page = 'daily-check') =>
  // 页面上没有按钮的、旧页面留下的也交得过来。
  e.post(`${PROJECT}/playbooks`, { version, page, what, to }, { handmade: true })

test('一页也没有：一句做什么用的，和从样例新建', async () => {
  const e = await setup([])
  const shown = await open(e, PROJECT)
  const own = block(shown.html, 'data-section="playbooks"')
  expect(own).toContain('把一件常做的事写成一页，几个 bot 照着做。')
  expect(own).toContain('从样例新建')
  expect(shown.html).not.toContain('data-section="posts"')
})

test('没开成：写在那一页旁边，有缺哪个岗位、去哪填和现在开一次，没有写正常', async () => {
  const e = await setup(['daily'], () => ({
    next: '2026-12-31T09:00:00+08:00',
    unregistered: null,
    last: { planned: '2026-12-30T09:00:00+08:00', state: 'missed', why: '岗位 checker 还没有人' },
  }))
  setItems(e, { playbooks: { 'daily-check': { auto: '2099-01-01T00:00:00+08:00' } } })
  const shown = await open(e, PROJECT)
  const own = row(shown.html, 'daily-check')
  for (const said of ['没开成', '能看，还不能开始', '岗位 checker 还没有人', '现在开一次', '下次'])
    expect(own).toContain(said)
  expect(own).not.toContain('正常')
  expect(shown.html).toContain('href="#post-checker"')
  expect(shown.html).toContain('id="post-checker"')
})

test('没登记上、无法确认：各写各的，不说成没开成', async () => {
  let state: EveryState = { next: null, unregistered: '系统时区读不到', last: null }
  const e = await setup(['daily'], () => state)
  setItems(e, {
    posts: { checker: ['aa'] },
    playbooks: { 'daily-check': { auto: '2099-01-01T00:00:00+08:00' } },
  })
  expect(row((await open(e, PROJECT)).html, 'daily-check')).toContain(
    '没登记上，不会自己开始：系统时区读不到',
  )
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
  expect([saved.status, saved.location]).toEqual([303, `${PROJECT}#post-writer`])
  expect(file(e)).toContain('# 复核的人每月换')
  expect(block((await open(e, PROJECT)).html, 'data-post="writer"', '</li>')).toContain(
    '写手bb、写手dd',
  )
})

test('选了两次、选了进不来的、不存在的岗位：都不写', async () => {
  const e = await setup(['several'])
  setItems(e, STAFFED)
  const before = file(e)
  const version = versionIn((await open(e, PROJECT)).html)
  for (const [name, who] of [
    ['writer', ['aa', 'aa']],
    ['writer', ['aa', 'nobody']],
    ['ghost', ['aa']],
  ] as const) {
    const r = await post(e, version, name, [...who])
    expect(r.status).toBe(400)
  }
  expect(file(e)).toBe(before)
})

test('打开自己开始：先写明什么时候、几份活；没配齐打不开；开了能关，关完整项去掉', async () => {
  const e = await setup(['daily'])
  const empty = await open(e, PROJECT)
  expect(empty.html).not.toContain('data-switch="daily-check/auto/on"')
  expect((await flip(e, versionIn(empty.html), 'auto', 'on')).status).toBe(409)
  expect(file(e)).not.toContain('playbooks')

  setItems(e, { posts: { checker: ['aa'] } })
  const ready = await open(e, PROJECT)
  expect(row(ready.html, 'daily-check')).toContain('每天 09:00 自己开始，每次 1 份活')
  const on = await flip(e, versionIn(ready.html), 'auto', 'on')
  expect([on.status, on.location]).toEqual([303, `${PROJECT}#playbook-daily-check`])
  const opened = await open(e, PROJECT)
  expect(opened.html).toContain('data-switch="daily-check/auto/off"')
  expect((await flip(e, versionIn(ready.html), 'entry', 'on')).status).toBe(409)

  expect((await flip(e, versionIn(opened.html), 'auto', 'off')).status).toBe(303)
  expect(file(e)).not.toContain('daily-check')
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
