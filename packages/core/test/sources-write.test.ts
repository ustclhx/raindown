import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stringify } from 'yaml'
import {
  checkSourceRemovable,
  createPrincipal,
  createSource,
  editPrincipal,
  editSource,
  git,
  initRaindownHome,
  loadPrincipal,
  removeSourceFile,
  SOURCE_IDENTITY_FIXED,
  type SourceWriteChecks,
} from '../src/index.ts'

/**
 * 数据源文件的写入（add-observations-and-triage 2.1，D2）：照角色文件的写法——排他新建、临时文件改名、
 * 在 config 仓库提交、失败时恢复；跨文件检查写入名单；项目与来源登记后不能改；被规则引用的不能删。
 */

let root: string
let home: string
const cfg = () => join(home, 'config')
const file = (id: string) => join(cfg(), 'sources', `${id}.yaml`)
/**
 * 第一次签发凭据时记下的"能不能读外部内容"（证据）；不在表里的是还没签发过（null，按角色文件判）。
 * `flip` 的角色文件写着能读，证据却是不能读（手改过）。
 */
const EVIDENCE: Record<string, boolean> = { aa: false, fr: true, flip: false }
const checks: SourceWriteChecks = { readsExternal: (id) => EVIDENCE[id] ?? null }

const commits = async () =>
  Number((await git(cfg(), ['rev-list', '--count', 'HEAD'])).stdout.trim())
const head = async (id: string) => {
  const r = await git(cfg(), ['show', `HEAD:sources/${id}.yaml`])
  return r.code === 0 ? r.stdout : null
}
const disk = (id: string) => (existsSync(file(id)) ? readFileSync(file(id), 'utf8') : null)

function principal(id: string, over: Record<string, unknown> = {}) {
  mkdirSync(join(cfg(), 'principals'), { recursive: true })
  writeFileSync(
    join(cfg(), 'principals', `${id}.yaml`),
    stringify({
      name: id,
      kind: 'automated',
      owner: 'user',
      workspaces: ['ws/demo'],
      can: ['data_put', 'data_query'],
      ...over,
    }),
  )
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'raindown-sources-write-'))
  home = join(root, 'home')
  const init = await initRaindownHome(home)
  if (!init.ok) throw new Error(init.error.message)
  mkdirSync(join(cfg(), 'workspaces'), { recursive: true })
  for (const id of ['demo', 'b']) {
    writeFileSync(
      join(cfg(), 'workspaces', `${id}.yaml`),
      stringify({ id, kind: 'product', name: id, description: '测试', repos: [] }),
    )
  }
  principal('aa')
  principal('fr', { reads_external: true })
  principal('fresh', { reads_external: true })
  principal('flip', { reads_external: true })
  principal('nocap', { can: [] })
  await git(cfg(), ['add', '-A'])
  await git(cfg(), ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'fixture'])
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const FEED = { name: '外部订阅', workspace: 'ws/demo', origin: 'external' }
const SITE_LOG = { name: '站点日志', workspace: 'ws/demo', origin: 'internal' }

