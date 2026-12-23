import { describe, expect, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { loadDeliverable } from '../src/deliverables/load.ts'
import { NO_REGISTERED_SECRETS } from '../src/deliverables/secrets.ts'
import { findExecutable } from '../src/doctor.ts'
import { git, gitCommit, raindownAuthor } from '../src/git.ts'
import { resolveRaindownHome } from '../src/home.ts'
import { formatInitReport, initRaindownHome } from '../src/init.ts'
import { policyRuleSchema } from '../src/policy/config.ts'
import { DEFAULT_REVIEWER_WRITABLE_PATHS } from '../src/role-templates.ts'
import { loadRoles } from '../src/roles.ts'
import { fakeStripeKey, snapshot, tempHome, writeText } from './helpers.ts'

const init = async (home: string) => {
  const r = await initRaindownHome(home)
  if (!r.ok) throw new Error(r.error.message)
  return r.data
}

describe('raindown init', () => {
  test('首次初始化：四个子目录、三个仓库各一次初始提交、brain 固定文件', async () => {
    const home = tempHome('raindown-init-')
    const r = await init(home)
    expect(r.complete).toBe(false)
    expect(r.committed).toEqual(['config', 'brain', 'raw'])
    for (const sub of ['config', 'brain', 'raw', 'state']) {
      expect(statSync(join(home, sub)).isDirectory()).toBe(true)
    }
    for (const repo of ['config', 'brain', 'raw']) {
      const dir = join(home, repo)
      const log = await git(dir, ['log', '--format=%an <%ae>|%s'])
      expect(log.stdout.trim().split('\n')).toEqual([
        'Raindown (init) <raindown@localhost>|init: 初始化 raindown-home 仓库',
      ])
      const files = (await git(dir, ['ls-files'])).stdout.trim().split('\n')
      expect(files).toContain('.gitleaks.toml')
      const hook = join(dir, '.git', 'hooks', 'pre-commit')
      expect(statSync(hook).mode & 0o111).not.toBe(0)
      expect(readFileSync(hook, 'utf8')).toContain('gitleaks git --pre-commit --staged --redact')
      const toml = readFileSync(join(dir, '.gitleaks.toml'), 'utf8')
      expect(toml).toContain('useDefault = true')
      expect(toml).toContain('secret://')
    }
    expect((await git(join(home, 'brain'), ['ls-files'])).stdout.trim().split('\n').sort()).toEqual(
      ['.gitleaks.toml', 'AGENTS.md', 'index.md', 'log.md'],
    )
    // state/ 与 raindown-home 根都不进 git。
    expect(existsSync(join(home, '.git'))).toBe(false)
    expect(existsSync(join(home, 'state', '.git'))).toBe(false)
    const agents = readFileSync(join(home, 'brain', 'AGENTS.md'), 'utf8')
    expect(agents).toContain('只追加')
    // 四级规则与字段说明由 1A 的模式生成（add-reviewed-knowledge 1B.3）。
    for (const dir of ['norms/', 'internal/', 'skills/', 'research/']) expect(agents).toContain(dir)
    expect(agents).toContain('### type: decision')
    expect(agents).toContain('`expected_outcome`（必填）')
    expect(agents.includes('kb_propose') || agents.includes('scope: personal')).toBe(false)
  })

  test('重复初始化：不改动任何已有文件，报告无缺失项', async () => {
    const home = tempHome('raindown-init-')
    await init(home)
    const before = snapshot(home)
    await Bun.sleep(20)
    const r = await init(home)
    expect(r).toMatchObject({ complete: true, created: [], committed: [] })
    expect(formatInitReport(r)).toContain('无缺失项')
    const after = snapshot(home)
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort())
    for (const [file, v] of before) expect(after.get(file)).toEqual(v)
  })

  test('新目录的 config/ 里没有主管与合并的任何配置（remove-supervisor 1）', async () => {
    const home = tempHome('raindown-init-no-supervisor-')
    await init(home)
    const config = join(home, 'config')
    const files = (await git(config, ['ls-files'])).stdout.trim().split('\n')
    expect(files).toContain('policies.yaml')
    const hits = files.filter((f) =>
      /supervisor|merger|pr-merge|主管|代答|代批|代回复|自动合并/i.test(
        `${f}\n${readFileSync(join(config, f), 'utf8')}`,
      ),
    )
    expect(hits).toEqual([])
  })

  test('策略示例逐条启用时仅限指定项目，保留仓库和分支限制', async () => {
    const home = tempHome('raindown-init-policies-')
    await init(home)
    const text = readFileSync(join(home, 'config/policies.yaml'), 'utf8')
    const examples = text.match(/^# - scope: .*\n(?:# {3}.*\n)+/gm) ?? []
    expect(examples).toHaveLength(15)
    for (const example of examples) {
      const enabled = example.replace(/^# /gm, '').replace('ws/<id>', 'ws/demo')
      const rules = policyRuleSchema.array().parse(parse(text.replace(example, enabled)))
      expect(rules).toHaveLength(1)
      const [rule] = rules
      expect(rule).toMatchObject({ scope: 'ws/demo', level: 'auto' })
      if (rule?.action === 'git.push') expect(rule.when?.push_to).toBe('task_branch')
      if (rule?.action === 'pr.create' || rule?.when?.command_prefix?.startsWith('gh ')) {
        expect(rule.when?.gh_scope).toBe('workspace_repo')
      }
    }
  })

  test('旧 home 补齐四个默认角色及提示词，在 config 提交；已有角色和提示词不覆盖', async () => {
    const home = tempHome('raindown-init-roles-')
    await init(home)
    const config = join(home, 'config')
    await git(config, ['rm', '-r', 'roles'])
    await gitCommit(config, {
      message: '模拟旧 home',
      author: raindownAuthor('test'),
      noVerify: true,
    })
    const report = await init(home)
    expect(report.committed).toEqual(['config'])
    const expected = [
      'dev.md',
      'dev.yaml',
      'pr-reviewer.md',
      'pr-reviewer.yaml',
      'reviewer.md',
      'reviewer.yaml',
      'triage.md',
      'triage.yaml',
    ]
    expect(report.created.sort()).toEqual(expected.map((f) => `config/roles/${f}`))
    expect(
      (await git(config, ['show', '--name-only', '--format=', 'HEAD'])).stdout
        .trim()
        .split('\n')
        .sort(),
    ).toEqual(expected.map((f) => `roles/${f}`))
    const loaded = await loadRoles(home)
    if (!loaded.ok) throw new Error(loaded.error.message)
    expect(loaded.data.errors).toEqual([])
    expect(loaded.data.roles).toEqual([
      expect.objectContaining({
        name: 'dev',
        executor: 'codex-orca',
        model: 'gpt-6.1-sol',
        effort: 'high',
        permissions: { approval: 'never', sandbox: 'danger-full-access' },
        creatable_by: [],
      }),
      expect.objectContaining({
        name: 'pr-reviewer',
        kind: 'read',
        executor: 'claude-sdk',
        creatable_by: [],
        permissions: {
          permissionMode: 'default',
          setting_sources: [],
          read_scope: 'cwd',
          allowedTools: ['Read', 'Grep', 'Glob'],
          disallowedTools: [
            'Bash',
            'Edit',
            'Write',
            'MultiEdit',
            'NotebookEdit',
            'WebFetch',
            'WebSearch',
          ],
        },
      }),
      expect.objectContaining({
        name: 'reviewer',
        executor: 'claude-sdk',
        model: 'claude-opus-5-5',
        permissions: {
          permissionMode: 'default',
          setting_sources: [],
          allowedTools: ['Read', 'Glob', 'Grep', 'Bash(gh pr comment:*)', 'Bash(gh pr review:*)'],
          disallowedTools: ['NotebookEdit'],
          writable_paths: [...DEFAULT_REVIEWER_WRITABLE_PATHS],
        },
      }),
      expect.objectContaining({
        name: 'triage',
        executor: 'codex-exec',
        permissions: { sandbox: 'read-only' },
      }),
    ])
    for (const role of loaded.data.roles) {
      expect(role.prompt).toMatch(/[\u4e00-\u9fff]/)
      expect(role.prompt.trim().split('\n').length).toBeGreaterThanOrEqual(3)
    }
    writeFileSync(join(config, 'roles/dev.yaml'), '用户自定义配置\n')
    writeFileSync(join(config, 'roles/dev.md'), '用户自定义提示词\n')
    rmSync(join(config, 'roles/triage.yaml'))
    const repaired = await init(home)
    expect(repaired.created).toEqual(['config/roles/triage.yaml'])
    expect(readFileSync(join(config, 'roles/dev.yaml'), 'utf8')).toBe('用户自定义配置\n')
    expect(readFileSync(join(config, 'roles/dev.md'), 'utf8')).toBe('用户自定义提示词\n')
  })

  test('用户修改 AGENTS.md 后再次初始化：保持不变；缺失项被补齐并报告', async () => {
    const home = tempHome('raindown-init-')
    await init(home)
    const agents = join(home, 'brain', 'AGENTS.md')
    writeFileSync(agents, '# 我自己的约定\n')
    // brain：log.md 从仓库中删除并提交；index.md 只在工作区误删。
    const brain = join(home, 'brain')
    await git(brain, ['rm', '-q', 'log.md'])
    await gitCommit(brain, { message: 'rm log', author: raindownAuthor('user'), noVerify: true })
    rmSync(join(home, 'brain', 'index.md'))
    rmSync(join(home, 'raw', '.git', 'hooks', 'pre-commit'))
    const r = await init(home)
    expect(readFileSync(agents, 'utf8')).toBe('# 我自己的约定\n')
    expect(r.created).toEqual(['brain/index.md', 'brain/log.md', 'raw/.git/hooks/pre-commit'])
    expect(r.committed).toEqual(['brain'])
    expect(formatInitReport(r)).toContain('+ brain/index.md')
    // 补齐提交只包含有变化的 log.md（index.md 与已提交版本相同），AGENTS.md 的修改仍未提交。
    const last = await git(brain, ['show', '--name-only', '--format=%s', 'HEAD'])
    expect(last.stdout.trim().split('\n')).toEqual(['init: 补齐 log.md', '', 'log.md'])
    expect((await git(brain, ['status', '--porcelain'])).stdout.trim()).toBe('M AGENTS.md')
  })

  test('覆盖位置：RAINDOWN_HOME 指向临时目录时 ~/raindown-home 不受影响', async () => {
    const real = join(homedir(), 'raindown-home')
    const existed = existsSync(real)
    const mtime = existed ? statSync(real).mtimeMs : null
    const home = tempHome('raindown-init-')
    await init(resolveRaindownHome({ RAINDOWN_HOME: home }))
    expect(existsSync(join(home, 'brain', 'AGENTS.md'))).toBe(true)
    expect(existsSync(real)).toBe(existed)
    if (existed) expect(statSync(real).mtimeMs).toBe(mtime as number)
  })
})

describe.skipIf(!findExecutable('gitleaks'))('提交前钩子（需要 gitleaks）', () => {
  test('用户手动提交 Stripe 密钥：提交被阻止，指出文件与行号，不回显原文', async () => {
    const home = tempHome('raindown-hook-')
    await init(home)
    const brain = join(home, 'brain')
    const key = fakeStripeKey()
    writeText(
      join(brain, 'notes', 'leak.md'),
      `---\ntitle: x\n---\n第一行\nstripe_key = "${key}"\n`,
    )
    const r = await gitCommit(brain, {
      message: 'test',
      author: raindownAuthor('test'),
      paths: ['notes/leak.md'],
    })
    expect(r.ok).toBe(false)
    const msg = r.ok ? '' : r.error.message
    expect(msg).toContain('notes/leak.md')
    expect(msg).toMatch(/Line:\s*5/)
    expect(msg).not.toContain(key)
    expect((await git(brain, ['rev-list', '--count', 'HEAD'])).stdout.trim()).toBe('1')
  })

  test('secret:// 引用不被当作密钥，提交通过', async () => {
    const home = tempHome('raindown-hook-')
    await init(home)
    const brain = join(home, 'brain')
    writeText(
      join(brain, 'resources', 'data-sources', 'stripe.md'),
      '---\ntype: data-source\ncredential: secret://stripe/readonly\napi_token: secret://cloudflare/zone-ezarouter\n---\n',
    )
    const r = await gitCommit(brain, {
      message: 'test',
      author: raindownAuthor('test'),
      paths: ['resources/data-sources/stripe.md'],
    })
    expect(r.ok ? 'ok' : r.error.message).toBe('ok')
  })
})

describe('默认交付约定', () => {
  test('首次初始化：general.yaml 存在、能加载、两个字段且 output 必填、有中文注释', async () => {
    const home = tempHome('raindown-init-deliv-')
    const r = await init(home)
    expect(r.created).toContain('config/deliverables/general.yaml')
    const file = join(home, 'config/deliverables/general.yaml')
    expect(readFileSync(file, 'utf8')).toMatch(/^# 通用交付约定/)
    const loaded = loadDeliverable(home, 'general', { registeredSecrets: NO_REGISTERED_SECRETS })
    if (!loaded.ok) throw new Error(loaded.error.message)
    // 默认约定的版本固定：模板被改动时这里会提醒同步设计文档 D2。
    expect(loaded.data.version).toBe('6584c6d6fc1d3184')
    const spec = loaded.data.spec
    expect(spec.fields.map((f) => f.name)).toEqual(['output', 'evidence'])
    const required = spec.checks.find((c) => c.checker === 'required_fields')
    expect(required?.params).toEqual({ fields: ['output'] })
    // 查过就完成（add-auto-accept D4）：默认约定不要求人工确认，要亲自看由建任务时定。
    expect(spec.checks.map((c) => c.checker)).toEqual(['required_fields'])
    expect((await git(join(home, 'config'), ['ls-files'])).stdout).toContain(
      'deliverables/general.yaml',
    )
  })

  test('已有数据目录补齐：缺失的约定被补写并报告，已有约定与其他文件不变', async () => {
    const home = tempHome('raindown-init-deliv-')
    await init(home)
    const dir = join(home, 'config/deliverables')
    writeFileSync(join(dir, 'mine.yaml'), '我自己的\n')
    rmSync(join(dir, 'general.yaml'))
    const policies = readFileSync(join(home, 'config/policies.yaml'), 'utf8')
    const r = await init(home)
    expect(r.created).toEqual(['config/deliverables/general.yaml'])
    expect(formatInitReport(r)).toContain('+ config/deliverables/general.yaml')
    expect(readFileSync(join(dir, 'mine.yaml'), 'utf8')).toBe('我自己的\n')
    expect(readFileSync(join(home, 'config/policies.yaml'), 'utf8')).toBe(policies)
    // 已有同名文件不覆盖。
    writeFileSync(join(dir, 'general.yaml'), '用户改过\n')
    const again = await init(home)
    expect(again.created).toEqual([])
    expect(readFileSync(join(dir, 'general.yaml'), 'utf8')).toBe('用户改过\n')
  })

  test('约定目录是指向别处的链接：拒绝补写、链接保留、目标仍为空，并说明路径', async () => {
    const home = tempHome('raindown-init-deliv-')
    const outside = tempHome('raindown-init-outside-')
    mkdirSync(outside, { recursive: true })
    mkdirSync(join(home, 'config'), { recursive: true })
    symlinkSync(outside, join(home, 'config/deliverables'))
    const r = await init(home)
    expect(readdirSync(outside)).toEqual([])
    expect(lstatSync(join(home, 'config/deliverables')).isSymbolicLink()).toBe(true)
    expect(readlinkSync(join(home, 'config/deliverables'))).toBe(outside)
    expect(r.created).not.toContain('config/deliverables/general.yaml')
    expect(r.skipped).toHaveLength(1)
    expect(r.skipped[0]?.path).toBe(join(home, 'config/deliverables'))
    expect(formatInitReport(r)).toContain(join(home, 'config/deliverables'))
    expect(r.complete).toBe(false)
    // 其余默认文件照常补齐，链接仍在。
    expect(existsSync(join(home, 'config/policies.yaml'))).toBe(true)
    expect(readdirSync(outside)).toEqual([])
  })

  test('约定目录是普通目录且已有同名文件：不覆盖', async () => {
    const home = tempHome('raindown-init-deliv-')
    mkdirSync(join(home, 'config/deliverables'), { recursive: true })
    writeFileSync(join(home, 'config/deliverables/general.yaml'), '原有内容\n')
    const r = await init(home)
    expect(r.skipped).toEqual([])
    expect(readFileSync(join(home, 'config/deliverables/general.yaml'), 'utf8')).toBe('原有内容\n')
  })
})

describe('config 本身是链接', () => {
  const cases: [string, (home: string, outside: string) => string][] = [
    ['指向外部空目录', (_home, outside) => outside],
    ['悬空', (_home, outside) => join(outside, 'not-there')],
    ['自环', (home) => join(home, 'config')],
  ]
  for (const [name, target] of cases) {
    test(`${name}：整个初始化直接失败，什么都不创建，链接和目标都不变`, async () => {
      const home = tempHome('raindown-init-cfglink-')
      const outside = tempHome('raindown-init-outside-')
      mkdirSync(outside, { recursive: true })
      mkdirSync(home, { recursive: true })
      const to = target(home, outside)
      symlinkSync(to, join(home, 'config'))
      const r = await initRaindownHome(home)
      expect(r.ok).toBe(false)
      if (r.ok) return
      expect(r.error.code).toBe('config_is_symlink')
      expect(r.error.message).toContain(join(home, 'config'))
      expect(r.error.message).toContain('普通文件夹')
      expect(lstatSync(join(home, 'config')).isSymbolicLink()).toBe(true)
      expect(readlinkSync(join(home, 'config'))).toBe(to)
      expect(readdirSync(outside)).toEqual([])
      expect(readdirSync(home)).toEqual(['config'])
    })
  }
})
