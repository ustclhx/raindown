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
import { builtinDeliverable } from '../src/deliverables/builtin.ts'
import { findExecutable } from '../src/doctor.ts'
import { git, gitCommit, raindownAuthor } from '../src/git.ts'
import { resolveRaindownHome } from '../src/home.ts'
import { formatInitReport, initRaindownHome } from '../src/init.ts'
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
    expect(agents).toContain('账号和资料库除外')
    expect(agents).toContain('新建资源')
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

  test('新目录的 config/ 里没有主管、合并、执行配置与策略文件', async () => {
    const home = tempHome('raindown-init-no-supervisor-')
    await init(home)
    const config = join(home, 'config')
    const files = (await git(config, ['ls-files'])).stdout.trim().split('\n')
    expect(files.filter((f) => f.startsWith('deliverables/'))).toEqual([])
    expect(files.filter((f) => /^(roles\/|policies\.yaml|node\.yaml)/.test(f))).toEqual([])
    const hits = files.filter((f) =>
      /supervisor|merger|pr-merge|主管|代答|代批|代回复|自动合并|执行器|托管任务/i.test(
        `${f}\n${readFileSync(join(config, f), 'utf8')}`,
      ),
    )
    expect(hits).toEqual([])
  })

  test('已有数据目录里的执行配置、节点与策略文件：再次初始化不删不改', async () => {
    const home = tempHome('raindown-init-old-files-')
    await init(home)
    const old = ['roles/dev.yaml', 'roles/dev.md', 'node.yaml', 'policies.yaml']
    for (const f of old) writeText(join(home, 'config', f), `旧的 ${f}\n`)
    expect(await init(home)).toMatchObject({ complete: true, created: [] })
    for (const f of old) expect(readFileSync(join(home, 'config', f), 'utf8')).toBe(`旧的 ${f}\n`)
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
      '---\ntype: data-source\ncredential: secret://stripe/readonly\napi_token: secret://cloudflare/zone-shop\n---\n',
    )
    const r = await gitCommit(brain, {
      message: 'test',
      author: raindownAuthor('test'),
      paths: ['resources/data-sources/stripe.md'],
    })
    expect(r.ok ? 'ok' : r.error.message).toBe('ok')
  })
})

describe('交付约定随程序走，不写进数据目录', () => {
  test('首次初始化不写约定文件；自带的 general 两个字段、output 必填、查过就完成', async () => {
    const home = tempHome('raindown-init-deliv-')
    await init(home)
    expect(existsSync(join(home, 'config/deliverables'))).toBe(false)
    const { version, spec } = builtinDeliverable('general')
    // 版本固定：改了自带的约定，升级前没动过它的人也会在体检里看到提示，这里提醒一声。
    expect(version).toBe('6584c6d6fc1d3184')
    expect(spec.fields.map((f) => f.name)).toEqual(['output', 'evidence'])
    const required = spec.checks.find((c) => c.checker === 'required_fields')
    expect(required?.params).toEqual({ fields: ['output'] })
    expect(spec.checks.map((c) => c.checker)).toEqual(['required_fields'])
  })

  test('升级前留下的约定文件一个字节不动，目录是链接的也不碰', async () => {
    const home = tempHome('raindown-init-deliv-')
    const file = join(home, 'config/deliverables/general.yaml')
    mkdirSync(join(home, 'config/deliverables'), { recursive: true })
    writeFileSync(file, '原有内容\n')
    const r = await init(home)
    expect(r.created.filter((f) => f.includes('deliverables'))).toEqual([])
    expect(readFileSync(file, 'utf8')).toBe('原有内容\n')

    const linked = tempHome('raindown-init-deliv-')
    const outside = tempHome('raindown-init-outside-')
    mkdirSync(outside, { recursive: true })
    mkdirSync(join(linked, 'config'), { recursive: true })
    symlinkSync(outside, join(linked, 'config/deliverables'))
    expect((await init(linked)).created).not.toContain('config/deliverables')
    expect(readlinkSync(join(linked, 'config/deliverables'))).toBe(outside)
    expect(readdirSync(outside)).toEqual([])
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
