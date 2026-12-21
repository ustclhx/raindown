import { afterEach, expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import { join, sep } from 'node:path'
import { loadPrincipal, raindownPaths } from '@raindown/core'
import { openLedger, type RunningHub, runHub } from '../src/index.ts'
import type { EventInput, LedgerStore, ProjectionSnapshot } from '../src/ledger/store.ts'
import { must } from './ledger-helpers.ts'
import {
  cleanRoots,
  commitPrincipals,
  principalPath,
  roleHome,
  roleRecord,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'
import {
  createdDraft,
  minutes,
  overdueDraft,
  releaseDraft,
  roleClaimDraft,
  T0,
} from './wake-ledger-fixtures.ts'

/**
 * 重放上界专测（add-bot-access 1C.5；task-ledger "重放只看之前的事件"，D13）：同一张任务经历
 * 入队 → 超时 → 领取 → 放回 → 再超时 → 再领取，然后删掉角色文件，重建投影两次。
 *
 * 重建时整张事件表已经在库里，若按"任务的最近入队"去查，第一条超时会看到之后的放回而校验失败；
 * 所以每一步之后各留一份账本副本，逐份重建两次与那一步运行时的投影比较，最后在真实中枢上重建两次。
 * 重建期间数角色文件的读取（文件系统调用里落在 principals 目录下的）和测试接收端收到的请求，都应为 0；
 * 两个计数器各有能数到非零的正向对照。
 */

const roots: string[] = []
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  cleanRoots(roots)
})

const AA = 2

