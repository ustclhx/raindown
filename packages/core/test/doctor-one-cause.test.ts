import { beforeEach, expect, test } from 'bun:test'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { type DoctorReport, runDoctor } from '../src/doctor.ts'
import { initRaindownHome } from '../src/init.ts'
import { taskCreateOp } from '../src/ops/tasks.ts'
import { createPrincipal } from '../src/principals/write.ts'
import { loadRoles, unusableRoleText } from '../src/roles.ts'
import { createSource } from '../src/sources/write.ts'
import { validateBrain } from '../src/validate.ts'
import { unusableWorkspaceText, workspaceProblemText } from '../src/workspaces.ts'
import { doctorOptions } from './doctor-helpers.ts'
import { normHeaderOf, tempHome, writeKbFile, writeText } from './helpers.ts'

/** 一处写坏只报一处：引用它的地方不说"不存在"，也不另外报错，只列在那一条下面。 */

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
const SOURCE = {
  name: '官网',
  workspace: 'ws/demo',
  origin: 'internal',
  probe: { url: 'https://example.com/', every_minutes: 5 },
}
const rule = (then: Record<string, unknown> = { open: 'triage', goal: '看看怎么了' }) => ({
  id: 'site-down',
  when: { on: 'data', source: 'site' },
  if: { check: 'consecutive_failures', n: 3 },
  then,
})
const failures = async () => {
  const r = await runDoctor(home, 'RAINDOWN_HOME', doctorOptions(home))
  const report = r.ok ? r.data : (r.error.details as DoctorReport)
  return report.checks.filter((c) => !c.ok && c.severity === 'error')
}

beforeEach(async () => {
  home = tempHome('raindown-one-cause-')
  await initRaindownHome(home)
  write('workspaces/demo.yaml', WORKSPACE)
  write('sources/site.yaml', SOURCE)
  write('principals/aa.yaml', ROLE)
  write('principals/bb.yaml', { ...ROLE, automation: [rule()] })
})

test('都写对：没有失败项', async () => {
  expect(await failures()).toEqual([])
})

test('项目写坏：只报项目文件，角色和数据源列在下面，不说不存在、不让新建', async () => {
  write('workspaces/demo.yaml', { ...WORKSPACE, kind: 'shop' })
  const bad = await failures()
  expect(bad.map((c) => c.id)).toEqual(['workspaces.config.config/workspaces/demo.yaml.kind'])
  expect(bad[0]?.message).toContain('种类只能写 product（产品）或 function（职能）')
  expect(bad[0]?.hint).toContain(
    '改好之前，下面这些也用不了，它们自己不用改：角色 aa、角色 bb、数据源 site',
  )
  expect(JSON.stringify(bad)).not.toMatch(/不存在|ws create/)
})

test('真的没有这个项目：照旧说不存在，各报各的', async () => {
  rmSync(join(home, 'config/workspaces/demo.yaml'))
  const bad = await failures()
  expect(bad.map((c) => c.id).sort()).toEqual([
    'config.sources.site.yaml',
    'principal.aa',
    'principal.bb',
  ])
  for (const c of bad) expect(c.message).toContain('ws/demo 不存在')
})

test('角色自己也写错一处：仍单独报', async () => {
  write('workspaces/demo.yaml', { ...WORKSPACE, kind: 'shop' })
  write('principals/aa.yaml', { ...ROLE, workspaces: ['ws/demo', 'ws/gone'] })
  const bad = await failures()
  expect(bad.map((c) => c.id)).toContain('principal.aa')
})

test('项目写坏时，角色规则另外引用了不存在的数据源，仍要指出', async () => {
  write('workspaces/demo.yaml', { ...WORKSPACE, kind: 'shop' })
  write('principals/bb.yaml', {
    ...ROLE,
    automation: [{ ...rule(), when: { on: 'data', source: 'gone' } }],
  })
  const bad = await failures()
  expect(bad.find((c) => c.id === 'principal.bb.automation')?.message).toContain(
    '数据源 gone 不存在',
  )
  expect(JSON.stringify(bad)).toContain('raindown source add')
  expect(JSON.stringify(bad)).not.toContain('它们自己不用改')
})

test('数据源写坏：只报数据源，用到它的规则列在下面', async () => {
  write('sources/site.yaml', { ...SOURCE, probe: { ...SOURCE.probe, every_minutes: 0 } })
  const bad = await failures()
  expect(bad.map((c) => c.id)).toEqual(['config.sources.site.yaml'])
  expect(bad[0]?.hint).toContain('角色 bb 的自动化规则 site-down')
})

