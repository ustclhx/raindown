import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { type createWakeService, WAKE_REVIEW_DELAY_MS } from '../src/wake/service.ts'
import { submitDrafts, write } from './connect-ledger-fixtures.ts'
import { cleanRoots } from './roles-fixtures.ts'
import { createdDraft, minutes, roleClaimDraft, T0 } from './wake-ledger-fixtures.ts'
import { type Reply, type RoundRole, roundRig } from './wake-round-fixtures.ts'

/**
 * 任务补发的随机操作（add-conversation 3.13）：真实账本、真实的通知服务、本机接收端。一个 bot，几张合在一次通知里，
 * 名额随机变多变少，中途来新任务、自己领走和交掉，接收端随机 503，密钥时有时无，没来领的提醒使用者。每走一步核对：
 *
 * 1. 接收端收到的同一个编号最多三次；
 * 2. 补发不早于名额空出 60 秒；
 * 3. 同一张任务不换编号再叫；
 * 4. 接收端从不出错时没有补发，每个编号恰好一次。
 *
 * 时间都是 5 秒的整数倍，每 5 秒看一次，所以收到的时刻是准的。失败时按种子重放。
 */

const SEEDS = 24
const STEPS = 45
const TICK = 5000

const roots: string[] = []
afterAll(() => cleanRoots(roots))

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const SRC = resolve(import.meta.dir, '../src/wake')

/** 改掉发送器里的一句，和通知服务一起写到临时目录再读进来；别的都用原来的文件。 */
async function brokenService(from: string, to: string): Promise<typeof createWakeService> {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-broken-wake-'))
  roots.push(dir)
  for (const file of ['sender.ts', 'service.ts']) {
    let text = readFileSync(join(SRC, file), 'utf8')
    if (file === 'sender.ts') {
      expect(text.split(from)).toHaveLength(2)
      text = text.replace(from, to)
    }
    text = text.replace(/from '([^']+)'/g, (whole, spec: string) => {
      if (spec.startsWith('node:') || (file === 'service.ts' && spec === './sender.ts'))
        return whole
      const at = spec.startsWith('.')
        ? resolve(dirname(join(SRC, file)), spec)
        : Bun.resolveSync(spec, SRC)
      return `from '${pathToFileURL(at).href}'`
    })
    writeFileSync(join(dir, file), text)
  }
  return (await import(join(dir, 'service.ts'))).createWakeService
}

const covered = new Set<string>()

