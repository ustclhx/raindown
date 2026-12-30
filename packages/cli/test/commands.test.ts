import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { findExecutable, kbValidateOutput } from '@raindown/core'
import { doctorOptions } from '../../core/test/doctor-helpers.ts'
import { pageGives, playbookText } from '../../core/test/flow-def.ts'
import { createDoctorCommand } from '../src/commands/doctor.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'

/**
 * 命令通过 process.env 解析 RAINDOWN_HOME；每个测试使用独立的临时目录，
 * 结束后恢复环境，绝不触碰真实的 ~/raindown-home。
 */
let saved: { RAINDOWN_HOME: string | undefined; PATH: string | undefined }
let home: string

beforeEach(() => {
  saved = { RAINDOWN_HOME: process.env.RAINDOWN_HOME, PATH: process.env.PATH }
  home = join(mkdtempSync(join(tmpdir(), 'raindown-cli-')), 'home')
  process.env.RAINDOWN_HOME = home
})

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

const run = (...argv: string[]) =>
  runCli(
    argv,
    commands.map((command) =>
      command.name === 'doctor' ? createDoctorCommand(doctorOptions(home)) : command,
    ),
  )

function write(rel: string, content: string) {
  const p = join(home, rel)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, content)
}

const entry = (fields: string[]) => `---\n${fields.join('\n')}\n---\n正文\n`

describe('raindown init', () => {
  test('初始化两次：第二次报告无缺失项', async () => {
    const first = await run('init')
    expect(first.exitCode).toBe(0)
    expect(first.stdout).toContain('补齐了以下项')
    const second = await run('init')
    expect(second.exitCode).toBe(0)
    expect(second.stdout).toContain('无缺失项')
    const json = JSON.parse((await run('init', '--json')).stdout)
    expect(json).toMatchObject({ ok: true, data: { home, complete: true, created: [] } })
  })
})

describe('raindown kb validate', () => {
  beforeEach(async () => {
    await run('init')
    write(
      'config/workspaces/website-saas.yaml',
      'id: website-saas\nkind: product\nname: Website\ndescription: d\nrepos: [~/workspace/website-saas]\n',
    )
  })

  const project = (over: string[] = []) =>
    entry([
      'type: project',
      'title: Website',
      'summary: s',
      'workspace: ws/website-saas',
      'sources: [docs/readme.md]',
      ...(over.some((l) => l.startsWith('verified_on:')) ? [] : ['verified_on: 2026-12-01']),
      ...over,
    ])

  test('只有非格式问题时退出码为 0，--json 符合导出的模式，另报有未提交的改动', async () => {
    write('brain/internal/website.md', project(['verified_on: 2000-01-01']))
    const out = await run('kb', 'validate')
    expect(out.exitCode).toBe(0)
    expect(out.stdout).toContain('有未提交的改动')
    expect(out.stdout).toContain('internal/website')
    const raw = await run('kb', 'validate', '--json')
    expect(raw.exitCode).toBe(0)
    const json = JSON.parse(raw.stdout)
    const conforms = kbValidateOutput.safeParse(json.data).success
    expect(conforms).toBe(true)
    expect(json.data.uncommitted).toBe(true)
    expect(json.data.counts.invalid).toBe(0)
    expect(json.data.counts.stale).toBe(1)
  })

  test('有格式不合法的条目时退出码为 1，--json 中带完整报告且不回显字段的值', async () => {
    const secretish = ['tok', 'en=', 'abc123'].join('')
    write(
      'brain/internal/broken.md',
      entry(['type: project', `title: ${secretish}`, 'workspace: ws/website-saas']),
    )
    const human = await run('kb', 'validate')
    expect(human.exitCode).toBe(1)
    expect(human.stderr).toContain('internal/broken')
    const out = await run('kb', 'validate', '--json')
    expect(out.exitCode).toBe(1)
    const body = JSON.parse(out.stdout)
    expect(body.error.code).toBe('validation_failed')
    const conforms = kbValidateOutput.safeParse(body.error.details).success
    expect(conforms).toBe(true)
    expect(body.error.details.counts.invalid).toBe(1)
    const echoed = (out.stdout + human.stdout + human.stderr).includes(secretish)
    expect(echoed).toBe(false)
  })

  test('外部调研只写标识，不读内容', async () => {
    const marker = ['调研', '正文标记'].join('')
    write('brain/research/website/r-0123456789ab.md', `---\nbad: [\n---\n${marker}\n`)
    const out = await run('kb', 'validate', '--json')
    const leaked = out.stdout.includes(marker)
    expect(leaked).toBe(false)
  })

  test('--stale-days 控制过期判断；非法值为用法错误', async () => {
    write('brain/internal/autumn.md', project(['verified_on: 2000-01-01']))
    const stale = JSON.parse((await run('kb', 'validate', '--json')).stdout)
    const staleIds = stale.data.issues
      .filter((i: { kind: string }) => i.kind === 'stale')
      .map((i: { id: string }) => i.id)
    expect(staleIds).toEqual(['internal/autumn'])
    expect(stale.data.stale_days).toBe(90)
    const wide = JSON.parse(
      (await run('kb', 'validate', '--json', '--stale-days', '1000000')).stdout,
    )
    expect(wide.data.counts.stale).toBe(0)
    expect((await run('kb', 'validate', '--stale-days', 'abc')).exitCode).toBe(2)
  })

  test('未初始化时失败', async () => {
    process.env.RAINDOWN_HOME = join(home, 'nowhere')
    const out = await run('kb', 'validate', '--json')
    expect(out.exitCode).toBe(1)
    expect(JSON.parse(out.stdout).error.code).toBe('not_initialized')
  })
})

