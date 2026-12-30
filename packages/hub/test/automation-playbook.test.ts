import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { pageGives, playbookText } from '../../core/test/flow-def.ts'
import {
  type AutoEnv,
  type AutoEnvOptions,
  autoEnv,
  MIN,
  ROLE,
  T0,
  triageRule,
  WS,
} from './automation-fixtures.ts'
import { specPage, staleNote } from './brain-pages.ts'
import { cleanRoots } from './roles-fixtures.ts'

/** 规则选做法页、旧写法（add-playbook-flows 4.3）：到点或越线时按当时的那一页现核，用不了就停在那里写明。 */

const roots: string[] = []
const envs: AutoEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.shutdown()
})
afterAll(() => cleanRoots(roots))

const rule = (then: Record<string, unknown> = {}) =>
  triageRule({
    if: { check: 'consecutive_failures', n: 1 },
    // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
    then: { open: 'triage', goal: '看一下 {source}', ...then },
  })
async function setup(o: AutoEnvOptions) {
  const e = await autoEnv(roots, o)
  envs.push(e)
  return e
}
const at = (e: AutoEnv) => ({ home: e.home, workspace: WS })
/** 过五分钟，数据源又没通过一次。 */
const failing = async (e: AutoEnv) => {
  e.clock.t += 5 * MIN
  await e.put([{ status: 'fail' }])
}
const created = (e: AutoEnv) =>
  e.events().flatMap((x) => (x.type === 'task.created' ? [x.payload] : []))
const misconfigured = (e: AutoEnv) =>
  e
    .events()
    .flatMap((x) =>
      x.type === 'automation.fired' && x.payload.outcome === 'misconfigured'
        ? [x.payload.detail_code]
        : [],
    )
const inbox = (e: AutoEnv): string =>
  e
    .events()
    .filter((x) => x.type.startsWith('inbox.item_'))
    .map((x) => String(x.payload.body ?? ''))
    .join('\n')

const PLAIN = [
  'title: 查站点',
  'fields:',
  '  - { name: cause, label: 原因, type: text }',
  'checks:',
  '  - { checker: required_fields, params: { fields: [cause] } }',
  '',
].join('\n')
const PROBED = `${PLAIN}  - { checker: hub_probe, params: { source: site } }\n`

describe('规则选一页做法', () => {
  test('越线开的任务按那一页的要求交，页固定进任务', async () => {
    const e = await setup({ rules: [rule({ playbook: 'look' })] })
    specPage(at(e), 'look', PLAIN)
    await failing(e)
    const [task] = created(e)
    expect(task.contract).toMatchObject({ playbook: 'look', deliverable: 'look' })
    expect(task.deliverable.spec.fields.map((f: { name: string }) => f.name)).toEqual(['cause'])
    expect(task.knowledge.playbook.id).toBe('skills/look')
    expect(misconfigured(e)).toEqual([])
  })

  const skill = (e: AutoEnv) => join(raindownPaths(e.home).brain, 'skills', 'look')
  const gives = pageGives({ cause: 'line' })
  const write = (run: unknown) => (e: AutoEnv) =>
    writeFileSync(join(skill(e), 'SKILL.md'), playbookText('look', run, { workspace: WS }))
  const broken: [string, (e: AutoEnv) => void][] = [
    [
      '加了每天自己开始',
      write({ kind: 'look', post: 'checker', every: { daily_at: '09:00' }, gives }),
    ],
    ['改成几步', write({ steps: [{ id: 'look', do: '看', post: 'checker', gives }] })],
    ['写坏了', write({ kind: 'look', gives: '坏的' })],
    ['删掉', (e) => rmSync(skill(e), { recursive: true })],
    [
      '换到规则主人读不到的项目',
      (e) => specPage({ ...at(e), workspace: 'ws/other' }, 'look', PLAIN),
    ],
  ]
  for (const [what, change] of broken)
    test(`保存以后那一页${what}：不开、写明哪一页，没有改用自带的；换一页后照常`, async () => {
      const e = await setup({ rules: [rule({ playbook: 'look' })] })
      specPage(at(e), 'look', PLAIN)
      change(e)
      // 顺带把改动提交进知识库。
      specPage(at(e), 'other', PLAIN)
      await failing(e)
      await failing(e)
      expect([created(e), misconfigured(e)]).toEqual([[], ['playbook_unusable']])
      expect(inbox(e)).toContain('look')
      e.setRules([rule({ playbook: 'other' })])
      await failing(e)
      expect(created(e).map((t) => t.contract.playbook)).toEqual(['other'])
    })

  test('做法要中枢取证：能查的数据源固定进任务；数据源没有网址可查时不开', async () => {
    const probe = { url: 'http://127.0.0.1:9/healthz', every_minutes: 5 }
    const e = await setup({
      rules: [rule({ playbook: 'look' })],
      source: { probe, writers: undefined },
    })
    specPage(at(e), 'look', PROBED)
    await failing(e)
    expect(created(e)[0]?.probe_snapshot).toMatchObject({
      id: 'site',
      origin: 'internal',
    })
    const none = await setup({ rules: [rule({ playbook: 'look' })] })
    specPage(at(none), 'look', PROBED)
    await failing(none)
    expect([created(none), misconfigured(none)]).toEqual([[], ['deliverable_probe_invalid']])
  })
})

describe('升级前写下的规则', () => {
  test('写着自带约定名的当作没写；写着别的名字的不执行，写明原来那份没有了', async () => {
    const e = await setup({ rules: [rule({ deliverable: 'general' })] })
    await failing(e)
    expect(created(e).map((t) => t.contract.deliverable)).toEqual(['triage'])

    const gone = await setup({ rules: [rule({ deliverable: 'design-review' })] })
    await failing(gone)
    expect([created(gone), misconfigured(gone)]).toEqual([[], ['deliverable_missing']])
    expect(inbox(gone)).toContain('把它的要求写成一页做法，再改选那一页')
  })

  test('“总是”的定时不登记、到点不开、不提醒；同一角色的别的规则照常', async () => {
    const daily = (id: string, check: string) => ({
      id,
      when: { on: 'schedule', daily_at: '09:00', workspace: WS },
      if: { check },
      // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
      then: { open: 'task', goal: '整理昨天的情况' },
    })
    const e = await setup({
      rules: [daily('morning', 'always'), daily('tidy', 'knowledge_signals'), rule()],
    })
    const ids = e.auto.rules.read().map((r) => r.id)
    expect(ids).toEqual(['auto:day-over', `auto:${ROLE}:tidy`])
    const seq = e.ledger.seq()
    const knowledge = await e.auto.takeKnowledge()
    staleNote(e.home, 'old', WS)
    expect(e.auto.fireSchedule(ROLE, 'morning', new Date(T0), knowledge)).toEqual({
      ok: true,
      data: { written: 0 },
    })
    expect(e.ledger.seq()).toBe(seq)
    await e.auto.rules.read()[1]?.onFire(new Date(T0), false)
    await failing(e)
    expect(created(e).map((t) => t.automation.rule)).toEqual(['tidy', 'site-down'])
  })
})
