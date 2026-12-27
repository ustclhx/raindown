import { expect, test } from 'bun:test'
import type { Did } from '@raindown/core'
import type { ResponseJson } from './delivery-fixtures.ts'
import { BB, PAY, talkEnv } from './talk-fixtures.ts'

/**
 * 点头和补话的随机次序（add-conversation D11–D13）：一个角色两份凭据，随机申请、同意、不同意、补话、撤凭据、
 * 关点头写不进去、重启、换人、退回、交、各个入口签收。测试自己记着哪几件此刻还算、哪几句真的给出去过（只看
 * 返回里的正文），不问账本。两条不变式：
 * 1. 完成了的，做过的每一件都有一次还算数的同意，或者使用者在任务页上看着原因签过；
 * 2. 每一句补话，在完成之前都真的给过交结果的那个人。
 * 失败时写明种子，按它重放。
 */

const SEEDS = 120
const STEPS = 45
const PER_ENV = 15

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
class Broken extends Error {}
type Env = Awaited<ReturnType<typeof talkEnv>>
type Count = Map<string, number>

async function runSeed(t: Env, seed: number, creds: [number, number], count: Count) {
  const rnd = mulberry32(seed)
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)] as T
  const chance = (p: number) => rnd() < p
  const hit = (what: string) => count.set(what, (count.get(what) ?? 0) + 1)
  const live = new Set(creds)
  const task = await t.e.create({
    owner_sign_off: chance(0.3),
    assignee: 'aa',
    ...(chance(0.5) ? { goal: '𠮷'.repeat(900) } : {}),
  })
  const { id } = task
  let holder: 'aa' | 'bb' = 'aa'
  let claim: string | null = null
  let cred = creds[0]
  /** 此刻还算的同意；问过、还在等点的那一件；撤凭据之后从此不能再点的。 */
  const valid = new Set<string>()
  const asked: string[] = []
  let waiting: string | null = null
  const dead = new Set<string>()
  const notes: string[] = []
  const given = { aa: new Set<string>(), bb: new Set<string>() }
  let seen_note: string | undefined
  /** 等使用者看的那份：做过的每一件是不是都有还算数的同意。 */
  let clean = true
  let by: 'aa' | 'bb' = 'aa'
  const failing: { recover: (() => void) | null } = { recover: null }

  const drop = () => {
    for (const x of [...valid, ...(waiting === null ? [] : [waiting])]) dead.add(x)
    valid.clear()
    waiting = null
  }
  const give = (texts: string[] = []) => {
    for (const x of texts) given[holder].add(x)
  }
  const finished = (how: string, looked: boolean) => {
    if (t.status(id) !== 'done') return false
    hit(how)
    if (!clean && !looked)
      throw new Broken(`种子 ${seed}：没有还算数的同意，也没人看过，就完成了（${how}）`)
    const missing = notes.filter((n) => !given[by].has(n))
    if (missing.length > 0)
      throw new Broken(`种子 ${seed}：有 ${missing.length} 句补话没给出去就完成了（${how}）`)
    return true
  }
  const sheet = () => t.e.store.pendingSubmission(id)?.submission_id

  const steps: Record<string, () => Promise<unknown>> = {
    async claim() {
      const usable = holder === 'bb' ? [BB] : [...live]
      if (usable.length === 0) return
      cred = pick(usable)
      const r = await t.e.roleCall(cred, 'POST', `/v1/tasks/${id}/claim`, {})
      if (!r.body.ok) return
      claim = r.body.data.claim.claim_id
      seen_note = undefined
      give(r.body.data.brief.notes?.unread)
    },
    async ask() {
      if (claim === null) return
      const r = await t.ask(id, claim, PAY, t.fresh(), cred)
      if (!r.body.ok) return
      waiting = r.body.data.approval_id as string
      asked.push(waiting)
    },
    async decide() {
      const card = chance(0.8) ? waiting : pick(asked)
      if (!card) return
      const yes = chance(0.75)
      const r = await t.decide(id, card, yes ? 'agreed' : 'declined')
      if (r.status !== 303) return
      if (dead.has(card)) throw new Broken(`种子 ${seed}：断开、换人以后的卡片还点得了`)
      waiting = null
      if (yes) valid.add(card)
    },
    async note() {
      const text = `${notes.length} ${'话'.repeat(pick([1, 300, 900]))}`
      let r = await t.notes.add(id, { text, key: t.fresh() })
      let kept = text
      const left = r.ok ? undefined : (r.error.details as ResponseJson | undefined)?.bytes_left
      // 说明里放不下就照写明的字节补到刚好满。
      if (left !== undefined && left > 12) {
        kept = `${notes.length} `.padEnd(left, 'a')
        r = await t.notes.add(id, { text: kept, key: t.fresh() })
        if (r.ok) hit('刚好补满')
      }
      if (!r.ok) return
      notes.push(kept)
      for (const x of valid) dead.add(x)
      valid.clear()
    },
    async revoke() {
      if (live.size === 0) return
      if (failing.recover === null && chance(0.5)) failing.recover = t.closingFails()
      const gone = pick([...live])
      live.delete(gone)
      await t.revoke(gone)
      if (holder === 'aa') {
        if (valid.size > 0 || waiting !== null) hit(failing.recover ? '撤时写不进去' : '撤时关掉')
        drop()
      }
    },
    async fail() {
      if (failing.recover === null) failing.recover = t.closingFails()
      else {
        failing.recover()
        failing.recover = null
      }
    },
    async restart() {
      t.restart()
    },
    async handoff() {
      const to = holder === 'aa' ? 'bb' : 'aa'
      if (t.status(id) === 'queued') return
      await t.handoff(id, 'reassign', to)
      holder = to
      claim = t.e.store.activeClaim(id)?.claim_id ?? null
      cred = to === 'bb' ? BB : pick([...live, creds[0]])
      seen_note = undefined
      drop()
      hit('换人')
    },
    async submit() {
      if (claim === null) return
      const items: Did[] = asked
        .filter((a) => (valid.has(a) ? chance(0.9) : chance(0.1)))
        .map((approval_id) => ({ approval_id }))
      if (chance(0.1)) items.push(PAY)
      const did = asked.length === 0 && items.length === 0 ? undefined : items
      const r = await t.submit(
        id,
        claim,
        { ...(did ? { did } : {}), ...(seen_note ? { seen_note } : {}) },
        cred,
      )
      if (!r.body.ok) {
        const { code, details } = r.body.error
        if (code === 'notes_unread') {
          give(details.notes)
          seen_note = details.seen_note
          hit('补话没看过')
        }
        return
      }
      clean = (did ?? []).every((d) => 'approval_id' in d && valid.has(d.approval_id))
      by = holder
      for (const d of did ?? []) if ('approval_id' in d) valid.delete(d.approval_id)
      if (did?.length) hit(clean ? '交的都算' : '交的有不算的')
    },
    async back() {
      const submission_id = sheet()
      if (!submission_id) return
      await t.e.post(`/v1/tasks/${id}/return`, { submission_id, reason: '再改改' })
      drop()
    },
    async sign() {
      const submission_id = sheet()
      if (!submission_id) return
      const how = pick(['接口', '清单', '任务页'])
      if (how === '接口') await t.e.post(`/v1/tasks/${id}/accept`, { submission_id })
      else
        await t.w.post(
          `/ui/tasks/${id}/accept`,
          { _submission: submission_id, ...(how === '清单' ? { _back: 'list' } : {}) },
          { handmade: true },
        )
      if (finished(`${how}签收`, how === '任务页')) return
      if (how !== '任务页') hit(`${how}不收`)
    },
  }
  const weights: [string, number][] = [
    ['claim', 6],
    ['ask', 4],
    ['decide', 5],
    ['note', 3],
    ['revoke', 1.2],
    ['fail', 1.5],
    ['restart', 0.2],
    ['handoff', 0.6],
    ['submit', 4],
    ['back', 0.7],
    ['sign', 1],
  ]
  const total = weights.reduce((n, [, w]) => n + w, 0)
  try {
    for (let i = 0; i < STEPS && t.status(id) !== 'done'; i++) {
      let at = rnd() * total
      let name = 'claim'
      for (const [step, w] of weights) {
        name = step
        at -= w
        if (at < 0) break
      }
      await steps[name]?.()
      if (name === 'submit' && finished('自动完成', false)) break
    }
  } finally {
    failing.recover?.()
  }
  if (t.status(id) !== 'done') await t.e.post(`/v1/tasks/${id}/cancel`, {})
}