describe('raindown doctor', () => {
  test('缺少 gitleaks：非零退出并给出安装提示', async () => {
    await run('init')
    const bin = mkdtempSync(join(tmpdir(), 'raindown-path-'))
    symlinkSync(findExecutable('git') as string, join(bin, 'git'))
    process.env.PATH = bin
    const out = await run('doctor')
    expect(out.exitCode).toBe(1)
    expect(out.stderr).toContain('未找到 gitleaks')
    expect(out.stderr).toContain('brew install gitleaks')
    const json = JSON.parse((await run('doctor', '--json')).stdout)
    expect(json.error.code).toBe('doctor_failed')
    expect(json.error.details.homeSource).toBe('RAINDOWN_HOME')
  })

  test.skipIf(!findExecutable('gitleaks'))('初始化后全部通过', async () => {
    await run('init')
    const out = await run('doctor')
    expect(out.exitCode).toBe(0)
    expect(out.stdout).toContain('全部检查通过')
    expect(out.stdout).toContain(home)
  })
})

test('kb write、kb remove：开着的做法页先写明影响，照着提示带上 --impact 才写', async () => {
  await run('init')
  write(
    'config/workspaces/demo.yaml',
    JSON.stringify({
      ...{ id: 'demo', kind: 'product', name: 'demo', description: '测试', repos: [] },
      playbooks: { 'daily-check': { entry: new Date(Date.now() + 86_400_000).toISOString() } },
    }),
  )
  const file = join(home, 'page.md')
  const page = (name: string) =>
    writeFileSync(
      file,
      playbookText('daily-check', {
        ...{ kind: 'check', post: 'checker' },
        gives: pageGives({ [name]: 'line' }),
      }),
    )
  page('a')
  const id = 'skills/daily-check'
  const save = ['kb', 'write', id, '--file', file]
  expect((await run(...save)).stderr).toBe('')
  page('b')
  for (const command of [save, ['kb', 'remove', id]]) {
    const asked = await run(...command)
    const [, seen] = /--impact ([0-9a-f]{16})/.exec(asked.stderr) ?? []
    expect([asked.exitCode, asked.stderr.includes('ws/demo'), seen?.length]).toEqual([1, true, 16])
    expect((await run(...command, '--impact', seen as string)).exitCode).toBe(0)
  }
})
