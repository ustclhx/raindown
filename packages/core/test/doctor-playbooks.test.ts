// biome-ignore-all lint/suspicious/noThenProperty: then 是规则里定死的字段名
import { beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { stringify } from 'yaml'
import {
  BUILTIN_DELIVERABLES,
  builtinDeliverable,
  type DoctorReport,
  git,
  initRaindownHome,
  runDoctor,
} from '../src/index.ts'
import { doctorOptions } from './doctor-helpers.ts'
import { playbookText } from './flow-def.ts'
import { snapshot, tempHome, writeText } from './helpers.ts'
import { SHIPPED_GENERAL } from './shipped-general.ts'

/** 体检里不再生效的旧设置，和打开了自己开始却开不了的（add-playbook-flows F6、F10）。 */

let home: string
const write = (file: string, value: unknown) =>
  writeText(join(home, 'config', file), typeof value === 'string' ? value : stringify(value))
const WORKSPACE = { id: 'demo', kind: 'function', name: '演示', description: '演示' }
const ROLE = {
  name: '助手',
  kind: 'automated',
  owner: 'user',
  workspaces: ['ws/demo'],
  can: [],
  claim_minutes: 60,
}
/** 更早随程序发过、要本人确认的那一版。 */
const CONFIRMED_GENERAL = SHIPPED_GENERAL.replace(
  'observation: null',
  '  - checker: human_confirm\nobservation: null',
)
const shipped = () => {
  for (const name of BUILTIN_DELIVERABLES)
    write(`deliverables/${name}.yaml`, builtinDeliverable(name).spec)
  write('deliverables/general.yaml', SHIPPED_GENERAL)
  // 早几天写下的那一版 review，措辞和现在的有两处不同。
  const old = JSON.stringify(builtinDeliverable('review').spec)
    .replace('审查结论', '结论')
    .replace('看一遍审查结论和意见', '供原任务的负责人参考')
  write('deliverables/review.yaml', old)
}
const report = async (): Promise<DoctorReport> => {
  const r = await runDoctor(home, 'RAINDOWN_HOME', doctorOptions(home))
  return r.ok ? r.data : (r.error.details as DoctorReport)
}
const said = async (prefix: string) =>
  (await report()).checks
    .filter((c) => c.id.startsWith(prefix))
    .map((c) => {
      expect([c.ok, c.severity]).toEqual([false, 'warning'])
      return { id: c.id, text: `${c.message}\n${c.hint}` }
    })

beforeEach(async () => {
  home = tempHome('raindown-doctor-playbooks-')
  await initRaindownHome(home)
  write('workspaces/demo.yaml', WORKSPACE)
})

describe('旧设置不再生效，写明怎么改', () => {
  test('只用自带设置：约定文件原样留着、总入口写着 general，一条不提，文件没变', async () => {
    shipped()
    write('principals/aa.yaml', { ...ROLE, kind: 'human' })
    write('workspaces/demo.yaml', { ...WORKSPACE, entry: { role: 'aa', deliverable: 'general' } })
    const before = snapshot(join(home, 'config'))
    const r = await report()
    expect(r.ok).toBe(true)
    expect(JSON.stringify(r)).not.toMatch(/retired\.|deliverables|不再使用|没有生效/)
    expect(snapshot(join(home, 'config'))).toEqual(before)
  })

  test('带人工确认的旧 general、自定义的：说没有生效、照单步样例写、在哪选；密钥名不露', async () => {
    shipped()
    write('deliverables/general.yaml', CONFIRMED_GENERAL)
    write('deliverables/long-text.yaml', SHIPPED_GENERAL)
    const before = readFileSync(join(home, 'config/deliverables/general.yaml'), 'utf8')
    const [only, ...rest] = await said('retired.')
    expect(rest).toEqual([])
    expect(only?.id).toBe('retired.deliverables')
    expect(only?.text).toContain('没有生效：general.yaml、long-text.yaml')
    for (const part of ['不再等你点头', '单独做一件', '新建任务、总入口或角色的规则'])
      expect(only?.text).toContain(part)
    expect(readFileSync(join(home, 'config/deliverables/general.yaml'), 'utf8')).toBe(before)
    const r = await runDoctor(home, 'RAINDOWN_HOME', {
      ...doctorOptions(home),
      registeredSecrets: (t) => t.replaceAll('long-text', '[已遮住]'),
    })
    expect(JSON.stringify(r)).not.toContain('long-text')
  })

  test('旧工作流文件和“总是”的规则：各说是哪个、照哪页；同一角色的别的规则照常', async () => {
    // 以前就是这样存的：每个项目一个文件夹。
    write('flows/demo/weekly.yaml', 'id: weekly\n')
    write('flows/shop/launch.yaml', 'id: launch\n')
    write('flows/demo/notes.txt', '不是工作流')
    write('sources/site.yaml', { name: '官网', workspace: 'ws/demo', origin: 'internal' })
    const morning = {
      id: 'morning',
      when: { on: 'schedule', workspace: 'ws/demo', daily_at: '09:00' },
      if: { check: 'always' },
      then: { open: 'task', goal: '查一遍' },
    }
    const down = {
      id: 'site-down',
      when: { on: 'data', source: 'site' },
      if: { check: 'consecutive_failures', n: 3 },
      then: { open: 'triage', goal: '看看 {source}' },
    }
    write('principals/bb.yaml', { ...ROLE, automation: [morning, down] })
    const r = await report()
    expect(r.ok).toBe(true)
    expect(r.checks.find((c) => c.id === 'principal.bb.automation')).toMatchObject({
      ok: true,
      message: '角色 bb.yaml 的 1 条自动化规则可以执行',
    })
    const got = await said('retired.')
    expect(got.map((g) => g.id)).toEqual([
      'retired.flows.ws/demo',
      'retired.flows',
      'retired.rule.bb.always',
    ])
    expect(got[0]?.text).toContain('config/flows/demo/ 里的旧工作流没有生效：weekly.yaml')
    expect(got[0]?.text).not.toContain('launch.yaml')
    expect(got[0]?.text).toContain('分头写再合稿')
    // 文件夹对不上现在的项目：单独一条，不归到哪个项目。
    expect(got[1]?.text).toContain('对不上现在的任何项目：shop/launch.yaml')
    const flows = r.checks.filter((c) => c.id.startsWith('retired.flows'))
    expect(flows.map((c) => c.workspace)).toEqual(['ws/demo', undefined])
    expect(got[2]?.text).toContain('没有在执行：morning')
    expect(got[2]?.text).toContain('每天检查')

    // 规则写着自定义约定：也是旧设置，不算规则写错。
    const custom = { ...down, then: { ...down.then, deliverable: 'long-text' } }
    write('principals/bb.yaml', { ...ROLE, automation: [custom] })
    const again = await report()
    expect(again.ok).toBe(true)
    expect(again.checks.some((c) => c.id === 'principal.bb.automation')).toBe(false)
    expect((await said('retired.rule.'))[0]?.text).toContain('换成 playbook')
  })

  test('总入口写着自定义约定、两样都写：各说怎么改', async () => {
    write('principals/aa.yaml', { ...ROLE, kind: 'human' })
    write('workspaces/demo.yaml', { ...WORKSPACE, entry: { role: 'aa', deliverable: 'long-text' } })
    expect((await said('retired.entry'))[0]?.text).toContain('总入口设置里选那一页')
    const both = { role: 'aa', deliverable: 'general', playbook: 'tidy' }
    write('workspaces/demo.yaml', { ...WORKSPACE, entry: both })
    expect((await said('retired.entry'))[0]?.text).toContain('只留 playbook')
  })

  test('目录里的链接不跟：里面的文件名不出现；链接文件只写名字', async () => {
    const outside = tempHome('raindown-doctor-outside-')
    writeText(join(outside, 'hidden.yaml'), 'id: hidden\n')
    symlinkSync(outside, join(home, 'config/flows'))
    symlinkSync(outside, join(home, 'config/deliverables'))
    const got = await said('retired.')
    expect(got.map((g) => g.id)).toEqual(['retired.flows', 'retired.deliverables'])
    expect(JSON.stringify(got)).not.toContain('hidden')
    rmSync(join(home, 'config/flows'))
    rmSync(join(home, 'config/deliverables'))
    mkdirSync(join(home, 'config/deliverables'))
    symlinkSync(join(outside, 'hidden.yaml'), join(home, 'config/deliverables/linked.yaml'))
    expect((await said('retired.'))[0]?.text).toContain('没有生效：linked.yaml')
    // 项目那一级是链接的，写出名字，不看里面。
    mkdirSync(join(home, 'config/flows/demo'), { recursive: true })
    symlinkSync(join(outside, 'hidden.yaml'), join(home, 'config/flows/demo/linked.yaml'))
    symlinkSync(outside, join(home, 'config/flows/shop'))
    const flows = await said('retired.flows')
    expect(flows[0]?.text).toContain('config/flows/demo/ 里的旧工作流没有生效：linked.yaml')
    expect(flows[1]?.text).toContain('任何项目：shop')
    write('workspaces/shop.yaml', { ...WORKSPACE, id: 'shop' })
    const own = await said('retired.flows.ws/shop')
    expect(own[0]?.text).toContain('config/flows/shop 是个链接，没有看里面有什么')
    expect(JSON.stringify([flows, own])).not.toContain('hidden')
  })
})

describe('打开了自己开始却开不了的', () => {
  const gives = [{ name: 'verdict', label: '结论', type: 'choice', options: ['正常', '异常'] }]
  const daily = {
    kind: 'daily-check',
    every: { daily_at: '09:00' },
    steps: [
      { id: 'look', do: '看一眼', post: 'checker', gives: [{ ...gives[0], required: true }] },
    ],
  }
  /** 全局的做法页，做的人也要进得了全局。 */
  const CHECKER = { ...ROLE, workspaces: ['ws/demo', 'ws/global'] }
  const save = async (name: string, run: unknown) => {
    writeText(join(home, 'brain/skills', name, 'SKILL.md'), playbookText(name, run))
    const brain = join(home, 'brain')
    await git(brain, ['add', '-A'])
    const who = ['-c', 'user.name=t', '-c', 'user.email=t@example.com']
    const r = await git(brain, [...who, 'commit', '-qm', name, '--no-verify'])
    if (r.code !== 0) throw new Error(r.stderr)
  }
  const later = new Date(Date.now() + 86_400_000).toISOString()
  const open = (extra: Record<string, unknown>) =>
    write('workspaces/demo.yaml', { ...WORKSPACE, ...extra })

  test('页好、岗位有人：不提；没有人：写到点也开不了和去哪填；没打开的不提', async () => {
    write('principals/bb.yaml', CHECKER)
    await save('daily-check', daily)
    const playbooks = { 'daily-check': { auto: later } }
    open({ playbooks, posts: { checker: ['bb'] } })
    expect(await said('auto.')).toEqual([])
    open({ playbooks })
    const [none] = await said('auto.')
    expect(none?.id).toBe('auto.ws/demo.daily-check')
    expect(none?.text).toContain('到点也开不了：岗位 checker 还没有人')
    open({ playbooks: { 'daily-check': { entry: later } } })
    expect(await said('auto.')).toEqual([])
  })

  test('页没了、没写时间、打开以后重建过、开关写坏：都写不会自己开始和原因', async () => {
    write('principals/bb.yaml', CHECKER)
    await save('daily-check', daily)
    await save('by-hand', { ...daily, every: undefined })
    const posts = { checker: ['bb'] }
    const why = async (name: string, auto: string) => {
      open({ posts, playbooks: { [name]: { auto } } })
      return (await said('auto.'))[0]?.text ?? ''
    }
    for (const text of [await why('gone', later), await why('by-hand', later)])
      expect(text).toContain('没登记上，不会自己开始')
    expect(await why('by-hand', later)).toContain('every')
    expect(await why('daily-check', '2020-01-01T00:00:00Z')).toContain('再打开一次')
    open({ posts, playbooks: { 'daily-check': { auto: '昨天' } } })
    expect((await said('playbooks.'))[0]?.text).toContain('daily-check 写坏了，当作没打开')
  })
})
