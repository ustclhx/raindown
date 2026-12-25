import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createWorkspace,
  type DoctorCheck,
  initRaindownHome,
  loadWorkspaces,
  raindownPaths,
  runDoctor,
  type WorkspaceInput,
  type WorkspaceProblem,
  wsListOp,
} from '../src/index.ts'
import { doctorOptions } from './doctor-helpers.ts'

/** 新建项目的写入函数与手写项目文件的中文说明（add-workspace-create）。 */

setDefaultTimeout(20_000)

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'raindown-ws-create-'))
  roots.push(root)
  const home = join(root, 'home')
  const made = await initRaindownHome(home)
  if (!made.ok) throw new Error(made.error.message)
  const repo = join(root, 'shop')
  mkdirSync(repo)
  const config = raindownPaths(home).config
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', config, ...args], { encoding: 'utf8' }).trim()
  const input: WorkspaceInput = {
    id: 'shop',
    name: '小店',
    description: '卖东西的网站',
    repos: [repo],
  }
  return { root, home, repo, config, git, input, file: join(config, 'workspaces/shop.yaml') }
}

const problemsOf = async (home: string, input: WorkspaceInput) => {
  const r = await createWorkspace(home, input)
  if (r.ok) throw new Error('应当被拒')
  expect(r.error.code).toBe('invalid_workspace')
  return (r.error.details as { problems: WorkspaceProblem[] }).problems
}

describe('createWorkspace', () => {
  test('写出文件、只多一个提交、读回一致', async () => {
    const e = await setup()
    // 使用者在 config 仓库里自己暂存的别的改动不会被带进这次提交。
    writeFileSync(join(e.config, 'mine.txt'), 'x')
    e.git('add', 'mine.txt')
    const before = Number(e.git('rev-list', '--count', 'HEAD'))
    const r = await createWorkspace(e.home, { ...e.input, repos: [`${e.repo}/`, '', e.repo] })
    expect(r).toMatchObject({
      ok: true,
      data: {
        ref: 'ws/shop',
        kind: 'product',
        repos: [e.repo],
        file: 'config/workspaces/shop.yaml',
      },
    })
    expect(Number(e.git('rev-list', '--count', 'HEAD'))).toBe(before + 1)
    expect(e.git('show', '--name-only', '--format=%an|%s', 'HEAD').split(/\n+/)).toEqual([
      'Raindown (user)|workspace: 新建项目 shop',
      'workspaces/shop.yaml',
    ])
    expect(e.git('diff', '--cached', '--name-only')).toBe('mine.txt')
    const loaded = await loadWorkspaces(e.home)
    if (!loaded.ok) throw new Error('读不出')
    expect(loaded.data.issues).toEqual([])
    const ws = loaded.data.workspaces.find((w) => w.id === 'shop')
    expect(ws).toMatchObject({ name: '小店', description: '卖东西的网站', repos: [e.repo] })
    expect(readFileSync(join(e.config, 'workspaces/shop.yaml'), 'utf8')).not.toContain('supervisor')
  })

  test('职能可以没有仓库', async () => {
    const e = await setup()
    const r = await createWorkspace(e.home, { ...e.input, kind: 'function', repos: [] })
    expect(r.ok).toBe(true)
    const loaded = await loadWorkspaces(e.home)
    expect(loaded.ok && loaded.data.issues).toEqual([])
  })

  test('填错的逐项一起报，都是中文；不写文件、不提交', async () => {
    const e = await setup()
    const head = e.git('rev-parse', 'HEAD')
    const file = join(e.root, 'a.txt')
    writeFileSync(file, '')
    const all = await problemsOf(e.home, {
      id: 'My Shop',
      name: ' ',
      description: '',
      kind: 'team',
      repos: ['work/shop', '~/shop', join(e.root, 'nope'), file],
    })
    expect(all.map((p) => p.path)).toEqual([
      'id',
      'name',
      'description',
      'kind',
      'repos.0',
      'repos.1',
      'repos.2',
      'repos.3',
    ])
    for (const p of all) expect(p.message).toMatch(/[\u4e00-\u9fff]/)
    expect(all[4]?.message).toContain('从 / 开始写全')
    expect(all[6]?.message).toContain('找不到文件夹')
    expect(all[7]?.message).toContain('是一个文件')
    for (const id of ['global', 'new', '-a', 'a_b', '../x', '', 'a'.repeat(41)]) {
      expect((await problemsOf(e.home, { ...e.input, id })).map((p) => p.path)).toEqual(['id'])
    }
    expect((await problemsOf(e.home, { ...e.input, repos: [] })).map((p) => p.path)).toEqual([
      'repos',
    ])
    expect(existsSync(e.file)).toBe(false)
    expect(e.git('rev-parse', 'HEAD')).toBe(head)
  })

  test('重名（含手写的 .yml）返回 workspace_exists，原文件不变', async () => {
    const e = await setup()
    expect((await createWorkspace(e.home, e.input)).ok).toBe(true)
    const text = readFileSync(e.file, 'utf8')
    const again = await createWorkspace(e.home, { ...e.input, name: '另一个' })
    expect(again).toMatchObject({ ok: false, error: { code: 'workspace_exists' } })
    expect(again.ok ? '' : again.error.message).toContain('请换一个标识')
    expect(readFileSync(e.file, 'utf8')).toBe(text)
    writeFileSync(join(e.config, 'workspaces/old.yml'), 'id: old\n')
    const yml = await createWorkspace(e.home, { ...e.input, id: 'old' })
    expect(yml).toMatchObject({ ok: false, error: { code: 'workspace_exists' } })
    // 已有的那份写坏了：说改哪个文件，不叫人换标识。
    expect(yml.ok ? '' : yml.error.message).toContain('改好 config/workspaces/old.yml 就能用')
    expect(existsSync(join(e.config, 'workspaces/old.yaml'))).toBe(false)
  })

  test('同名项目在工作目录已删除但尚未提交时，保留删除和原提交', async () => {
    const e = await setup()
    expect((await createWorkspace(e.home, e.input)).ok).toBe(true)
    const head = e.git('rev-parse', 'HEAD')
    rmSync(e.file)
    for (const name of [e.input.name, '另一个']) {
      expect(await createWorkspace(e.home, { ...e.input, name })).toMatchObject({
        ok: false,
        error: { code: 'workspace_exists' },
      })
      expect(existsSync(e.file)).toBe(false)
      expect(e.git('rev-parse', 'HEAD')).toBe(head)
    }
  })

  test('符号链接之后的上级目录不能被换成另一个已有目录', async () => {
    const e = await setup()
    const link = join(e.root, 'link')
    const target = join(e.root, 'nested/target')
    mkdirSync(target, { recursive: true })
    mkdirSync(join(e.root, 'nested/shop'))
    symlinkSync(target, link)
    const issues = await problemsOf(e.home, { ...e.input, repos: [`${link}/../shop`] })
    expect(issues[0]?.message).toContain('..')
    expect(existsSync(e.file)).toBe(false)
    expect((await createWorkspace(e.home, { ...e.input, repos: [link] })).ok).toBe(true)
  })

  test('提交失败时撤回文件；目录是链接、文件有暂存改动时不写', async () => {
    const e = await setup()
    const hook = join(e.config, '.git/hooks/pre-commit')
    mkdirSync(join(e.config, '.git/hooks'), { recursive: true })
    writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const failed = await createWorkspace(e.home, e.input)
    expect(failed).toMatchObject({
      ok: false,
      error: { code: 'config_commit_failed', details: { outcome: 'undone' } },
    })
    if (!failed.ok) expect(failed.error.message).toContain('没有建成')
    expect(readdirSync(join(e.config, 'workspaces')).filter((n) => n.includes('shop'))).toEqual([])
    expect(e.git('status', '--porcelain')).toBe('')
    // 期间文件又被改了：撤不干净，它可能已经在用，不能说没有建成。
    writeFileSync(hook, '#!/bin/sh\necho "# 手改" >> workspaces/shop.yaml\nexit 1\n')
    const half = await createWorkspace(e.home, e.input)
    expect(half).toMatchObject({
      ok: false,
      error: { code: 'config_commit_failed', details: { outcome: 'partial' } },
    })
    if (!half.ok) expect(half.error.message).not.toContain('没有建成')
    expect(existsSync(e.file)).toBe(true)
    rmSync(e.file)
    rmSync(hook)

    writeFileSync(e.file, 'x')
    e.git('add', 'workspaces/shop.yaml')
    rmSync(e.file)
    const staged = await createWorkspace(e.home, e.input)
    expect(staged).toMatchObject({ ok: false, error: { code: 'workspace_file_staged' } })
    e.git('reset', '-q')

    rmSync(join(e.config, 'workspaces'), { recursive: true })
    const outside = join(e.root, 'outside')
    mkdirSync(outside)
    symlinkSync(outside, join(e.config, 'workspaces'))
    const linked = await createWorkspace(e.home, e.input)
    expect(linked).toMatchObject({ ok: false, error: { code: 'workspace_write_failed' } })
    expect(readdirSync(outside)).toEqual([])
  })
})