async function runSeed(
  seed: number,
  o: { service?: typeof createWakeService; faults?: boolean } = {},
): Promise<string | null> {
  const rnd = mulberry32(seed)
  const chance = (p: number) => rnd() < p
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)] as T
  const cleanups: (() => unknown)[] = []
  const secrets = new Map<string, string>()
  let max = pick([1, 2, 3])
  const wake = { url: 'secret://bots/demo', body: '{"id":"{{id}}"}', pickup_minutes: 5 }
  const role = (): RoundRole => ({ max_active: max, wake })
  const r = await roundRig(
    roots,
    cleanups,
    { aa: { max_active: max } },
    { secrets, ...(o.service ? { service: o.service } : {}) },
  )
  const url = `${r.url}/aa`
  secrets.set('bots/demo', url)
  r.setRole('aa', role())

  let n = 0
  const waiting: string[] = []
  const held: { id: string; n: number }[] = []
  let openedAt: number | null = null
  let full = false
  /** 每个编号每次带的任务。 */
  const sends = new Map<string, string[][]>()
  const idOf = new Map<string, string>()
  let seen = 0
  let wrong: string | null = null

  const slots = () => {
    const now = held.length >= max
    if (full && !now) openedAt = r.clock.now()
    full = now
  }
  const put = (drafts: Parameters<typeof write>[2]) =>
    write(r.store, (r.clock.now() - T0) / minutes(1), drafts, 'aa')
  const look = async () => {
    await r.idle()
    const at = r.clock.now()
    const fresh = r.ids().slice(seen)
    seen += fresh.length
    // 收到的和发出的记录一一对应：接收端一直连得上。
    const sent = r.svc.sender
      .recent('aa')
      .filter((x) => x.result !== 'skipped' && x.result !== 'secret_missing')
      .slice(fresh.length === 0 ? Number.POSITIVE_INFINITY : -fresh.length)
    for (const [i, id] of fresh.entries()) {
      const tasks = sent[i]?.triggers.map((t) => t.task_id) ?? []
      const before = sends.get(id) ?? []
      if (before.length > 0) {
        covered.add('补发')
        if (openedAt !== null && at - openedAt < WAKE_REVIEW_DELAY_MS)
          wrong ??= `名额空出 ${(at - openedAt) / 1000} 秒就补发了`
        if (tasks.length < (before[0]?.length ?? 0)) covered.add('拆开补')
        if (openedAt !== null && at - openedAt === WAKE_REVIEW_DELAY_MS) covered.add('等满 60 秒')
      }
      sends.set(id, [...before, tasks])
      if (before.length === 2) covered.add('发满三次')
      if (before.length >= 3) wrong ??= `同一个编号发了 ${before.length + 1} 次`
      if (before.length > 0 && o.faults === false) wrong ??= '没有出错也补发了'
      for (const t of tasks) {
        if ((idOf.get(t) ?? id) !== id) wrong ??= `${t} 换了编号再叫`
        idOf.set(t, id)
      }
    }
  }
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= TICK) {
      await r.advance(TICK)
      if ((r.clock.now() - T0) % 30_000 === 0 && r.sweep() > 0) covered.add('提醒过使用者')
      await look()
    }
  }
  const setMax = (to: number) => {
    max = to
    r.setRole('aa', role())
    slots()
    r.svc.refreshSlots()
  }
  const acts: [weight: number, act: () => unknown][] = [
    [
      4,
      () => {
        const id = `t-${++n}`
        waiting.push(id)
        put(createdDraft(id, { assignee: 'aa', plan: { role: 'aa', pickup_minutes: 5 } }))
      },
    ],
    [
      // 先关着通知来几张，再打开看一遍：合在一次通知里。
      2,
      async () => {
        r.setRole('aa', { max_active: max, wake: false })
        for (let i = 0; i < 3; i++) {
          const id = `t-${++n}`
          waiting.push(id)
          put(createdDraft(id, { assignee: 'aa', plan: { role: 'aa', pickup_minutes: 5 } }))
        }
        await look()
        r.setRole('aa', role())
        r.svc.review()
      },
    ],
    [
      3,
      () => {
        const id = waiting.splice(Math.floor(rnd() * waiting.length), 1)[0]
        if (id === undefined) return
        held.push({ id, n: ++n })
        slots()
        put(roleClaimDraft(id, 'aa', n, r.clock.now() + minutes(6000)))
      },
    ],
    [
      3,
      () => {
        const h = held.shift()
        if (h === undefined) return
        slots()
        put(submitDrafts(h.id, h.n, h.n))
      },
    ],
    [4, () => setMax(pick([1, 2, 3, 4]))],
    [
      2,
      () => {
        if (!secrets.delete('bots/demo')) secrets.set('bots/demo', url)
        r.svc.refreshSlots()
      },
    ],
    [3, () => r.reply(o.faults === false ? 200 : pick<Reply>([200, 503, 503, 503]))],
    [7, () => pass(pick([1, 2, 5, 6, 12, 18]) * TICK)],
  ]
  const deck = acts.flatMap((a) => Array.from({ length: a[0] }, () => a[1]))
  try {
    for (let step = 0; step < STEPS; step++) {
      await pick(deck)()
      await look()
      // 有时同一刻接着来几件。
      if (chance(0.5)) await pass(TICK)
      if (wrong !== null) return `种子 ${seed} 第 ${step} 步：${wrong}`
    }
    return null
  } finally {
    for (const c of cleanups.reverse()) await c()
  }
}

test(`${SEEDS} 个种子各走 ${STEPS} 步，几条都成立`, async () => {
  for (let seed = 1; seed <= SEEDS; seed++) expect(await runSeed(seed)).toBeNull()
  const want = ['补发', '拆开补', '发满三次', '等满 60 秒', '提醒过使用者']
  expect(want.filter((w) => !covered.has(w))).toEqual([])
}, 60_000)

test('接收端从不出错：没有补发，每个编号恰好一次', async () => {
  for (let seed = 1; seed <= SEEDS / 3; seed++)
    expect(await runSeed(seed, { faults: false })).toBeNull()
}, 60_000)

test('故意弄坏：拆开的各数各的，查得出来', async () => {
  const service = await brokenService(
    'const rest = { ...retry, triggers,',
    'const rest = { ...retry, notice: { ...retry.notice }, triggers,',
  )
  let found: string | null = null
  for (let seed = 1; seed <= SEEDS && found === null; seed++)
    found = await runSeed(seed, { service })
  expect(found).toMatch(/同一个编号发了 4 次/)
}, 60_000)
