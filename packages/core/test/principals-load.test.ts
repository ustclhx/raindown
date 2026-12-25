import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stringify } from 'yaml'
import {
  checkPrincipalRemovable,
  createPrincipal,
  type DoctorReport,
  editPrincipal,
  git,
  initRaindownHome,
  listPrincipals,
  loadPrincipal,
  PRINCIPAL_FILE_MAX_BYTES,
  type PrincipalKind,
  removePrincipalFile,
  runDoctor,
} from '../src/index.ts'
import { doctorOptions } from './doctor-helpers.ts'

/**
 * 角色文件的读取与写入（add-role-claims 2.1、2.2、2.8，D2）：照搬交付约定的读法、逐字段报告问题、
 * 不缓存；写入排他新建、临时文件改名、在 config 仓库提交；项目存在；类别只在与依据冲突时不能改。
 */

let root: string
let home: string
const dir = () => join(home, 'config', 'principals')
const file = (id: string) => join(dir(), `${id}.yaml`)
const write = (id: string, content: string) => writeFileSync(file(id), content)
const noEvidence = () => null
const evidence = (kind: PrincipalKind) => () => ({ kind, reads_external: false })

const VALID = {
  name: '写作助手',
  kind: 'human',
  owner: 'user',
  workspaces: ['ws/demo'],
  can: [],
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'raindown-principals-'))
  home = join(root, 'home')
  const init = await initRaindownHome(home)
  if (!init.ok) throw new Error(init.error.message)
  mkdirSync(join(home, 'config', 'workspaces'), { recursive: true })
  for (const id of ['demo', 'demo-other']) {
    writeFileSync(
      join(home, 'config', 'workspaces', `${id}.yaml`),
      stringify({ id, kind: 'product', name: id, description: '测试', repos: [] }),
    )
  }
  mkdirSync(dir(), { recursive: true })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const commits = async () =>
  Number((await git(join(home, 'config'), ['rev-list', '--count', 'HEAD'])).stdout.trim())

describe('读取（2.1）', () => {
  test('合法文件：标识取自文件名，领取时长缺省 120；每次现读', async () => {
    write('helper', stringify(VALID))
    expect(await loadPrincipal(home, 'helper')).toEqual({
      ok: true,
      data: { id: 'helper', ...VALID, reads_external: false, claim_minutes: 120 } as never,
    })
    write('helper', stringify({ ...VALID, workspaces: ['ws/demo', 'ws/demo-other'] }))
    const again = await loadPrincipal(home, 'helper')
    expect(again.ok && again.data.workspaces).toEqual(['ws/demo', 'ws/demo-other'])
  })

  test('不认识的键、不合法的值、不存在的项目：invalid_role，逐字段报告，不回显内容', async () => {
    write('helper', stringify({ ...VALID, secret_note: 'hello-value', claim_minutes: 3 }))
    const r = await loadPrincipal(home, 'helper')
    expect(r).toMatchObject({ ok: false, error: { code: 'invalid_role' } })
    if (r.ok) return
    const problems = (r.error.details as { problems: { path: string }[] }).problems
    expect(problems.map((p) => p.path).sort()).toEqual(['claim_minutes', 'secret_note'])
    expect(JSON.stringify(r.error)).not.toContain('hello-value')

    write('helper', stringify({ ...VALID, workspaces: ['ws/nowhere'] }))
    expect(await loadPrincipal(home, 'helper')).toMatchObject({
      ok: false,
      error: {
        code: 'invalid_role',
        details: {
          problems: [
            {
              path: 'workspaces.0',
              message: '项目 ws/nowhere 不存在，请改成已有的项目，或先用 raindown ws create 新建',
            },
          ],
        },
      },
    })
  })

  test('不存在、标识不合法、链接、目录、超过 16 KiB、YAML 别名', async () => {
    expect(await loadPrincipal(home, 'ghost')).toMatchObject({
      ok: false,
      error: { code: 'role_not_found' },
    })
    expect(await loadPrincipal(home, 'User')).toMatchObject({ error: { code: 'role_not_found' } })
    const outside = join(root, 'outside.yaml')
    writeFileSync(outside, stringify(VALID))
    symlinkSync(outside, file('linked'))
    expect(await loadPrincipal(home, 'linked')).toMatchObject({
      error: { code: 'role_not_found' },
    })
    mkdirSync(file('folder'))
    expect(await loadPrincipal(home, 'folder')).toMatchObject({
      error: { code: 'role_not_found' },
    })
    write('big', `${stringify(VALID)}#${'x'.repeat(PRINCIPAL_FILE_MAX_BYTES)}\n`)
    expect(await loadPrincipal(home, 'big')).toMatchObject({ error: { code: 'invalid_role' } })
    write(
      'alias',
      'base: &a ws/demo\nname: x\nkind: human\nowner: user\nworkspaces: [*a]\ncan: []\n',
    )
    expect(await loadPrincipal(home, 'alias')).toMatchObject({
      error: { code: 'invalid_role' },
    })
  })

  test('config/principals 是链接时按不存在处理', async () => {
    rmSync(dir(), { recursive: true })
    const real = join(root, 'elsewhere')
    mkdirSync(real)
    writeFileSync(join(real, 'helper.yaml'), stringify(VALID))
    symlinkSync(real, dir())
    expect(await loadPrincipal(home, 'helper')).toMatchObject({
      error: { code: 'role_not_found' },
    })
    expect((await listPrincipals(home)).dir.state).toBe('unsafe')
  })

  test('手工移走再移回：移走期间不存在，移回后照常', async () => {
    write('helper', stringify(VALID))
    renameSync(file('helper'), join(root, 'helper.yaml'))
    expect(await loadPrincipal(home, 'helper')).toMatchObject({
      error: { code: 'role_not_found' },
    })
    renameSync(join(root, 'helper.yaml'), file('helper'))
    expect((await loadPrincipal(home, 'helper')).ok).toBe(true)
  })
})