describe('手写的项目文件写错时', () => {
  test('doctor 与 ws list 用中文说明原因，不出现校验库的英文原文；ws list 只告诉本人', async () => {
    const e = await setup()
    const dir = join(e.config, 'workspaces')
    const files: Record<string, string> = {
      kind: 'id: kind\nkind: team\n',
      nokind: 'id: nokind\n',
      empty: '',
      types: 'id: types\nkind: product\nname: 1\ndescription: ""\nrepos: x\n',
      yaml: 'id: [\n x: : y',
      keys: 'id: keys\nkind: product\nname: a\ndescription: b\nrepos: [""]\ngithub: {wach: true, 中文: true}\n',
    }
    for (const [n, text] of Object.entries(files)) writeFileSync(join(dir, `${n}.yaml`), text)
    const ctx = { home: e.home, actor: 'user', via: 'cli' as const }
    const listed = await wsListOp.run({}, ctx)
    if (!listed.ok) throw new Error('读不出')
    const human = wsListOp.human?.(listed.data) ?? ''
    const report = await runDoctor(e.home, 'RAINDOWN_HOME', doctorOptions(e.home))
    const checks = (
      report.ok ? report.data : (report.error.details as { checks: DoctorCheck[] })
    ).checks.filter((c) => c.id.startsWith('workspaces.config.'))
    const doctor = checks.map((c) => c.message).join('\n')
    const english =
      /Invalid|Expected|Too (small|big)|Unrecognized|Unexpected|Nested|expected string|应为 ?(string|array|object)/
    for (const text of [human, doctor]) {
      expect(text).not.toMatch(english)
      expect(text).toContain('种类只能写 product（产品）或 function（职能）')
      expect(text).toContain('不是合法的 YAML（第 2 行')
      expect(text).toContain('有不认识的设置项 wach、中文')
    }
    for (const n of Object.keys(files)) expect(human).toContain(`config/workspaces/${n}.yaml`)
    const other = await wsListOp.run({}, { ...ctx, actor: 'codex' })
    expect(other.ok && 'problems' in other.data).toBe(false)
  })
})
