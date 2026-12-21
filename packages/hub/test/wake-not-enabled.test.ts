import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HubClient, loadPrincipal, ok, openDatabase, raindownPaths } from '@raindown/core'
import * as pickupOverdue from '../src/delivery/pickup-overdue.ts'
import { createInboxReactor, type RunningHub, runHub } from '../src/index.ts'
import * as ledgerStore from '../src/ledger/store.ts'
import {
  cleanRoots,
  commitPrincipals,
  roleHome,
  roleRecord,
  roleSecret,
  writeCredentialFile,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'
import { createdDraft, overdueDraft, T0 } from './wake-ledger-fixtures.ts'

/**
 * 叫醒"还没打开"（add-bot-access tasks.md "中间版本"）。第 1B 节建立：角色文件可以手写叫醒方式、能被读出来，
 * 但中枢不因此写任何叫醒计划、不发任何通知。
 *
 * 本文件只追加、不放宽，不改别人写的段落；3B-2 合并时按路径分开反转成"已打开"的版本。
 */

const roots: string[] = []
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  cleanRoots(roots)
})

const WS = 'ws/demo'
const AA = 2
const CC = 3

// ---------- 第 1B 节 ----------

describe('第 1B 节：生产路径不写叫醒计划、不发通知', () => {
  test('手写了叫醒方式的角色：本人命令行建单、本人失败后重试、本人放回、真实试单开始，账本里没有 wake_plan，接收端零请求', async () => {
    // 测试接收端：地址方式的角色 aa 指向它；命令方式的角色 cc 运行时会留下标记文件。
    let received = 0
    const receiver = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => {
        received++
        return new Response('ok')
      },
    })
    cleanups.push(() => receiver.stop(true))
    const scratch = mkdtempSync(join(tmpdir(), 'raindown-wake-off-'))
    roots.push(scratch)
    const marker = join(scratch, 'woken')
    const command = ['/usr/bin/touch', marker]

    // 正向对照：接收端确实会计数，命令确实会留下标记。
    await fetch(`http://127.0.0.1:${receiver.port}/wake`, { method: 'POST' })
    expect(received).toBe(1)
    received = 0
    expect(spawnSync(command[0] as string, command.slice(1)).status).toBe(0)
    expect(existsSync(marker)).toBe(true)
    rmSync(marker)

    const home = await roleHome(roots, 'raindown-wake-off-')
    writePrincipal(home, 'aa', {
      name: '地址叫醒',
      kind: 'automated',
      workspaces: [WS],
      wake: { url: `http://127.0.0.1:${receiver.port}/wake`, pickup_minutes: 1 },
    })
    writePrincipal(home, 'cc', {
      name: '命令叫醒',
      kind: 'automated',
      workspaces: [WS],
      wake: { command, pickup_minutes: 1 },
    })
    commitPrincipals(home)
    writeRegistry(home, [roleRecord(AA, 'aa', 'automated'), roleRecord(CC, 'cc', 'automated')])
    for (const n of [AA, CC]) writeCredentialFile(home, n)
    // 手写的叫醒方式能被读出来：失败原因不会是"文件不合法、角色没生效"。
    for (const id of ['aa', 'cc']) {
      const loaded = await loadPrincipal(home, id)
      expect(loaded.ok && loaded.data.wake !== undefined).toBe(true)
    }

    const started = await runHub({
      home,
      port: 0,
      logger: { info() {}, warn() {} },
      secrets: { watch: false },
      inbox: { watch: false },
    })
    if (!started.ok) throw new Error(started.error.message)
    const hub: RunningHub = started.data
    cleanups.push(() => hub.stop())
    const userToken = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
    // 命令行用的同一个客户端（本人令牌、身份 user）。
    const cli = new HubClient({
      home,
      actor: 'user',
      token: userToken,
      fetch: (req) => fetch(new Request(req.url.replace(/^https?:\/\/[^/]+/, hub.url), req)),
    })
    const post = async (path: string, token: string, body: unknown) => {
      const res = await fetch(`${hub.url}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const text = await res.text()
      if (!res.ok) throw new Error(`${path} ${res.status}`)
      // biome-ignore lint/suspicious/noExplicitAny: 测试里读任意响应
      return (JSON.parse(text) as any).data
    }

    // 本人命令行建单：分别指给两个收通知的角色。
    const created = []
    for (const assignee of ['aa', 'cc']) {
      const r = await cli.request('delivery-tasks-create', {
        workspace: WS,
        goal: `指给 ${assignee} 的任务`,
        assignee,
      })
      if (!r.ok) throw new Error(r.error.code)
      created.push(r.data.task.id)
    }
    const [t1] = created as [string, string]

    // 本人失败后重试：aa 领取、报失败，本人重试回到待领。
    const claim1 = (await post(`/v1/tasks/${t1}/claim`, roleSecret(AA), {})).claim.claim_id
    await post(`/v1/tasks/${t1}/report`, roleSecret(AA), {
      claim_id: claim1,
      status: 'failed',
      summary: '做不了',
      reason: '缺权限',
    })
    const retried = await cli.request('tasks-retry', { reason: '权限开好了' }, t1)
    expect(retried.ok && retried.data.task.status).toBe('queued')

    // 本人放回：aa 再领，本人放回待领。
    const claim2 = (await post(`/v1/tasks/${t1}/claim`, roleSecret(AA), {})).claim.claim_id
    const released = await post(`/v1/tasks/${t1}/handoff`, userToken, {
      mode: 'release',
      seen_claim_id: claim2,
      stop_confirmed: true,
    })
    expect(released.task.status).toBe('queued')

    // 真实试单开始（主任务指给 aa）。
    const trial = await post('/v1/roles/aa/trials', userToken, {})
    expect(typeof trial.run_id).toBe('string')

    // 最后一次往返之后再看：账本、接收端与标记。
    const status = await cli.status()
    expect(status.ok).toBe(true)

    const db = await openDatabase(raindownPaths(home).ledgerDb)
    const rows = db.prepare('SELECT type, payload_json FROM events ORDER BY seq').all() as {
      type: string
      payload_json: string
    }[]
    db.close()
    const count = (type: string, mode?: string) =>
      rows.filter(
        (r) => r.type === type && (mode === undefined || JSON.parse(r.payload_json).mode === mode),
      ).length
    // 每条路径都真的走到了：两张普通任务加试单的主任务与对照任务、一次重试、一次放回。
    expect(count('task.created')).toBe(4)
    expect(count('task.requeued')).toBe(1)
    expect(count('task.handed_off', 'release')).toBe(1)
    const withPlan = rows.filter((r) => 'wake_plan' in JSON.parse(r.payload_json)).length
    expect(withPlan).toBe(0)
    expect(received).toBe(0)
    expect(existsSync(marker)).toBe(false)
  })
})

// ---------- 第 1C 节 ----------

describe('第 1C 节：写事务入口与没人来领没有接上生产路径', () => {
  test('带计划、已经到期的夹具账本：真实启动、本人建单与重试与放回、推进几个清扫周期后，写事务入口零调用、没有 task.pickup_overdue、接收端零请求；正向对照：同一份夹具直接经入口写得进一条', async () => {
    let received = 0
    const receiver = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => {
        received++
        return new Response('ok')
      },
    })
    cleanups.push(() => receiver.stop(true))
    await fetch(`http://127.0.0.1:${receiver.port}/wake`, { method: 'POST' })
    expect(received).toBe(1)
    received = 0

    const home = await roleHome(roots, 'raindown-wake-off-1c-')
    writePrincipal(home, 'aa', {
      name: '地址叫醒',
      kind: 'automated',
      workspaces: [WS],
      wake: { url: `http://127.0.0.1:${receiver.port}/wake`, pickup_minutes: 1 },
    })
    commitPrincipals(home)
    writeRegistry(home, [roleRecord(AA, 'aa', 'automated')])
    writeCredentialFile(home, AA)

    // 夹具：一张指给 aa、带 1 分钟计划的任务，入队在启动前 10 分钟，早已到期。
    const paths = raindownPaths(home)
    mkdirSync(paths.state, { recursive: true })
    const fixture = await ledgerStore.openLedger(paths.ledgerDb, { now: () => T0 })
    const queued = fixture.append(
      createdDraft('t-due', { ws: WS, assignee: 'aa', plan: { role: 'aa', pickup_minutes: 1 } }),
      { actor: 'user', at: T0 },
    )
    if (!queued.ok) throw new Error(queued.error.message)
    const copy = join(mkdtempSync(join(tmpdir(), 'raindown-wake-off-1c-copy-')), 'ledger.db')
    roots.push(join(copy, '..'))
    fixture.backupTo(copy)
    fixture.close()

    // 数中枢打开的账本上写事务入口的调用次数。
    let snapshotCalls = 0
    let opened = 0
    const original = ledgerStore.openLedger
    const spy = spyOn(ledgerStore, 'openLedger').mockImplementation(async (...args) => {
      const store = await original(...args)
      opened++
      const inner = store.withTaskSnapshot.bind(store)
      store.withTaskSnapshot = ((...a: Parameters<typeof inner>) => {
        snapshotCalls++
        return inner(...a)
      }) as typeof store.withTaskSnapshot
      return store
    })
    cleanups.push(() => spy.mockRestore())

    const clock = new FakeClock(T0 + 10 * 60_000)
    const started = await runHub({
      home,
      port: 0,
      clock,
      logger: { info() {}, warn() {} },
      secrets: { watch: false },
      inbox: { watch: false },
    })
    if (!started.ok) throw new Error(started.error.message)
    const hub: RunningHub = started.data
    cleanups.push(() => hub.stop())
    expect(opened).toBeGreaterThan(0)
    const userToken = readFileSync(paths.hubToken, 'utf8').trim()
    const cli = new HubClient({
      home,
      actor: 'user',
      token: userToken,
      fetch: (req) => fetch(new Request(req.url.replace(/^https?:\/\/[^/]+/, hub.url), req)),
    })
    const post = async (path: string, token: string, body: unknown) => {
      const res = await fetch(`${hub.url}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const text = await res.text()
      if (!res.ok) throw new Error(`${path} ${res.status}`)
      // biome-ignore lint/suspicious/noExplicitAny: 测试里读任意响应
      return (JSON.parse(text) as any).data
    }

    // 本人建单、aa 领取后报失败、本人重试、aa 再领、本人放回。
    const made = await cli.request('delivery-tasks-create', {
      workspace: WS,
      goal: '指给 aa',
      assignee: 'aa',
    })
    if (!made.ok) throw new Error(made.error.code)
    const id = made.data.task.id
    const c1 = (await post(`/v1/tasks/${id}/claim`, roleSecret(AA), {})).claim.claim_id
    await post(`/v1/tasks/${id}/report`, roleSecret(AA), {
      claim_id: c1,
      status: 'failed',
      summary: '做不了',
      reason: '缺权限',
    })
    const retried = await cli.request('tasks-retry', {}, id)
    expect(retried.ok).toBe(true)
    const c2 = (await post(`/v1/tasks/${id}/claim`, roleSecret(AA), {})).claim.claim_id
    const released = await post(`/v1/tasks/${id}/handoff`, userToken, {
      mode: 'release',
      seen_claim_id: c2,
      stop_confirmed: true,
    })
    expect(released.task.status).toBe('queued')

    // 推进五个清扫周期（每 30 秒一次），再做一次往返。
    await clock.advance(5 * 30_000)
    expect((await cli.status()).ok).toBe(true)
    await hub.stop()

    const db = await openDatabase(paths.ledgerDb)
    const rows = db.prepare('SELECT seq, type, payload_json FROM events ORDER BY seq').all() as {
      seq: number
      type: string
      payload_json: string
    }[]
    db.close()
    expect(rows.filter((r) => r.type === 'task.created').length).toBe(2)
    expect(rows.filter((r) => r.type === 'task.requeued').length).toBe(1)
    expect(rows.filter((r) => r.type === 'task.pickup_overdue').length).toBe(0)
    // 账本里唯一的计划是夹具写的那条。
    const planned = rows.filter((r) => 'wake_plan' in JSON.parse(r.payload_json))
    expect(planned.map((r) => r.seq)).toEqual([queued.data.seq])
    expect(snapshotCalls).toBe(0)
    expect(received).toBe(0)

    // 正向对照：同一份夹具（启动前的副本）直接经入口写得进一条，入口的计数也数得到。
    const direct = await ledgerStore.openLedger(copy, { now: () => T0 + 10 * 60_000 })
    const wrote = direct.withTaskSnapshot('t-due', (snap, tx) => {
      const q = snap.last_queued
      if (!q) return ok(0)
      return ok(tx.append([overdueDraft('t-due', q.seq, 'aa', WS)], { actor: 'hub' }).length)
    })
    direct.close()
    expect(wrote.ok && wrote.data).toBe(1)
    expect(snapshotCalls).toBe(1)
  })
})

// ---------- 第 3A 节 ----------

/**
 * 引用发送器模块的路径字面量：单引号、双引号、反引号里以 `wake/sender`、`wake/http`、`wake/command`
 * （可带 `.ts`）结尾的写法，静态导入、再导出、动态导入都算。
 *
 * 它只是按文本查路径字面量，不是依赖图检查：查不到经别名、拼接出来的路径、经其他模块转手的再导出，
 * 也查不到不在 `packages/<包>/src` 下的文件。3B-2 接线时本段随"已打开"的反转一并移除。
 */
const SENDER_IMPORT = /['"`][^'"`]*\bwake\/(?:sender|http|command)(?:\.ts)?['"`]/

/** 目录下全部 .ts / .tsx 文件。 */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.tsx?$/.test(f))
    .map((f) => join(dir, f))
}

describe('第 3A 节：发送器还没有接线', () => {
  test('生产代码里除了发送器自己的目录，没有任何地方用路径字面量引用它', () => {
    const packages = join(import.meta.dir, '..', '..')
    const own = join(packages, 'hub', 'src', 'wake')
    const production = readdirSync(packages).flatMap((p) => {
      const src = join(packages, p, 'src')
      return existsSync(src) ? sourceFiles(src) : []
    })
    expect(production.length).toBeGreaterThan(100)
    const wired = production.filter(
      (f) => !f.startsWith(`${own}/`) && SENDER_IMPORT.test(readFileSync(f, 'utf8')),
    )
    expect(wired).toEqual([])
    // 正向对照一：测试里的真实引用能被识别。
    const tests = sourceFiles(join(packages, 'hub', 'test')).filter((f) =>
      SENDER_IMPORT.test(readFileSync(f, 'utf8')),
    )
    expect(tests.some((f) => f.endsWith('wake-sender.test.ts'))).toBe(true)
  })

  test('故意违规的样本：三种引号、再导出、动态导入都被识别；别名写法识别不了（如实记下）', () => {
    const violations = [
      "import { createWakeSender } from '../wake/sender.ts'",
      'import { postWake } from "./wake/http"',
      'const m = await import(`../../hub/src/wake/command.ts`)',
      "export { createWakeSender } from '../wake/sender'",
    ]
    expect(violations.map((v) => SENDER_IMPORT.test(v))).toEqual([true, true, true, true])
    const notCovered = [
      "import { createWakeSender } from '@hub/wake'",
      "const m = await import('../wake/' + 'sender.ts')",
    ]
    expect(notCovered.map((v) => SENDER_IMPORT.test(v))).toEqual([false, false])
  })
})

// ---------- 第 4 节 ----------

describe('第 4 节：没人来领的检查函数没有接进定时', () => {
  test('生产代码里除了定义它的文件，没有任何地方引用 sweepPickupOverdue（3B-2 接进清扫时反转）', () => {
    const repo = join(import.meta.dir, '..', '..', '..')
    const defined = 'packages/hub/src/delivery/pickup-overdue.ts'
    const files: string[] = []
    for (const file of new Bun.Glob('packages/*/src/**/*.{ts,tsx}').scanSync({ cwd: repo })) {
      const rel = file.split('\\').join('/')
      if (readFileSync(join(repo, rel), 'utf8').includes('sweepPickupOverdue')) files.push(rel)
    }
    // 正向对照：搜得到定义它的文件（证明搜索本身有效）；除此之外没有别的生产文件。
    expect(files).toContain(defined)
    expect(files.filter((f) => f !== defined)).toEqual([])
  })

  test('带计划、已经到期的夹具账本：真实启动并推进几个清扫周期，检查函数零调用、没有 task.pickup_overdue、收件箱没有没人来领的条目；正向对照：同一份夹具直接调用检查函数写出一条、反应器开出一条', async () => {
    const home = await roleHome(roots, 'raindown-wake-off-4-')
    writePrincipal(home, 'aa', {
      name: '地址叫醒',
      kind: 'automated',
      workspaces: [WS],
      wake: { url: 'http://127.0.0.1:9/wake', pickup_minutes: 1 },
    })
    commitPrincipals(home)
    writeRegistry(home, [roleRecord(AA, 'aa', 'automated')])

    // 夹具：一张指给 aa、带 1 分钟计划的任务，入队在启动前 10 分钟，早已到期。
    const paths = raindownPaths(home)
    mkdirSync(paths.state, { recursive: true })
    const fixture = await ledgerStore.openLedger(paths.ledgerDb, { now: () => T0 })
    const queued = fixture.append(
      createdDraft('t-due', { ws: WS, assignee: 'aa', plan: { role: 'aa', pickup_minutes: 1 } }),
      { actor: 'user', at: T0 },
    )
    if (!queued.ok) throw new Error(queued.error.message)
    const copy = join(mkdtempSync(join(tmpdir(), 'raindown-wake-off-4-copy-')), 'ledger.db')
    roots.push(join(copy, '..'))
    fixture.backupTo(copy)
    fixture.close()

    // 数检查函数的调用次数（生产代码若经模块导出调用它，这里都数得到）。
    let sweeps = 0
    const original = pickupOverdue.sweepPickupOverdue
    const spy = spyOn(pickupOverdue, 'sweepPickupOverdue').mockImplementation((...args) => {
      sweeps++
      return original(...args)
    })
    cleanups.push(() => spy.mockRestore())

    const clock = new FakeClock(T0 + 10 * 60_000)
    const started = await runHub({
      home,
      port: 0,
      clock,
      logger: { info() {}, warn() {} },
      secrets: { watch: false },
      inbox: { watch: false },
    })
    if (!started.ok) throw new Error(started.error.message)
    const hub: RunningHub = started.data
    cleanups.push(() => hub.stop())
    const userToken = readFileSync(paths.hubToken, 'utf8').trim()
    const cli = new HubClient({
      home,
      actor: 'user',
      token: userToken,
      fetch: (req) => fetch(new Request(req.url.replace(/^https?:\/\/[^/]+/, hub.url), req)),
    })
    // 推进五个清扫周期（每 30 秒一次），再做一次往返。
    await clock.advance(5 * 30_000)
    expect((await cli.status()).ok).toBe(true)
    const listed = await cli.request('inbox-list', {})
    expect(listed.ok).toBe(true)
    const items = listed.ok ? (listed.data as { items: { source: string }[] }).items : []
    expect(items.filter((i) => i.source === 'pick')).toEqual([])
    await hub.stop()

    const db = await openDatabase(paths.ledgerDb)
    const types = (
      db.prepare('SELECT type FROM events ORDER BY seq').all() as { type: string }[]
    ).map((r) => r.type)
    db.close()
    expect(types).toContain('task.created')
    expect(types.filter((t) => t === 'task.pickup_overdue')).toEqual([])
    expect(sweeps).toBe(0)

    // 正向对照：同一份夹具（启动前的副本）直接调用检查函数写出一条，计数也数得到；反应器为它开出一条。
    const direct = await ledgerStore.openLedger(copy, { now: () => T0 + 10 * 60_000 })
    const reactor = createInboxReactor({ ledger: direct })
    reactor.start()
    expect(pickupOverdue.sweepPickupOverdue(direct)).toBe(1)
    await reactor.idle()
    expect(sweeps).toBe(1)
    const written = direct.taskEvents('t-due').filter((e) => e.type === 'task.pickup_overdue')
    expect(written.map((e) => e.payload)).toEqual([{ queued_seq: queued.data.seq, role: 'aa' }])
    expect(direct.listInboxItems({ source: 'pick', limit: 10 }).map((i) => i.id)).toEqual([
      `pick.${written[0]?.seq}`,
    ])
    reactor.stop()
    direct.close()
  })
})
