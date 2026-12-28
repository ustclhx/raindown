import { expect, spyOn, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { type FlowDefinition, type FlowWorkStep, isOwnerStep, raindownPaths } from '@raindown/core'
import { inOrder } from '../src/flows/order.ts'
import { ASK, flowBench, HOUR, threeDrafts } from './flow-hub-fixtures.ts'
import { must } from './ledger-helpers.ts'

/** 定义和开跑时写的话：密钥、大小、先后；以及一次写入读几次账本（add-flows D1、D3、D12）。 */

const APP = 'ws/demo-app'
const fresh = flowBench([APP])
/** 运行时拼出来的样例，不是真的。 */
const KEY = ['AKIA', '0123456789ABCDEF'].join('')
const work = (def: FlowDefinition, id: string) =>
  def.steps.find((s) => s.id === id && !isOwnerStep(s)) as FlowWorkStep
/** 改一处，拿回新的一份。 */
const changed = (f: (def: FlowDefinition) => void) => {
  const def = structuredClone(threeDrafts())
  f(def)
  return def
}

/** 定义里能写字的每一处。 */
const WRITABLE: [what: string, at: string, def: FlowDefinition][] = [
  [
    '名字',
    'name',
    changed((d) => {
      d.name = `三份 ${KEY}`
    }),
  ],
  [
    '什么时候用',
    'use_when',
    changed((d) => {
      d.use_when = `要多看几种 ${KEY}`
    }),
  ],
  [
    '要做什么',
    'steps.draft.goal',
    changed((d) => {
      work(d, 'draft').goal = `写 ${KEY}`
    }),
  ],
  [
    '要交什么',
    'steps.review.gives.verdict',
    changed((d) => {
      work(d, 'review').gives.verdict = ['ok', 'fix', KEY]
    }),
  ],
]

test.each(WRITABLE)(
  '%s里有密钥：存不了、开不了跑，写明是哪一项，不带原文',
  async (what, at, def) => {
    const h = await fresh()
    const checked = must(await h.service.check(APP, def))
    expect(checked.problems.map((p) => [p.at, p.code])).toEqual([[at, 'format']])
    expect(checked.problems[0]?.message).toContain(`「${what}」`)
    const saved = await h.service.save(APP, def, null)
    expect(saved).toMatchObject({ ok: false, error: { code: 'invalid_flow' } })
    expect(JSON.stringify([checked, saved])).not.toContain(KEY)
    expect(existsSync(join(h.home, 'config/flows/demo-app/three-drafts.yaml'))).toBe(false)
  },
)

test('键、标识里有密钥也一样；写法本来就不对的，也不把原文带出来', async () => {
  const h = await fresh()
  const low = ['fhr', 'a1b2c3d4'.repeat(6).slice(0, 43)].join('_')
  for (const def of [
    { ...threeDrafts(), places: { ...threeDrafts().places, [low]: { who: ['aa'] } } },
    { ...threeDrafts(), [KEY]: 1 },
    { ...threeDrafts(), steps: [{ ...work(threeDrafts(), 'draft'), id: low }] },
  ]) {
    const r = await h.service.save(APP, def, null)
    expect(r).toMatchObject({ ok: false, error: { code: 'invalid_flow' } })
    const said = JSON.stringify(r)
    expect([said.includes(KEY), said.includes(low), said.includes('密钥')]).toEqual([
      false,
      false,
      true,
    ])
  }
})

test('手写进文件里的密钥：开跑同样不收', async () => {
  const h = await fresh()
  const { version } = must(await h.service.save(APP, threeDrafts(), null))
  const path = join(h.home, 'config/flows/demo-app/three-drafts.yaml')
  await Bun.write(path, readFileSync(path, 'utf8').replace(/use_when: .*/, `use_when: 用 ${KEY}`))
  const seen = must(await h.service.get(APP, 'three-drafts'))
  expect(seen.version).not.toBe(version)
  expect(seen.problems.map((p) => p.at)).toEqual(['use_when'])
  const r = await h.service.start({
    workspace: APP,
    flow: 'three-drafts',
    version: seen.version,
    ask: ASK,
    key: 'k',
  })
  expect(r).toMatchObject({ ok: false, error: { code: 'invalid_flow' } })
})

test('开跑时、退回时写的话里有密钥就不收，什么都没写；去掉就收', async () => {
  const h = await fresh()
  const { version } = must(await h.service.save(APP, threeDrafts(), null))
  const go = (ask: string, key = 'k') =>
    h.service.start({ workspace: APP, flow: 'three-drafts', version, ask, key })
  const refused = await go(`按这个来 ${KEY}`)
  expect(refused).toMatchObject({
    ok: false,
    error: { code: 'secret_detected', details: { field: '开跑时写的话' } },
  })
  expect(JSON.stringify(refused)).not.toContain(KEY)
  expect(h.store.flowRuns()).toEqual([])
  const { run_id } = must(await go('按这个来'))
  await h.submit(run_id, 'draft', 1)
  const seq = h.store.seq()
  const back = await h.service.decide(
    run_id,
    { op: 'rework', step: 'draft', seat: 1, note: `用 ${KEY}` },
    h.view(run_id).seq,
  )
  expect(back).toMatchObject({ ok: false, error: { code: 'secret_detected' } })
  expect(h.store.seq()).toBe(seq)
})

test('同一个重发号：按去掉首尾空白的原文比，只差一个字也是另一次', async () => {
  const h = await fresh()
  const { version } = must(await h.service.save(APP, threeDrafts(), null))
  const go = (ask: string) =>
    h.service.start({ workspace: APP, flow: 'three-drafts', version, ask, key: 'same' })
  // 不算密钥、但像是在赋值的一段：以前遮完再比，两段成了同一段。
  const said = (n: number) => `生成样例 token=${'x'.repeat(20)}${n}`
  const first = must(await go(said(1)))
  expect(h.view(first.run_id).ask).toBe(said(1))
  expect(must(await go(`  ${said(1)}\n`))).toEqual(first)
  expect(await go(said(2))).toMatchObject({
    ok: false,
    error: { code: 'idempotency_conflict', details: first },
  })
})

/** 12 步、每步 6 项、每项 6 个可选值，一个字 3 个字节。 */
const huge = (words: number): FlowDefinition => ({
  id: 'huge',
  name: '很大的一份',
  use_when: '试大小',
  places: { p: { who: ['aa'] } },
  limits: { hours: 24, parallel: 4 },
  steps: Array.from({ length: 12 }, (_, i) => ({
    id: `s${i}`,
    by: 'p',
    goal: `第 ${i} 件`,
    ...(i === 0 ? {} : { after: [`s${i - 1}`] }),
    gives: Object.fromEntries(
      Array.from({ length: 6 }, (_, f) => [
        `f${f}`,
        Array.from({ length: 6 }, (_, o) => `${'字'.repeat(words)}${o}`),
      ]),
    ),
  })),
})

test('写之前按写出来的字节数核 64 KiB：超了不存，旧文件和版本不动；存下的一定读得回来', async () => {
  const h = await fresh()
  const path = join(h.home, 'config/flows/demo-app/huge.yaml')
  const kept = must(await h.service.save(APP, huge(5), null))
  const before = readFileSync(path, 'utf8')
  const checked = must(await h.service.check(APP, huge(98)))
  expect(checked.problems.map((p) => [p.at, p.code])).toEqual([['', 'too_long']])
  expect(checked.problems[0]?.message).toContain('64 KiB')
  expect(await h.service.save(APP, huge(98), kept.version)).toMatchObject({
    ok: false,
    error: { code: 'invalid_flow', details: { problems: checked.problems } },
  })
  expect(readFileSync(path, 'utf8')).toBe(before)
  expect(must(await h.service.get(APP, 'huge')).version).toBe(kept.version)
  // 一个字一个字往上加：能存的都读得回来，头一次存不了就是超了。
  let { version } = kept
  let last = 5
  for (let step = 32; step >= 1; step = Math.floor(step / 2)) {
    const next = huge(last + step)
    const r = await h.service.save(APP, next, version)
    if (!r.ok) continue
    expect(r.data.broken).toBe(false)
    version = r.data.version
    last += step
  }
  expect(Buffer.byteLength(readFileSync(path))).toBeLessThanOrEqual(64 * 1024)
  expect(must(await h.service.check(APP, huge(last + 1))).problems).toHaveLength(1)
})

test('改了、删了又撤回，文件的权限都和原来一样；新建时不盖别人刚建的', async () => {
  const h = await fresh()
  const saved = await h.service.save(APP, threeDrafts(), null)
  if (!saved.ok) throw new Error(saved.error.message)
  const { config } = raindownPaths(h.home)
  const file = join(config, 'flows', 'demo-app', 'three-drafts.yaml')
  chmodSync(file, 0o600)
  const mode = () => statSync(file).mode & 0o777
  const next = await h.service.save(APP, { ...threeDrafts(), name: '改过' }, saved.data.version)
  if (!next.ok) throw new Error(next.error.message)
  expect(mode()).toBe(0o600)
  // 记不进历史就撤回：改的、删的都一样。
  const text = readFileSync(file, 'utf8')
  const hook = join(config, '.git', 'hooks', 'pre-commit')
  mkdirSync(dirname(hook), { recursive: true })
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  for (const undo of [
    () => h.service.save(APP, { ...threeDrafts(), name: '再改' }, next.data.version),
    () => h.service.remove(APP, 'three-drafts', next.data.version),
  ]) {
    expect((await undo()).ok).toBe(false)
    expect([mode(), readFileSync(file, 'utf8')]).toEqual([0o600, text])
  }
  const same = await h.service.save(APP, threeDrafts(), null)
  expect(same.ok ? '' : same.error.code).toBe('flow_changed')
  expect(readdirSync(dirname(file))).toEqual(['three-drafts.yaml'])
})

test('步骤在文件里怎么排都一样：先后、最后的结果、叫人的次序只看依赖', async () => {
  const h = await fresh()
  const def = { ...threeDrafts(), steps: threeDrafts().steps.toReversed() }
  expect(inOrder(def.steps).map((s) => s.id)).toEqual(threeDrafts().steps.map((s) => s.id))
  const run = await h.start(APP, def)
  expect(h.runtime.waiting(run).seats.map((s) => s.who)).toEqual(['aa', 'bb', 'cc'])
  for (const n of [1, 2, 3]) await h.submit(run, 'draft', n)
  await h.submit(run, 'merge')
  await h.submit(run, 'review')
  const { doc } = h.view(run).turns[0] as { doc: { step: string } }
  expect(doc.step).toBe('merge')
  await h.decide(run, { op: 'seen', step: 'read' })
  const { status, final } = h.view(run)
  expect([status, final?.step]).toEqual(['done', 'merge'])
  // 没有使用者看的那一步：没有下游的那一步交的。
  const steps = threeDrafts().steps.filter((s) => s.id === 'draft' || s.id === 'merge')
  const { writer, lead } = threeDrafts().places
  const two = {
    ...threeDrafts(),
    id: 'two',
    places: { writer, lead } as FlowDefinition['places'],
    steps: steps.toReversed(),
  }
  const next = await h.start(APP, two)
  for (const n of [1, 2, 3]) await h.submit(next, 'draft', n)
  await h.submit(next, 'merge')
  expect(h.view(next).final?.step).toBe('merge')
})

test('绕成圈的步骤也排得完，不会卡住', () => {
  const [draft, merge, ...rest] = threeDrafts().steps
  const steps = [{ ...draft, after: ['merge'] }, merge, ...rest] as FlowDefinition['steps']
  expect(inOrder(steps)).toHaveLength(steps.length)
})

test('一次写入：每次运行只重读一遍账本，之后同一刻的页面、收件箱、通知、排队共用', async () => {
  const h = await fresh({ wake: true, inbox: true })
  for (const id of ['aa', 'bb', 'cc'])
    h.edit(id, { wake: { url: 'http://127.0.0.1:9/none', pickup_minutes: 60 } })
  const run = await h.start(APP, threeDrafts({ limits: { hours: 24, parallel: 1 } }))
  await h.reactor?.idle()
  const real = h.store.flowFacts.bind(h.store)
  /** 每读一遍，记下是不是已经写完、账本写到第几条。 */
  const at: number[] = []
  const reads = spyOn(h.store, 'flowFacts').mockImplementation((...args) => {
    if (!h.store.writing()) at.push(h.store.seq())
    return real(...args)
  })
  /** 做一件事，等全部处理完；返回写下之后读了几遍，和一共读了几遍。 */
  const count = async (act: () => Promise<unknown>) => {
    reads.mockClear()
    at.length = 0
    await act()
    await h.reactor?.idle()
    while ((h.wake?.sender.activeRoles().length ?? 0) > 0) await Bun.sleep(5)
    h.runtime.inbox(run)
    h.view(run)
    h.runtime.waiting(run)
    const seq = h.store.seq()
    return [at.filter((x) => x === seq).length, reads.mock.calls.length]
  }
  const task = h.taskOf(run, 'draft', 1)
  // 领取：判能不能领用的是手上那一份，写下以后读一遍。
  expect(await count(() => h.good(h.claimTask('aa', task)))).toEqual([1, 1])
  // 交：写之前加上这一份另算接着做什么；写下以后还是一遍。
  const body = h.readyBody(run, 'draft', 'aa')
  expect(await count(() => h.good(h.report('aa', task, body)))).toEqual([1, 2])
  // 没有新的事：清扫看几遍都不再读。
  await h.runtime.sweep()
  reads.mockClear()
  for (let i = 0; i < 3; i++) {
    h.clock.time += HOUR / 120
    await h.runtime.sweep()
    h.wake?.refreshSlots()
  }
  expect(reads).toHaveBeenCalledTimes(0)
  reads.mockRestore()
})

test('撤销了的写入不留在共用的那一份里', async () => {
  const h = await fresh()
  const run = await h.start(APP, threeDrafts())
  const task = h.taskOf(run, 'draft', 1)
  const seq = h.store.seq()
  h.store.withTaskSnapshot(task, (_snap, tx) => {
    tx.append([{ type: 'task.cancelled', task_id: task, workspace: APP, payload: {} }], {
      actor: 'user',
    })
    // 写到一半来问，看到的是写了一半的样子。
    expect(h.runtime.waiting(run).seats).toHaveLength(2)
    return { ok: false, error: { kind: 'failure', code: 'x', message: '撤销', retryable: false } }
  })
  expect(h.store.seq()).toBe(seq)
  expect(h.runtime.waiting(run).seats).toHaveLength(3)
})
