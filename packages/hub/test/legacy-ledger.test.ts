import { afterEach, expect, test } from 'bun:test'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  findLegacyLedgerFiles,
  initRaindownHome,
  LEDGER_INCOMPATIBLE,
  openDatabase,
  raindownPaths,
} from '@raindown/core'
import { acquireHubLock, hubTokensPath, openLedger, type RunningHub, runHub } from '../src/index.ts'

/**
 * 旧账本保护（add-delivery-tasks D10；task-ledger「用旧数据目录启动」）：本版本的账本叫 `state/ledger.db`；
 * `state/` 下有旧名字（`raindown.db`、`flow.db` 及其附属文件）的条目时只按文件名拒绝启动，
 * 不打开这些文件，`state/` 逐文件逐字节不变、不生成令牌、锁释放；空目录与本版本数据目录照常启动。
 */

const roots: string[] = []
let hub: RunningHub | undefined
afterEach(async () => {
  await hub?.stop()
  hub = undefined
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

async function setupHome(): Promise<string> {
  const home = join(tempDir('raindown-legacy-ledger-'), 'home')
  const init = await initRaindownHome(home)
  if (!init.ok) throw new Error(init.error.message)
  // 预置今天与明天的备份：启动时不补做备份。
  const backups = raindownPaths(home).backups
  mkdirSync(backups, { recursive: true })
  for (const offset of [0, 1]) {
    const d = new Date(Date.now() + offset * 86_400_000)
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    writeFileSync(join(backups, `raindown-${day}.db`), '')
  }
  mkdirSync(raindownPaths(home).state, { recursive: true })
  return home
}

const OLD_CONTRACT = { goal: '旧任务', workspace: 'ws/global', role: 'developer', executor: 'fake' }

/** 旧版本的账本：`tasks` 表没有 `kind` 列，`task.created` 的合同也没有 `kind`。 */
async function writeOldLedger(path: string) {
  const db = await openDatabase(path, { wal: false })
  db.exec(`
    CREATE TABLE events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, type TEXT NOT NULL,
      workspace TEXT, task_id TEXT, actor TEXT NOT NULL, payload_json TEXT NOT NULL
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, workspace TEXT NOT NULL, status TEXT NOT NULL,
      contract_json TEXT NOT NULL, created_seq INTEGER NOT NULL
    );
  `)
  db.prepare(
    "INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES ('2026-10-24T00:00:00.000Z', 'task.created', 'ws/global', 't_old', 'user', ?)",
  ).run(JSON.stringify({ contract: OLD_CONTRACT }))
  db.close()
}

/** 目录树的逐条快照：文件记内容，链接记指向（不跟随），目录递归。 */
function snapshotTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string, prefix: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name)
      const st = lstatSync(p)
      if (st.isSymbolicLink()) out[prefix + name] = `link:${readlinkSync(p)}`
      else if (st.isDirectory()) walk(p, `${prefix}${name}/`)
      else out[prefix + name] = `file:${readFileSync(p).toString('base64')}`
    }
  }
  walk(dir, '')
  return out
}

const start = (home: string) =>
  runHub({ home, port: 0, logger: { info() {}, warn() {} }, secrets: { watch: false } })

type Setup = (state: string) => Promise<{ files: string[]; outside?: string }>

const cases: [string, Setup][] = [
  [
    '真实的旧 raindown.db',
    async (s) => {
      await writeOldLedger(join(s, 'raindown.db'))
      return { files: ['raindown.db'] }
    },
  ],
  [
    '零字节的 raindown.db',
    async (s) => {
      writeFileSync(join(s, 'raindown.db'), '')
      return { files: ['raindown.db'] }
    },
  ],
  [
    '只剩 raindown.db-wal',
    async (s) => {
      writeFileSync(join(s, 'raindown.db-wal'), Buffer.alloc(4096, 1))
      return { files: ['raindown.db-wal'] }
    },
  ],
  [
    '只剩 raindown.db-journal',
    async (s) => {
      writeFileSync(join(s, 'raindown.db-journal'), Buffer.alloc(512, 2))
      return { files: ['raindown.db-journal'] }
    },
  ],
  [
    'raindown.db 是指向别处旧库的符号链接',
    async (s) => {
      const outside = tempDir('raindown-legacy-target-')
      await writeOldLedger(join(outside, 'old.db'))
      symlinkSync(join(outside, 'old.db'), join(s, 'raindown.db'))
      return { files: ['raindown.db'], outside }
    },
  ],
  [
    '悬空的符号链接',
    async (s) => {
      symlinkSync(join(s, 'nowhere', 'old.db'), join(s, 'raindown.db'))
      return { files: ['raindown.db'] }
    },
  ],
  [
    '只有 flow.db',
    async (s) => {
      await writeOldLedger(join(s, 'flow.db'))
      return { files: ['flow.db'] }
    },
  ],
  [
    'ledger.db 和 raindown.db 同时存在',
    async (s) => {
      const store = await openLedger(join(s, 'ledger.db'))
      store.close()
      await writeOldLedger(join(s, 'raindown.db'))
      return { files: ['raindown.db'] }
    },
  ],
]