test('交付约定写坏：只报约定，不建议用 init 补齐；真的没有才说 init', async () => {
  const file = join(home, 'config/deliverables/triage.yaml')
  writeText(file, readFileSync(file, 'utf8').replace(/^title:.*$/m, 'titel: x'))
  const broken = await failures()
  expect(broken.map((c) => c.id)).toEqual(['deliverable.triage'])
  expect(broken[0]?.hint).toContain('角色 bb 的自动化规则 site-down')
  expect(JSON.stringify(broken)).not.toContain('raindown init')

  // 新建角色时用到它，也说改哪个文件。
  const role = await createPrincipal(home, 'cc', { ...ROLE, automation: [rule()] }, () => null)
  expect(role.ok ? '' : role.error.message).toContain(
    '交付约定 triage 的设置文件写坏了，改好 config/deliverables/triage.yaml 就能用，不用新建',
  )

  rmSync(file)
  const missing = await failures()
  expect(missing.map((c) => c.id)).toEqual(['principal.bb.automation'])
  expect(missing[0]?.message).toContain('没有交付约定 triage')
  expect(missing[0]?.message).toContain('raindown init')
})

test('新建角色、数据源时项目写坏了：说改哪个文件，不让新建项目；没有的才说不存在', async () => {
  write('workspaces/demo.yaml', { ...WORKSPACE, kind: 'shop' })
  const role = await createPrincipal(
    home,
    'cc',
    { name: 'c', kind: 'human', workspaces: ['ws/demo'] },
    () => null,
  )
  const source = await createSource(home, 'new', SOURCE, { readsExternal: () => null })
  for (const r of [role, source]) {
    expect(r.ok ? '' : r.error.message).toContain(
      '项目 ws/demo 的设置文件写坏了，改好 config/workspaces/demo.yaml 就能用，不用新建',
    )
    expect(r.ok ? '' : r.error.message).not.toContain('不存在')
  }
  expect(unusableWorkspaceText(home, ['ws/gone'])).toContain('项目不存在：ws/gone')
  // 别的身份看不到项目文件写坏了。
  expect(workspaceProblemText(home, 'ws/demo', false)).toContain('项目不存在：ws/demo')
})

test('命令行和 MCP 的非本人身份都看不到执行配置文件的错误', async () => {
  const input = taskCreateOp.input.parse({
    role: 'mine',
    workspace: 'ws/demo',
    executor: 'fake',
    goal: '测试',
    cwd: home,
  })
  for (const via of ['cli', 'mcp'] as const) {
    const ask = () =>
      taskCreateOp.run(input as Parameters<typeof taskCreateOp.run>[0], {
        via,
        actor: 'codex',
        home,
      })
    const absent = await ask()
    expect(absent.ok ? '' : absent.error.code).toBe('unknown_role')
    write('roles/mine.yaml', 'name: mine')
    expect(await ask()).toEqual(absent)
    rmSync(join(home, 'config/roles/mine.yaml'))
  }
})

test('执行配置写坏：说改哪个文件；真的没有才说没有', async () => {
  write('roles/dev.yaml', 'name: dev\nprompt: x\n')
  const loaded = await loadRoles(home)
  if (!loaded.ok) throw new Error(loaded.error.message)
  expect(loaded.data.errors).toContainEqual(
    expect.objectContaining({ field: 'executor', code: 'missing_field' }),
  )
  const text = unusableRoleText('dev', loaded.data.errors)
  expect(text).toContain('执行配置 dev 的设置文件写坏了，改好 config/roles/dev.yaml 就能用')
  expect(text).toContain('缺少必填字段 executor')
  expect(unusableRoleText('nope', loaded.data.errors)).toContain('没有执行配置 nope')
})

test('交付约定写坏不算知识断链；真的没有才算', async () => {
  const file = join(home, 'config/deliverables/general.yaml')
  writeKbFile(home, 'norms/check-links.md', normHeaderOf({ deliverables: ['general'] }))
  const links = async () => {
    const r = await validateBrain(home)
    return JSON.stringify(r).includes('deliverable:general')
  }
  writeText(file, 'titel: x\n')
  expect(await links()).toBe(false)
  rmSync(file)
  expect(existsSync(file)).toBe(false)
  expect(await links()).toBe(true)
})

test('规则引用坏约定，还写错了数据源，不说这条规则不用改', async () => {
  write('deliverables/triage.yaml', 'bad: [')
  write('principals/bb.yaml', {
    ...ROLE,
    automation: [{ ...rule(), when: { on: 'data', source: 'gone' } }],
  })
  const bad = await failures()
  expect(bad.find((c) => c.id === 'deliverable.triage')?.hint).toContain(
    '角色 bb 的自动化规则 site-down',
  )
  expect(bad.find((c) => c.id === 'principal.bb.automation')?.message).toContain(
    '数据源 gone 不存在',
  )
  expect(JSON.stringify(bad)).not.toContain('它们自己不用改')
})