describe('新建', () => {
  test('建一个探测数据源：生成文件，config 仓库多一个提交，缺省值写进文件', async () => {
    const before = await commits()
    const r = await createSource(
      home,
      'site-health',
      {
        name: '官网',
        workspace: 'ws/demo',
        origin: 'internal',
        probe: { url: 'http://127.0.0.1:9100/healthz', every_minutes: 5 },
      },
      checks,
    )
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.data.probe?.every_minutes).toBe(5)
      expect(r.data.retention_days).toBe(7)
    }
    expect(await commits()).toBe(before + 1)
    const text = disk('site-health')
    expect(text).not.toBeNull()
    expect(await head('site-health')).toBe(text)
    const log = (await git(cfg(), ['log', '-1', '--format=%s'])).stdout.trim()
    expect(log).toBe('source: 新建数据源 site-health')
  })

  test('还没签发过的角色按角色文件判能不能读外部内容；有证据且与文件不一致时拒绝', async () => {
    expect((await createSource(home, 'feed', { ...FEED, writers: ['fresh'] }, checks)).ok).toBe(
      true,
    )
    const r = await createSource(home, 'feed2', { ...FEED, writers: ['flip'] }, checks)
    expect(r).toMatchObject({ ok: false, error: { code: 'invalid_data_source' } })
    if (!r.ok) {
      expect(r.error.message).toContain('与第一次签发凭据时不一样')
      const paths = (r.error.details as { problems: { path: string }[] }).problems.map(
        (p) => p.path,
      )
      expect(paths).toEqual(['writers.0'])
    }
    expect(disk('feed2')).toBeNull()
  })

  test('外部数据源配了不能读外部内容的写入者：invalid_data_source，文件与提交都不变', async () => {
    const before = await commits()
    const r = await createSource(home, 'feed', { ...FEED, writers: ['aa'] }, checks)
    expect(r).toMatchObject({ ok: false, error: { code: 'invalid_data_source' } })
    if (!r.ok) expect(r.error.message).toContain('外部数据源只能由能读外部内容的角色写入')
    expect(disk('feed')).toBeNull()
    expect(await commits()).toBe(before)
    // 反过来：能读外部内容的角色不能写内部数据源。
    const inner = await createSource(home, 'site-log', { ...SITE_LOG, writers: ['fr'] }, checks)
    expect(inner).toMatchObject({ ok: false, error: { code: 'invalid_data_source' } })
    // 写入名单里的角色不存在、没开 data_put：逐条报出。
    const bad = await createSource(
      home,
      'site-log',
      { ...SITE_LOG, writers: ['ghost', 'nocap'] },
      checks,
    )
    expect(bad).toMatchObject({ ok: false, error: { code: 'invalid_data_source' } })
    if (!bad.ok) {
      const paths = (bad.error.details as { problems: { path: string }[] }).problems.map(
        (p) => p.path,
      )
      expect(paths).toEqual(['writers.0', 'writers.1'])
    }
    expect(disk('site-log')).toBeNull()
    // 合法的写入者照常写进去。
    expect((await createSource(home, 'feed', { ...FEED, writers: ['fr'] }, checks)).ok).toBe(true)
    expect(
      (await createSource(home, 'site-log', { ...SITE_LOG, writers: ['aa'] }, checks)).ok,
    ).toBe(true)
  })

  test('项目不存在、字段不合法、标识是保留字、已经存在：invalid_data_source，不回显名字', async () => {
    const before = await commits()
    for (const [id, raw] of [
      ['feed', { ...FEED, workspace: 'ws/nowhere' }],
      ['feed', { ...FEED, retention_days: 1 }],
      ['probe', FEED],
    ] as const) {
      const r = await createSource(home, id, raw, checks)
      expect(r).toMatchObject({ ok: false, error: { code: 'invalid_data_source' } })
    }
    const secretName = `名字${Math.random().toString(36).slice(2)}`
    const r = await createSource(home, 'feed', { ...FEED, name: secretName, extra: 1 }, checks)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(JSON.stringify(r.error).includes(secretName)).toBe(false)
    expect(await commits()).toBe(before)
    expect((await createSource(home, 'feed', FEED, checks)).ok).toBe(true)
    expect(await createSource(home, 'feed', FEED, checks)).toMatchObject({
      ok: false,
      error: { code: 'invalid_data_source' },
    })
  })
})

describe('修改', () => {
  test('官方入口改项目或来源：invalid_data_source，说明请新登记，文件与提交都不变', async () => {
    expect((await createSource(home, 'feed', FEED, checks)).ok).toBe(true)
    const text = disk('feed')
    const before = await commits()
    for (const change of [{ workspace: 'ws/b' }, { origin: 'internal' }]) {
      const r = await editSource(home, 'feed', { ...FEED, ...change }, checks)
      expect(r).toMatchObject({ ok: false, error: { code: 'invalid_data_source' } })
      if (!r.ok) expect(r.error.message).toContain(SOURCE_IDENTITY_FIXED)
    }
    expect(disk('feed')).toBe(text)
    expect(await commits()).toBe(before)
    // 其他字段照常改，一次提交。
    const r = await editSource(home, 'feed', { ...FEED, retention_days: 14 }, checks)
    expect(r.ok && r.data.retention_days).toBe(14)
    expect(await commits()).toBe(before + 1)
    expect(await editSource(home, 'nowhere', FEED, checks)).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    })
  })

  test('值都没变的保存不写文件：注释、没存进历史的改动都原样留着', async () => {
    expect((await createSource(home, 'feed', FEED, checks)).ok).toBe(true)
    const text = `# 手写的说明\n${disk('feed')}`
    writeFileSync(file('feed'), text)
    const status = async () => (await git(cfg(), ['status', '--porcelain'])).stdout.trim()
    const before = [await commits(), await status()]
    expect(before[1]).toContain('sources/feed.yaml')
    expect((await editSource(home, 'feed', FEED, checks)).ok).toBe(true)
    expect(disk('feed')).toBe(text)
    expect([await commits(), await status()]).toEqual(before)
  })

  test('没提交成功、期间文件又被改了：保留改动，按没能完整撤回说', async () => {
    expect((await createSource(home, 'feed', FEED, checks)).ok).toBe(true)
    const hook = join(cfg(), '.git', 'hooks', 'pre-commit')
    writeFileSync(hook, '#!/bin/sh\necho "# 手改" >> sources/feed.yaml\nexit 1\n')
    chmodSync(hook, 0o755)
    const r = await editSource(home, 'feed', { ...FEED, retention_days: 30 }, checks)
    expect(r).toMatchObject({
      ok: false,
      error: { code: 'config_commit_failed', details: { outcome: 'partial' } },
    })
    expect(disk('feed')).toContain('# 手改')
  })

  test('写失败时原文件与 config 提交都不变（新建、修改、删除）', async () => {
    expect((await createSource(home, 'feed', FEED, checks)).ok).toBe(true)
    const text = disk('feed')
    const file = join(cfg(), 'sources', 'feed.yaml')
    chmodSync(file, 0o600)
    const before = await commits()
    const hook = join(cfg(), '.git', 'hooks', 'pre-commit')
    const saved = existsSync(hook) ? readFileSync(hook) : null
    writeFileSync(hook, '#!/bin/sh\nexit 1\n')
    chmodSync(hook, 0o755)
    try {
      expect(await editSource(home, 'feed', { ...FEED, retention_days: 30 }, checks)).toMatchObject(
        { ok: false, error: { code: 'config_commit_failed', details: { outcome: 'undone' } } },
      )
      expect(await createSource(home, 'site-log', SITE_LOG, checks)).toMatchObject({
        ok: false,
        error: { code: 'config_commit_failed', details: { outcome: 'undone' } },
      })
      expect(await removeSourceFile(home, 'feed')).toMatchObject({
        ok: false,
        error: { code: 'source_remove_failed', details: { outcome: 'undone' } },
      })
    } finally {
      if (saved) writeFileSync(hook, saved)
      else rmSync(hook)
    }
    expect(disk('feed')).toBe(text)
    // 改了没存成、删了又放回，权限都和原来一样。
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(disk('site-log')).toBeNull()
    expect(await commits()).toBe(before)
    expect((await git(cfg(), ['status', '--porcelain', '--', 'sources'])).stdout.trim()).toBe('')
  })

  test('角色文件接受 data_put、data_query：新建、修改往返不丢', async () => {
    const r = await createPrincipal(
      home,
      'rt',
      { name: '往返', kind: 'automated', workspaces: ['ws/demo'], can: ['data_put', 'data_query'] },
      () => null,
    )
    expect(r.ok).toBe(true)
    const loaded = await loadPrincipal(home, 'rt')
    expect(loaded.ok && loaded.data.can).toEqual(['data_put', 'data_query'])
    const edited = await editPrincipal(home, 'rt', { name: '改名' }, () => null)
    expect(edited.ok).toBe(true)
    const again = await loadPrincipal(home, 'rt')
    expect(again.ok && again.data.can).toEqual(['data_put', 'data_query'])
  })
})