test('同一任务两轮超时、中间领取放回；删掉角色文件后重建两次：每一步的投影与运行时相同，角色文件读取与发送都是 0', async () => {
  // 测试接收端：aa 的叫醒地址指向它。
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

  const home = await roleHome(roots, 'raindown-overdue-replay-')
  writePrincipal(home, 'aa', {
    name: '地址叫醒',
    kind: 'automated',
    workspaces: ['ws/demo'],
    wake: { url: `http://127.0.0.1:${receiver.port}/wake`, pickup_minutes: 1 },
  })
  commitPrincipals(home)
  writeRegistry(home, [roleRecord(AA, 'aa', 'automated')])
  expect((await loadPrincipal(home, 'aa')).ok).toBe(true)

  // 运行时：每一步写入后记下投影，并留一份账本副本。
  const paths = raindownPaths(home)
  fs.mkdirSync(paths.state, { recursive: true })
  const copies = fs.mkdtempSync(join(paths.state, 'steps-'))
  const store: LedgerStore = await openLedger(paths.ledgerDb, { now: () => T0 })
  const steps: { label: string; snapshot: ProjectionSnapshot; copy: string }[] = []
  const id = 't-replay'
  const step = (label: string, draft: EventInput, actor: string, at: number) => {
    const event = must(store.append(draft, { actor, at }))
    const copy = join(copies, `${steps.length}.db`)
    store.backupTo(copy)
    steps.push({ label, snapshot: store.snapshot({ includeSoft: false }), copy })
    return event.seq
  }
  const plan = { role: 'aa', pickup_minutes: 1 }
  const q1 = step('入队', createdDraft(id, { assignee: 'aa', plan }), 'user', T0)
  step('超时', overdueDraft(id, q1, 'aa'), 'hub', T0 + minutes(1))
  step('领取', roleClaimDraft(id, 'aa', 1, T0 + minutes(90)), 'role:aa', T0 + minutes(2))
  const q2 = step('放回', releaseDraft(id, 'aa', 1, plan), 'user', T0 + minutes(3))
  step('再超时', overdueDraft(id, q2, 'aa'), 'hub', T0 + minutes(4))
  step('再领取', roleClaimDraft(id, 'aa', 2, T0 + minutes(90)), 'role:aa', T0 + minutes(5))
  const final = store.snapshot({ includeSoft: false })
  const types = store.taskEvents(id).map((e) => e.type)
  expect(types).toEqual([
    'task.created',
    'task.pickup_overdue',
    'task.claimed',
    'task.handed_off',
    'task.pickup_overdue',
    'task.claimed',
  ])
  // 两轮的记号都写过，最终被领取清空。
  const marks = steps.map((s) => s.snapshot.tasks.find((r) => r.id === id)?.pickup_overdue_seq)
  expect(marks).toEqual([null, q1 + 1, null, null, q2 + 1, null])
  store.close()

  // 删掉角色文件（像经命令删的一样提交）。
  fs.rmSync(principalPath(home, 'aa'))
  execFileSync('git', ['-C', paths.config, 'add', '-A', '--', 'principals'])
  execFileSync('git', [
    '-C',
    paths.config,
    '-c',
    'user.name=fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-q',
    '-m',
    'fixture: 删掉角色文件',
  ])

  // 角色文件读取计数：文件系统调用的路径落在 principals 目录下的都算。
  const principalsDir = `${sep}principals`
  let reads = 0
  const touches = (arg: unknown) => typeof arg === 'string' && arg.includes(principalsDir)
  const count = <K extends keyof typeof fs>(name: K, original: (...args: never[]) => unknown) => {
    const spy = spyOn(fs, name).mockImplementation(((...args: never[]) => {
      if (touches(args[0])) reads++
      return original(...args)
    }) as never)
    cleanups.push(() => spy.mockRestore())
  }
  count('openSync', fs.openSync)
  count('readFileSync', fs.readFileSync)
  count('readdirSync', fs.readdirSync)
  count('statSync', fs.statSync)
  count('lstatSync', fs.lstatSync)
  count('existsSync', fs.existsSync)
  // 正向对照：读一次角色（文件已删，仍会去读）计数器能数到；接收端也能数到。
  await loadPrincipal(home, 'aa')
  expect(reads).toBeGreaterThan(0)
  await fetch(`http://127.0.0.1:${receiver.port}/wake`, { method: 'POST' })
  expect(received).toBe(1)
  reads = 0
  received = 0

  // 每一步的副本各重建两次：每条中间事件都按自己之前的事件通过校验，投影与那一步运行时相同。
  for (const s of steps) {
    const replayed = await openLedger(s.copy, { now: () => T0 + minutes(10) })
    for (let i = 0; i < 2; i++) {
      const r = replayed.rebuild()
      expect([s.label, r.ok]).toEqual([s.label, true])
      expect(replayed.snapshot({ includeSoft: false })).toEqual(s.snapshot)
    }
    replayed.close()
  }
  expect(reads).toBe(0)
  expect(received).toBe(0)

  // 真实中枢：启动后经接口重建两次。
  const started = await runHub({
    home,
    port: 0,
    clock: new FakeClock(T0 + minutes(10)),
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
    inbox: { watch: false },
  })
  if (!started.ok) throw new Error(started.error.message)
  const hub: RunningHub = started.data
  cleanups.push(() => hub.stop())
  const userToken = fs.readFileSync(paths.hubToken, 'utf8').trim()
  const call = (path: string, body?: unknown) =>
    fetch(`${hub.url}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  reads = 0
  received = 0
  for (let i = 0; i < 2; i++) {
    const res = await call('/v1/hub/rebuild', {})
    expect(res.status).toBe(200)
    await res.text()
  }
  expect(reads).toBe(0)
  // 最后一次往返之后接收端仍为 0。
  const shown = await call(`/v1/tasks/${id}`)
  expect(shown.status).toBe(200)
  const task = ((await shown.json()) as { data: { task: { status: string } } }).data.task
  expect(task.status).toBe('running')
  expect(received).toBe(0)
  // 正向对照：中枢读角色时这个计数器数得到（证明上面的 0 不是因为看不见中枢的读取）。
  await (await call('/v1/roles/aa')).text()
  expect(reads).toBeGreaterThan(0)
  await hub.stop()

  // 中枢重建后的投影（任务与领取）与运行时最终的相同。
  const after = await openLedger(paths.ledgerDb, { now: () => T0 + minutes(10) })
  const snap = after.snapshot({ includeSoft: false })
  after.close()
  expect(snap.tasks).toEqual(final.tasks)
  expect(snap.task_claims).toEqual(final.task_claims)
}, 30_000)