describe('写入（2.2）', () => {
  test('新建：生成文件、类别人参与、负责人本人、领取时长 120，config 仓库多一个提交', async () => {
    const before = await commits()
    const r = await createPrincipal(
      home,
      'helper',
      { name: '写作助手', kind: 'human', workspaces: ['ws/demo'] },
      noEvidence,
    )
    expect(r).toEqual({
      ok: true,
      data: {
        id: 'helper',
        name: '写作助手',
        kind: 'human',
        owner: 'user',
        workspaces: ['ws/demo'],
        can: [],
        reads_external: false,
        claim_minutes: 120,
      },
    })
    expect(readFileSync(file('helper'), 'utf8')).toStartWith('# 角色：能领任务的身份')
    expect(await commits()).toBe(before + 1)
    const status = await git(join(home, 'config'), ['status', '--porcelain', '--', 'principals'])
    expect(status.stdout.trim()).toBe('')
  })

  test('项目不存在：unknown_workspace，不生成文件，不提交', async () => {
    const before = await commits()
    const r = await createPrincipal(
      home,
      'helper',
      { name: 'x', kind: 'human', workspaces: ['ws/nowhere'] },
      noEvidence,
    )
    expect(r).toMatchObject({ ok: false, error: { code: 'unknown_workspace' } })
    expect(() => readFileSync(file('helper'))).toThrow()
    expect(await commits()).toBe(before)
  })

  test('标识是保留身份或子命令名（不区分大小写）：invalid_role，指出标识不能用', async () => {
    for (const id of ['user', 'Supervisor', 'show', 'hub', 'trial']) {
      const r = await createPrincipal(
        home,
        id,
        { name: 'x', kind: 'human', workspaces: ['ws/demo'] },
        noEvidence,
      )
      expect(r).toMatchObject({ ok: false, error: { code: 'invalid_role' } })
      const problems = r.ok ? [] : (r.error.details as { problems: { path: string }[] }).problems
      expect(problems.length).toBeGreaterThan(0)
      expect(problems.every((p) => p.path === 'id')).toBe(true)
    }
  })

  test('字段不合法：invalid_role 逐字段；已存在：role_exists', async () => {
    const bad = await createPrincipal(
      home,
      'helper',
      { name: '', kind: 'robot', workspaces: ['ws/demo'], claim_minutes: 1 },
      noEvidence,
    )
    expect(bad).toMatchObject({ ok: false, error: { code: 'invalid_role' } })
    if (!bad.ok) {
      const paths = (bad.error.details as { problems: { path: string }[] }).problems.map(
        (p) => p.path,
      )
      expect(paths.sort()).toEqual(['claim_minutes', 'kind', 'name'])
    }
    const input = { name: 'x', kind: 'human', workspaces: ['ws/demo'] }
    expect((await createPrincipal(home, 'helper', input, noEvidence)).ok).toBe(true)
    expect(await createPrincipal(home, 'helper', input, noEvidence)).toMatchObject({
      error: { code: 'role_exists' },
    })
  })

  test('类别：有依据时只能是依据的类别（新建与修改都核对）；没有依据时任意', async () => {
    const input = { name: 'x', kind: 'automated', workspaces: ['ws/demo'] }
    expect(await createPrincipal(home, 'bot', input, evidence('human'))).toMatchObject({
      error: { code: 'role_kind_immutable' },
    })
    expect((await createPrincipal(home, 'bot', input, noEvidence)).ok).toBe(true)
    const kept = readFileSync(file('bot'), 'utf8')
    expect(
      await editPrincipal(home, 'bot', { kind: 'human' }, evidence('automated')),
    ).toMatchObject({ error: { code: 'role_kind_immutable' } })
    expect(readFileSync(file('bot'), 'utf8')).toBe(kept)
    const edited = await editPrincipal(home, 'bot', { kind: 'human' }, noEvidence)
    expect(edited.ok && edited.data.after.kind).toBe('human')
  })

  test('修改：只改给出的字段，返回修改前后；提交一次；没有这个角色 role_not_found', async () => {
    await createPrincipal(
      home,
      'helper',
      { name: 'x', kind: 'human', workspaces: ['ws/demo', 'ws/demo-other'] },
      noEvidence,
    )
    const before = await commits()
    const r = await editPrincipal(home, 'helper', { workspaces: ['ws/demo'] }, noEvidence)
    expect(r).toMatchObject({
      ok: true,
      data: {
        before: { workspaces: ['ws/demo', 'ws/demo-other'] },
        after: { name: 'x', workspaces: ['ws/demo'] },
      },
    })
    expect(await commits()).toBe(before + 1)
    expect(await editPrincipal(home, 'ghost', { name: 'y' }, noEvidence)).toMatchObject({
      error: { code: 'role_not_found' },
    })
  })

  test('修改能把手改坏的文件改好', async () => {
    write('helper', stringify({ ...VALID, claim_minutes: 1 }))
    const r = await editPrincipal(home, 'helper', { claim_minutes: 30 }, noEvidence)
    expect(r).toMatchObject({ ok: true, data: { before: null, after: { claim_minutes: 30 } } })
    expect((await loadPrincipal(home, 'helper')).ok).toBe(true)
  })

  test('删除：删文件并提交', async () => {
    await createPrincipal(
      home,
      'helper',
      { name: 'x', kind: 'human', workspaces: ['ws/demo'] },
      noEvidence,
    )
    const before = await commits()
    expect(await removePrincipalFile(home, 'helper')).toEqual({ ok: true, data: undefined })
    expect(await commits()).toBe(before + 1)
    expect(await loadPrincipal(home, 'helper')).toMatchObject({
      error: { code: 'role_not_found' },
    })
  })

  test('删除手写进目录、从没提交过的角色文件：只删文件，不报提交失败', async () => {
    write('handmade', stringify(VALID))
    const before = await commits()
    expect(await removePrincipalFile(home, 'handmade')).toEqual({ ok: true, data: undefined })
    expect(existsSync(file('handmade'))).toBe(false)
    expect(await commits()).toBe(before)
  })

  test('同时新建两个角色：都成功，两次提交，没有索引锁报错', async () => {
    const before = await commits()
    // 中枢里这两个请求在同一条写入队列里依次执行；这里直接并发调用，靠配置写锁不撞 git 的索引锁。
    const [a, b] = await Promise.all([
      createPrincipal(
        home,
        'alpha',
        { name: 'a', kind: 'human', workspaces: ['ws/demo'] },
        noEvidence,
      ),
      createPrincipal(
        home,
        'beta',
        { name: 'b', kind: 'human', workspaces: ['ws/demo'] },
        noEvidence,
      ),
    ])
    expect([a.ok, b.ok]).toEqual([true, true])
    expect(await commits()).toBe(before + 2)
  })
})