describe('删除', () => {
  test('被规则引用：source_in_use，说明列出 角色/规则，文件仍在', async () => {
    expect(
      (
        await createSource(
          home,
          'site-health',
          {
            name: '官网',
            workspace: 'ws/demo',
            origin: 'internal',
            probe: { url: 'http://127.0.0.1:9100/healthz', every_minutes: 5 },
          },
          checks,
        )
      ).ok,
    ).toBe(true)
    // 规则的格式第 4、5 节才接受；引用检查直接读原文，手写的规则同样挡住删除。
    writeFileSync(
      join(cfg(), 'principals', 'triage-bot.yaml'),
      stringify({
        name: '分诊',
        kind: 'automated',
        owner: 'user',
        workspaces: ['ws/demo'],
        can: ['data_query'],
        automation: [{ id: 'site-down', when: { on: 'data', source: 'site-health' } }],
      }),
    )
    const r = await checkSourceRemovable(home, 'site-health')
    expect(r).toMatchObject({ ok: false, error: { code: 'source_in_use' } })
    if (!r.ok) expect(r.error.message).toContain('triage-bot/site-down')
    expect(disk('site-health')).not.toBeNull()
  })

  test('没被引用：删文件并提交；没有这个数据源 not_found', async () => {
    expect((await createSource(home, 'feed', FEED, checks)).ok).toBe(true)
    const before = await commits()
    expect((await checkSourceRemovable(home, 'feed')).ok).toBe(true)
    expect((await removeSourceFile(home, 'feed')).ok).toBe(true)
    expect(disk('feed')).toBeNull()
    expect(await head('feed')).toBeNull()
    expect(await commits()).toBe(before + 1)
    expect(await checkSourceRemovable(home, 'feed')).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    })
  })
})

test('提交失败时保留提交期间的手工修改，撤掉本次暂存', async () => {
  expect((await createSource(home, 'feed', FEED, checks)).ok).toBe(true)
  const before = await commits()
  const hook = join(cfg(), '.git', 'hooks', 'pre-commit')
  writeFileSync(hook, "#!/bin/sh\necho '# 手工修改' > sources/feed.yaml\nexit 1\n", { mode: 0o755 })
  const r = await editSource(home, 'feed', { ...FEED, retention_days: 30 }, checks)
  expect(r.ok).toBe(false)
  expect(disk('feed')).toBe('# 手工修改\n')
  expect(await commits()).toBe(before)
  expect((await git(cfg(), ['diff', '--cached', '--quiet'])).code).toBe(0)
})

test('非 UTF-8 的未提交修改不能用 HEAD 的旧内容还原，删除前先报错', async () => {
  expect((await createSource(home, 'feed', FEED, checks)).ok).toBe(true)
  const bytes = Buffer.from([0xff, 0xfe])
  writeFileSync(file('feed'), bytes)
  expect((await checkSourceRemovable(home, 'feed')).ok).toBe(false)
  expect(readFileSync(file('feed')).equals(bytes)).toBe(true)
})