test.each(cases)(
  '%s → 拒绝启动，state/ 逐文件逐字节不变，令牌不新建，锁已释放',
  async (_name, setup) => {
    const home = await setupHome()
    const paths = raindownPaths(home)
    const { files, outside } = await setup(paths.state)
    // 单实例锁文件按约定先于检查建立：先取一次锁让它事先存在，之后整个 state/ 必须逐字节不变。
    const warm = await acquireHubLock(home)
    if (!warm.ok) throw new Error(warm.error.message)
    await warm.data.release()
    expect(await findLegacyLedgerFiles(paths.state)).toEqual(files)
    const before = snapshotTree(paths.state)
    const outsideBefore = outside ? snapshotTree(outside) : undefined
    const ledgerBefore = existsSync(paths.ledgerDb)

    const started = await start(home)
    expect(started).toMatchObject({ ok: false, error: { code: LEDGER_INCOMPATIBLE } })
    if (started.ok) throw new Error('应该拒绝启动')
    expect(started.error.message).toContain('RAINDOWN_HOME')
    expect(started.error.message).toContain('旧文件原样保留')
    for (const f of files) expect(started.error.message).toContain(f)

    // state/ 没有任何新增或改动：没有新建 ledger.db、令牌文件、-shm。
    expect(snapshotTree(paths.state)).toEqual(before)
    expect(existsSync(paths.ledgerDb)).toBe(ledgerBefore)
    expect(existsSync(paths.hubToken)).toBe(false)
    expect(existsSync(hubTokensPath(home))).toBe(false)
    if (outside) expect(snapshotTree(outside)).toEqual(outsideBefore as Record<string, string>)

    // 锁已释放：可以再次取得。
    const lock = await acquireHubLock(home)
    if (!lock.ok) throw new Error(lock.error.message)
    await lock.data.release()
  },
)

test('数据目录里还没有 state/：文件名检查返回空列表，不建目录', async () => {
  const dir = join(tempDir('raindown-legacy-none-'), 'state')
  expect(await findLegacyLedgerFiles(dir)).toEqual([])
  expect(existsSync(dir)).toBe(false)
})

test('空数据目录：正常启动并建出 ledger.db，新建任务为托管任务，重启成功', async () => {
  const home = await setupHome()
  const paths = raindownPaths(home)
  expect(paths.ledgerDb).toBe(join(paths.state, 'ledger.db'))
  expect(existsSync(paths.ledgerDb)).toBe(false)

  const first = await start(home)
  if (!first.ok) throw new Error(first.error.message)
  hub = first.data
  expect(existsSync(paths.ledgerDb)).toBe(true)
  const token = readFileSync(paths.hubToken, 'utf8').trim()
  const created = await fetch(`${hub.url}/v1/tasks`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      goal: '本版本任务',
      workspace: 'ws/global',
      role: 'dev',
      executor: 'fake',
    }),
  })
  const body = (await created.json()) as { ok: boolean; data?: { task: { contract: unknown } } }
  expect(body.ok).toBe(true)
  expect(body.data?.task.contract).toMatchObject({ kind: 'managed', executor: 'fake' })
  await hub.stop()
  hub = undefined
  expect(await findLegacyLedgerFiles(paths.state)).toEqual([])

  const again = await start(home)
  if (!again.ok) throw new Error(again.error.message)
  hub = again.data
})

test('用 WAL 模式写过的 ledger.db 只复制主文件到新目录：正常启动', async () => {
  const src = join(tempDir('raindown-legacy-src-'), 'ledger.db')
  const store = await openLedger(src)
  store.close()
  const db = await openDatabase(src)
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  db.close()
  const home = await setupHome()
  const paths = raindownPaths(home)
  copyFileSync(src, paths.ledgerDb)
  expect(existsSync(`${paths.ledgerDb}-wal`)).toBe(false)
  expect(existsSync(`${paths.ledgerDb}-shm`)).toBe(false)

  const started = await start(home)
  if (!started.ok) throw new Error(started.error.message)
  hub = started.data
})