describe('体检（2.8）', () => {
  test('逐个加载角色文件报告问题；执行配置与角色同名不报冲突；执行配置名 role: 开头提示改名', async () => {
    write('dev', stringify(VALID))
    write('broken', stringify({ ...VALID, extra: 1 }))
    writeFileSync(
      join(home, 'config', 'roles', 'dev.yaml'),
      'name: dev\nexecutor: fake\nprompt: 测试\n',
    )
    writeFileSync(
      join(home, 'config', 'roles', 'role:dev.yaml'),
      'name: role:dev\nexecutor: fake\nprompt: 测试\n',
    )
    const report = await runDoctor(home, 'RAINDOWN_HOME', doctorOptions(home))
    const checks = (report.ok ? report.data : (report.error.details as DoctorReport)).checks
    expect(checks.find((c) => c.id === 'principal.dev')).toMatchObject({ ok: true })
    const broken = checks.find((c) => c.id === 'principal.broken')
    expect(broken).toMatchObject({ ok: false })
    expect(broken?.message).toContain('config/principals/broken.yaml')
    expect(broken?.message).toContain('extra')
    expect(checks.some((c) => !c.ok && /冲突|同名/.test(c.message))).toBe(false)
    expect(checks.some((c) => c.message.includes('执行配置名不能以 role: 开头，请改名'))).toBe(true)
  })
})