async function run(seeds: number, broken?: 'close' | 'notes') {
  const count: Count = new Map()
  let found: string | null = null
  for (let from = 0; from < seeds && found === null; from += PER_ENV) {
    const creds = Array.from({ length: PER_ENV * 2 }, (_, i) => 100 + i)
    const t = await talkEnv({ creds, ...(broken ? { broken } : {}) })
    try {
      for (let i = 0; i < PER_ENV && from + i < seeds; i++)
        await runSeed(t, from + i + 1, [100 + i * 2, 101 + i * 2], count)
      if (!broken) t.rebuilt()
    } catch (e) {
      if (!broken || !(e instanceof Broken)) throw e
      found = e.message
    } finally {
      await t.cleanup()
    }
  }
  return { count, found }
}

test('怎么排列都守得住两条，而且各种情形都真的走到过', async () => {
  const { count } = await run(SEEDS)
  for (const what of [
    '自动完成',
    '任务页签收',
    '接口不收',
    '清单不收',
    '撤时写不进去',
    '撤时关掉',
    '换人',
    '交的都算',
    '交的有不算的',
    '补话没看过',
    '刚好补满',
  ])
    expect([what, (count.get(what) ?? 0) > 0]).toEqual([what, true])
}, 60_000)

test('漏关的不补：发现得了', async () => {
  expect((await run(SEEDS, 'close')).found).toMatch(/没有还算数的同意|还点得了/)
}, 60_000)

test('补话没给出去却算看过：发现得了', async () => {
  expect((await run(SEEDS, 'notes')).found).toContain('补话没给出去')
}, 60_000)
