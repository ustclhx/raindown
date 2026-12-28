import { expect, test } from 'bun:test'
import type { Did } from '@raindown/core'
import type { ResponseJson } from './delivery-fixtures.ts'
import { BB, PAY, talkEnv } from './talk-fixtures.ts'

/**
 * 点头和补话的随机次序（add-conversation D11–D13）：一个角色两份凭据，随机申请、同意、不同意、补话、撤凭据、
 * 关点头写不进去、重启、换人、退回、交、各个入口签收；回复随机丢掉，两份凭据同一刻领，排说明时又来新话。
 * 测试自己记着哪几件此刻还算；假 bot 记着它真的收到的回复，只从里面拿编号，不问账本。三条不变式：
 * 1. 完成了的，做过的每一件都有一次还算数的同意，或者使用者在任务页上看着原因签过；
 * 2. 每一句补话，都在某一次真的发到交结果的那个人手里的回复里出现过，而且它带回了那一批的编号。
 * 3. 走到哪一步停下，之后 bot 都照着提示做、使用者照常点，总走得到交成；手上没有没用完的点头时总问得了一件。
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
interface Batch {
  texts: string[]
  seen_note: string
  cred: number
}

async function runSeed(t: Env, seed: number, creds: [number, number], count: Count) {
  const rnd = mulberry32(seed)
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)] as T
  const chance = (p: number) => rnd() < p
  const hit = (what: string) => count.set(what, (count.get(what) ?? 0) + 1)
  const live = new Set(creds)
  /** 先攒下几句确认过的再换人：对新的人一次给不完。 */
  const pile = chance(0.3)
  const task = await t.e.create({
    owner_sign_off: pile || chance(0.3),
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
  /** 收到过的每一批，和带回过的编号。 */
  const got = { aa: [] as Batch[], bb: [] as Batch[] }
  const brought = { aa: new Set<string>(), bb: new Set<string>() }
  /** 等使用者看的那份：做过的每一件是不是都有还算数的同意。 */
  let clean = true
  let by: 'aa' | 'bb' = 'aa'
  const failing: { recover: (() => void) | null } = { recover: null }

  const drop = () => {
    for (const x of [...valid, ...(waiting === null ? [] : [waiting])]) dead.add(x)
    valid.clear()
    waiting = null
  }
  const give = (from: number, texts?: string[], seen_note?: string) => {
    if (texts && seen_note) got[holder].push({ texts, seen_note, cred: from })
  }
  const lost = () => {
    const yes = chance(0.15)
    if (yes) hit('回复丢了')
    return yes
  }
  /** 这次带哪个编号：多半是这份会话最近收到的，也会忘了带、带旧的、自己编一个。 */
  const bring = (): string | undefined => {
    const mine = got[holder].filter((b) => b.cred === cred)
    const roll = rnd()
    if (roll < 0.12) return undefined
    if (roll < 0.2) {
      hit('编造编号')
      return `n-${String(Math.floor(rnd() * 1e9)).padStart(16, '0')}`
    }
    return (roll < 0.3 && mine.length > 0 ? pick(mine) : mine.at(-1))?.seen_note
  }
  const noted = (text: string) => {
    notes.push(text)
    for (const x of valid) dead.add(x)
    valid.clear()
  }
  const finished = (how: string, looked: boolean) => {
    if (t.status(id) !== 'done') return false
    hit(how)
    if (!clean && !looked)
      throw new Broken(`种子 ${seed}：没有还算数的同意，也没人看过，就完成了（${how}）`)
    const read = got[by].filter((b) => brought[by].has(b.seen_note)).flatMap((b) => b.texts)
    const missing = notes.filter((n) => !read.includes(n))
    if (missing.length > 0)
      throw new Broken(`种子 ${seed}：有 ${missing.length} 句补话没给到、没确认就完成了（${how}）`)
    return true
  }
  const sheet = () => t.e.store.pendingSubmission(id)?.submission_id

  const steps: Record<string, () => Promise<unknown>> = {
    async claim() {
      const usable = holder === 'bb' ? [BB] : [...live]
      if (usable.length === 0) return
      cred = pick(usable)
      const both = usable.length > 1 && chance(0.25)
      const late: { text: string; added?: ReturnType<Env['notes']['add']> } = {
        text: `${notes.length} 排说明时补的`,
      }
      if (chance(0.25))
        t.during.run = () => {
          late.added = t.notes.add(id, { text: late.text, key: t.fresh() })
        }
      const from = both ? usable : [cred]
      const replies = await Promise.all(
        from.map((c) => t.e.roleCall(c, 'POST', `/v1/tasks/${id}/claim`, {})),
      )
      t.during.run = null
      if ((await late.added)?.ok) {
        noted(late.text)
        hit('排说明时来新话')
      }
      if (both && replies.some((r) => r.body.ok)) hit('同一刻领')
      for (const [i, r] of replies.entries()) {
        if (!r.body.ok || lost()) continue
        const brief = r.body.data.brief.notes
        cred = from[i] as number
        claim = r.body.data.claim.claim_id
        give(cred, brief?.unread, brief?.seen_note)
      }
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
      noted(kept)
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
      const seen_note = bring()
      if (seen_note) brought[holder].add(seen_note)
      const r = await t.submit(
        id,
        claim,
        { ...(did ? { did } : {}), ...(seen_note ? { seen_note } : {}) },
        cred,
      )
      if (!r.body.ok) {
        const { code, details } = r.body.error
        if (code === 'notes_unread') {
          if (!lost()) give(cred, details.notes, details.seen_note)
          hit('补话没确认')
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
      const how = pick(['接口', '任务页'])
      if (how === '接口') await t.e.post(`/v1/tasks/${id}/accept`, { submission_id })
      else
        await t.w.post(`/ui/tasks/${id}/accept`, { _submission: submission_id }, { handmade: true })
      if (finished(`${how}签收`, how === '任务页')) return
      if (how !== '任务页') hit(`${how}不收`)
    },
  }
  /** 确认过一句、退回、再来一句；最后换人，新的人就有不止一批没确认。 */
  async function piled() {
    for (let i = 0; i < 3; i++) {
      const one = await t.claim(id, creds[0])
      const text = `${notes.length} ${'话'.repeat(700)}`
      const note_id = t.e.must(await t.notes.add(id, { text, key: t.fresh() })).note_id
      noted(text)
      const no = await t.submit(id, one.claim, {}, creds[0])
      give(creds[0], no.body.error.details.notes, no.body.error.details.seen_note)
      brought.aa.add(note_id)
      const sent = await t.submit(id, one.claim, { seen_note: note_id }, creds[0])
      if (!sent.body.ok) throw new Error(sent.text)
      await steps.back?.()
    }
    await steps.handoff?.()
    hit('换人后不止一批')
  }
  /** 停下的地方接着走：再问一件，同意，领取，照退回的话一批批确认，交成。 */
  async function finish() {
    const stuck = (what: string) => new Broken(`种子 ${seed}：照着提示做也走不下去（${what}）`)
    failing.recover?.()
    failing.recover = null
    // 写得进去以后，30 秒一次的清扫会把漏关的补上。
    t.sweep()
    t.during.run = null
    // 从来没领过，指给的那个又没有能用的凭据：没人做，停掉。
    if (t.status(id) === 'queued' && live.size === 0) {
      await t.e.post(`/v1/tasks/${id}/cancel`, {})
      return
    }
    if (t.status(id) === 'verifying') await steps.back?.()
    const pending = () => t.talk(id).approvals.find((a) => a.state === 'waiting')?.approval_id
    // 凭据都撤了，或等点头时断开过（页面写"可以换人或停"）：使用者转给另一个。
    const cut = t.status(id) === 'blocked' && pending() === undefined
    if (holder === 'aa' && (live.size === 0 || cut)) await steps.handoff?.()
    const me = holder === 'bb' ? BB : (pick([...live]) as number)
    const take = async () => {
      const r = await t.e.roleCall(me, 'POST', `/v1/tasks/${id}/claim`, {})
      if (!r.body.ok) throw stuck(`领取：${r.body.error.message}`)
      const said = r.body.data.brief.notes
      give(me, said?.unread, said?.seen_note)
      return { claim: r.body.data.claim.claim_id as string, seen: said?.seen_note as string }
    }
    const agree = async (approval: string) => {
      if ((await t.decide(id, approval)).status !== 303) throw stuck('点不了同意')
    }
    const before = pending()
    if (before) await agree(before)
    let now = await take()
    const none = !t.talk(id).approvals.some((a) => a.state === 'agreed')
    const more = await t.ask(id, now.claim, PAY, t.fresh(), me)
    if (more.body.ok) {
      await agree(more.body.data.approval_id)
      now = await take()
    } else if (none || more.body.error.code !== 'approval_limit')
      throw stuck(`申请点头：${more.body.error.message}`)
    const agreed = t.talk(id).approvals.filter((a) => a.state === 'agreed')
    const did = agreed.map(({ approval_id }) => ({ approval_id }))
    for (let i = 0; i <= notes.length; i++) {
      if (now.seen) brought[holder].add(now.seen)
      const seen_note = now.seen ? { seen_note: now.seen } : {}
      const r = await t.submit(id, now.claim, { did, ...seen_note }, me)
      if (r.body.ok) break
      const { code, message, details } = r.body.error
      if (code !== 'notes_unread') throw stuck(`交结果：${message}`)
      give(me, details.notes, details.seen_note)
      now.seen = details.seen_note
    }
    by = holder
    clean = true
    if (!finished('照着提示交成', false)) throw stuck('没有交成')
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
    if (pile) await piled()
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
  if (t.status(id) !== 'done') await finish()
}

async function run(seeds: number, broken?: 'close' | 'missing' | 'made_up' | 'ask_all') {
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

test('怎么排列都守得住三条，而且各种情形都真的走到过', async () => {
  const { count } = await run(SEEDS)
  for (const what of [
    '自动完成',
    '任务页签收',
    '接口不收',
    '撤时写不进去',
    '撤时关掉',
    '换人',
    '交的都算',
    '交的有不算的',
    '补话没确认',
    '回复丢了',
    '同一刻领',
    '排说明时来新话',
    '编造编号',
    '刚好补满',
    '换人后不止一批',
    '照着提示交成',
  ])
    expect([what, (count.get(what) ?? 0) > 0]).toEqual([what, true])
}, 60_000)

test('漏关的不补：发现得了', async () => {
  expect((await run(SEEDS, 'close')).found).toMatch(/没有还算数的同意|还点得了/)
}, 60_000)

test('没带补话编号也收、带了没给过的编号也收：都发现得了', async () => {
  for (const broken of ['missing', 'made_up'] as const)
    expect([broken, (await run(SEEDS, broken)).found]).toEqual([
      broken,
      expect.stringContaining('没给到、没确认就完成了'),
    ])
}, 60_000)

test('申请点头时拿全部没确认的补话试排：发现得了', async () => {
  expect((await run(SEEDS, 'ask_all')).found).toContain('照着提示做也走不下去（申请点头')
}, 60_000)