describe('config 仓库里使用者自己的改动不丢（D2）', () => {
  const cfg = () => join(home, 'config')
  const g = async (...args: string[]) => (await git(cfg(), args)).stdout
  const path = (id: string) => `principals/${id}.yaml`
  /** 目标文件在工作区、索引、HEAD 里的内容（没有为 null）。 */
  const state = async (id: string) => {
    const index = await git(cfg(), ['show', `:${path(id)}`])
    const head = await git(cfg(), ['show', `HEAD:${path(id)}`])
    return {
      worktree: existsSync(file(id)) ? readFileSync(file(id), 'utf8') : null,
      index: index.code === 0 ? index.stdout : null,
      head: head.code === 0 ? head.stdout : null,
    }
  }
  const created = async (id = 'helper') => {
    const r = await createPrincipal(
      home,
      id,
      { name: '写作助手', kind: 'human', workspaces: ['ws/demo'] },
      noEvidence,
    )
    if (!r.ok) throw new Error(r.error.message)
  }
  /** 别的文件的暂存内容：每次写入后都应原样还在。 */
  const stageOther = async () => {
    await git(cfg(), ['add', '--', 'workspaces/demo.yaml'])
    return async () => {
      expect((await g('diff', '--cached', '--name-only')).split('\n')).toContain(
        'workspaces/demo.yaml',
      )
    }
  }

  test('按当前内容再保存一次：直接成功，不增加提交', async () => {
    await created()
    const before = await commits()
    const r = await editPrincipal(home, 'helper', { name: '写作助手' }, noEvidence)
    expect(r.ok).toBe(true)
    expect(await commits()).toBe(before)
    // 内容真有变化时照常提交，别的文件的暂存内容仍在。
    const otherStaged = await stageOther()
    expect((await editPrincipal(home, 'helper', { name: '新名字' }, noEvidence)).ok).toBe(true)
    expect(await commits()).toBe(before + 1)
    await otherStaged()
  })

  test('暂存了一个新名字、工作区改回原名，再保存：停下，暂存内容、HEAD、工作区都不变', async () => {
    await created()
    const original = readFileSync(file('helper'), 'utf8')
    writeFileSync(file('helper'), original.replace('写作助手', '暂存的名字'))
    await git(cfg(), ['add', '--', path('helper')])
    writeFileSync(file('helper'), original)
    const otherStaged = await stageOther()
    const before = await state('helper')
    const r = await editPrincipal(home, 'helper', { name: '写作助手' }, noEvidence)
    expect(r).toMatchObject({ ok: false, error: { code: 'role_file_staged' } })
    if (!r.ok) expect(r.error.message).toContain('请先提交或取消暂存后再试')
    expect(await state('helper')).toEqual(before)
    expect(before.index).toContain('暂存的名字')
    // 改成别的内容也一样停下。
    expect(await editPrincipal(home, 'helper', { name: '别的' }, noEvidence)).toMatchObject({
      ok: false,
      error: { code: 'role_file_staged' },
    })
    expect(await state('helper')).toEqual(before)
    await otherStaged()
  })

  test('已提交、但从索引里移除、工作区还在：删除停下，HEAD 与工作区不变', async () => {
    await created()
    await git(cfg(), ['rm', '-q', '--cached', '--', path('helper')])
    const before = await state('helper')
    expect(before).toMatchObject({ index: null })
    const r = await removePrincipalFile(home, 'helper')
    expect(r).toMatchObject({ ok: false, error: { code: 'role_remove_failed' } })
    if (!r.ok) expect(r.error.message).toContain('请先提交或取消暂存后再试')
    expect(await state('helper')).toEqual(before)
    expect(await checkPrincipalRemovable(home, 'helper')).toMatchObject({
      ok: false,
      error: { code: 'role_file_staged' },
    })
  })

  test('仓库检查不了：删除已提交的角色报失败，文件不删', async () => {
    await created()
    renameSync(join(cfg(), '.git'), join(root, 'git-away'))
    try {
      const r = await removePrincipalFile(home, 'helper')
      expect(r).toMatchObject({ ok: false, error: { code: 'role_remove_failed' } })
      if (!r.ok) expect(r.error.message).toContain('没能检查 config 仓库')
      expect(existsSync(file('helper'))).toBe(true)
      expect(await checkPrincipalRemovable(home, 'helper')).toMatchObject({
        ok: false,
        error: { code: 'config_check_failed' },
      })
      // 新建、修改同样不当成"没提交过"。
      expect(await editPrincipal(home, 'helper', { name: '改' }, noEvidence)).toMatchObject({
        ok: false,
        error: { code: 'config_check_failed' },
      })
    } finally {
      renameSync(join(root, 'git-away'), join(cfg(), '.git'))
    }
    expect(await state('helper')).toMatchObject({ worktree: expect.any(String) })
    expect((await g('status', '--porcelain', '--', 'principals')).trim()).toBe('')
  })

  test('只暂存过、没提交过的新文件：删除停下，工作区和暂存区的文件都还在', async () => {
    write('staged', stringify(VALID))
    await git(cfg(), ['add', '--', path('staged')])
    const before = await state('staged')
    expect(before.index).not.toBeNull()
    expect(before.head).toBeNull()
    const r = await removePrincipalFile(home, 'staged')
    expect(r.ok).toBe(false)
    expect(await state('staged')).toEqual(before)
    // 新建同名同样停下，不覆盖暂存内容。
    rmSync(file('staged'))
    const created2 = await createPrincipal(
      home,
      'staged',
      { name: 'x', kind: 'human', workspaces: ['ws/demo'] },
      noEvidence,
    )
    expect(created2).toMatchObject({ ok: false, error: { code: 'role_file_staged' } })
    expect((await state('staged')).index).toBe(before.index)
  })

  test('HEAD 里有、工作区里已经没有：删除照常提交删除', async () => {
    await created()
    rmSync(file('helper'))
    const before = await commits()
    expect(await removePrincipalFile(home, 'helper')).toEqual({ ok: true, data: undefined })
    expect(await commits()).toBe(before + 1)
    expect(await state('helper')).toEqual({ worktree: null, index: null, head: null })
  })

  test('新建、删除提交时别的文件的暂存内容仍在', async () => {
    const otherStaged = await stageOther()
    await created('alpha')
    await otherStaged()
    expect((await removePrincipalFile(home, 'alpha')).ok).toBe(true)
    await otherStaged()
    expect(await state('alpha')).toEqual({ worktree: null, index: null, head: null })
  })

  for (const [how, breakRepo] of [
    ['移走 .git', () => renameSync(join(cfg(), '.git'), join(root, 'git-away'))],
    [
      '留下空的 .git 目录',
      () => {
        renameSync(join(cfg(), '.git'), join(root, 'git-away'))
        mkdirSync(join(cfg(), '.git'))
      },
    ],
  ] as const) {
    test(`配置仓库移走后不能使用上层仓库（${how}）`, async () => {
      await created()
      const before = await state('helper')
      expect((await git(root, ['init', '-q'])).code).toBe(0)
      const args = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid']
      expect(
        (await git(root, [...args, 'commit', '-q', '--allow-empty', '-m', 'outer'])).code,
      ).toBe(0)
      const outer = () => git(root, ['rev-parse', 'HEAD'])
      const tip = (await outer()).stdout
      breakRepo()
      try {
        const failed = { ok: false, error: { code: 'config_check_failed' } }
        expect(await checkPrincipalRemovable(home, 'helper')).toMatchObject(failed)
        expect(await editPrincipal(home, 'helper', { name: '改' }, noEvidence)).toMatchObject(
          failed,
        )
        expect(
          await createPrincipal(
            home,
            'abc',
            { name: '新', kind: 'human', workspaces: ['ws/demo'] },
            noEvidence,
          ),
        ).toMatchObject(failed)
        expect((await removePrincipalFile(home, 'helper')).ok).toBe(false)
        expect((await outer()).stdout).toBe(tip)
        expect(existsSync(file('abc'))).toBe(false)
      } finally {
        rmSync(join(cfg(), '.git'), { recursive: true, force: true })
        renameSync(join(root, 'git-away'), join(cfg(), '.git'))
      }
      expect(await state('helper')).toEqual(before)
    })
  }

  test('收回未暂存的能力，写回 HEAD 对应的内容，不增加提交', async () => {
    await created()
    const before = await state('helper')
    const count = await commits()
    write('helper', readFileSync(file('helper'), 'utf8').replace('can: []', 'can: [task_create]'))
    const r = await editPrincipal(home, 'helper', { can: [] }, noEvidence)
    expect(r.ok).toBe(true)
    expect(await state('helper')).toEqual(before)
    expect(await commits()).toBe(count)
  })

  test('恢复手动移走的原角色，内容等于 HEAD 时不增加提交', async () => {
    await created()
    const before = await state('helper')
    const count = await commits()
    rmSync(file('helper'))
    await created()
    expect(await state('helper')).toEqual(before)
    expect(await commits()).toBe(count)
  })

  test('修改时读旧文件与加载同一套约束：超过上限、不是 UTF-8 都报 invalid_role，不改文件', async () => {
    write('big', `name: x\n# ${'x'.repeat(PRINCIPAL_FILE_MAX_BYTES)}\n`)
    const big = readFileSync(file('big'), 'utf8')
    expect(await editPrincipal(home, 'big', { name: 'y' }, noEvidence)).toMatchObject({
      ok: false,
      error: { code: 'invalid_role' },
    })
    expect(readFileSync(file('big'), 'utf8')).toBe(big)
    writeFileSync(file('bin'), Buffer.from([0xff, 0xfe, 0x00]))
    expect(await editPrincipal(home, 'bin', { name: 'y' }, noEvidence)).toMatchObject({
      ok: false,
      error: { code: 'invalid_role' },
    })
  })
})

describe('提交失败时的恢复（不覆盖使用者的手工修改）', () => {
  const INPUT = { name: '写作助手', kind: 'human' as const, workspaces: ['ws/demo'] }
  /** 提交钩子：先像别的编辑器那样改写角色文件（给了内容时），再让提交失败。 */
  const failingHook = (content: string | null) =>
    writeFileSync(
      join(home, 'config', '.git', 'hooks', 'pre-commit'),
      content === null
        ? '#!/bin/sh\nexit 1\n'
        : `#!/bin/sh\nprintf '%s\\n' '${content}' > principals/helper.yaml\nexit 1\n`,
      { mode: 0o755 },
    )
  const staged = async () => (await git(join(home, 'config'), ['diff', '--cached', '--quiet'])).code

  test('修改时提交失败、期间文件被手改：保留手改内容，撤掉本次暂存，说明没能完整撤回', async () => {
    expect((await createPrincipal(home, 'helper', INPUT, noEvidence)).ok).toBe(true)
    const before = await commits()
    failingHook('# 手工修改')
    const r = await editPrincipal(home, 'helper', { claim_minutes: 30 }, noEvidence)
    expect(r).toMatchObject({
      ok: false,
      error: { code: 'config_commit_failed', details: { outcome: 'partial' } },
    })
    expect(readFileSync(file('helper'), 'utf8')).toBe('# 手工修改\n')
    expect(await commits()).toBe(before)
    expect(await staged()).toBe(0)
  })

  test('新建时提交失败、期间文件被手改：不删手改的文件', async () => {
    const before = await commits()
    failingHook('# 手工修改')
    const r = await createPrincipal(home, 'helper', INPUT, noEvidence)
    expect(r).toMatchObject({
      ok: false,
      error: { code: 'config_commit_failed', details: { outcome: 'partial' } },
    })
    expect(readFileSync(file('helper'), 'utf8')).toBe('# 手工修改\n')
    expect(await commits()).toBe(before)
    expect(await staged()).toBe(0)
  })

  test('正向对照：没人手改时提交失败，新建删掉自己的文件、修改放回原文', async () => {
    failingHook(null)
    expect(await createPrincipal(home, 'helper', INPUT, noEvidence)).toMatchObject({
      ok: false,
      error: { code: 'config_commit_failed', details: { outcome: 'undone' } },
    })
    expect(existsSync(file('helper'))).toBe(false)
    rmSync(join(home, 'config', '.git', 'hooks', 'pre-commit'))
    expect((await createPrincipal(home, 'helper', INPUT, noEvidence)).ok).toBe(true)
    const original = readFileSync(file('helper'), 'utf8')
    failingHook(null)
    expect(await editPrincipal(home, 'helper', { claim_minutes: 30 }, noEvidence)).toMatchObject({
      ok: false,
      error: { code: 'config_commit_failed', details: { outcome: 'undone' } },
    })
    expect(readFileSync(file('helper'), 'utf8')).toBe(original)
    expect(await staged()).toBe(0)
  })

  test('仓库被别的程序锁着：什么都没暂存进去，撤回算完整', async () => {
    expect((await createPrincipal(home, 'helper', INPUT, noEvidence)).ok).toBe(true)
    const original = readFileSync(file('helper'), 'utf8')
    const lock = join(home, 'config', '.git', 'index.lock')
    writeFileSync(lock, '')
    const r = await editPrincipal(home, 'helper', { claim_minutes: 30 }, noEvidence)
    rmSync(lock)
    expect(r).toMatchObject({
      ok: false,
      error: { code: 'config_commit_failed', details: { outcome: 'undone' } },
    })
    if (!r.ok) expect(r.error.message).not.toContain('raindown doctor')
    expect(readFileSync(file('helper'), 'utf8')).toBe(original)
    expect(await staged()).toBe(0)
  })

  test('删除没记进历史：角色已经删掉，按"已生效"说', async () => {
    expect((await createPrincipal(home, 'helper', INPUT, noEvidence)).ok).toBe(true)
    failingHook(null)
    expect(await removePrincipalFile(home, 'helper')).toMatchObject({
      ok: false,
      error: { code: 'config_commit_failed', details: { outcome: 'applied' } },
    })
    expect(existsSync(file('helper'))).toBe(false)
  })
})

describe('值都没变的保存不写文件', () => {
  const INPUT = { name: '写作助手', kind: 'human' as const, workspaces: ['ws/demo'] }
  test('手写的注释、没存进历史的改动都原样留着，不多一条提交', async () => {
    expect((await createPrincipal(home, 'helper', INPUT, noEvidence)).ok).toBe(true)
    const text = `# 手写的说明\n${readFileSync(file('helper'), 'utf8').replace(
      'claim_minutes: 120',
      'claim_minutes: 45 # 改过',
    )}`
    writeFileSync(file('helper'), text)
    const status = async () =>
      (await git(join(home, 'config'), ['status', '--porcelain'])).stdout.trim()
    const before = [await commits(), await status()]
    expect(before[1]).toContain('principals/helper.yaml')
    const same = await editPrincipal(home, 'helper', { ...INPUT, claim_minutes: 45 }, noEvidence)
    expect(same).toMatchObject({ ok: true, data: { after: { claim_minutes: 45 } } })
    expect(readFileSync(file('helper'), 'utf8')).toBe(text)
    expect([await commits(), await status()]).toEqual(before)
    // 正向对照：真改了一项才写。
    expect((await editPrincipal(home, 'helper', { claim_minutes: 30 }, noEvidence)).ok).toBe(true)
    expect(await commits()).toBe((before[0] as number) + 1)
  })
})
