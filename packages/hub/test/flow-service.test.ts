import { afterAll, beforeAll } from 'bun:test'
import { rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { type Database, openDatabase, raindownPaths } from '@raindown/core'
import {
  CONTRACT_RUNS,
  type ContractRun,
  type FlowWorld,
  flowServiceContract,
} from './flow-contract.ts'
import {
  copyHome,
  type FlowHub,
  filledIn,
  flowHome,
  HOUR,
  onceKnowledge,
  openFlowHub,
  START,
  threeDrafts,
  writeBrokenFlow,
} from './flow-hub-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { FakeClock } from './server-fixtures.ts'

/**
 * 真服务过和假服务同一组约定（add-flows 第 4 块）。十二种情形由角色带凭据领活、交活一步步走出来，只走一遍；
 * 之后每条用例各拿一份复制的数据目录。
 */

const [EMPTY, APP, FULL] = ['ws/demo-empty', 'ws/demo-app', 'ws/demo-full']
const homeOf = (run: ContractRun) => (run === 'done' ? APP : `ws/demo-${run.replaceAll('_', '-')}`)
const NOW = START + 5 * HOUR

async function seed() {
  const at = await flowHome([
    EMPTY,
    APP,
    FULL,
    ...CONTRACT_RUNS.map(homeOf).filter((w) => w !== APP),
  ])
  const clock = new FakeClock(START - 20 * HOUR)
  const knowledge = onceKnowledge(at)
  const h = await openFlowHub(at, { clock, knowledge })
  const runs = {} as Record<ContractRun, string>
  const open = async (run: ContractRun) => {
    runs[run] = await h.start(homeOf(run), threeDrafts())
    return runs[run]
  }
  const drafts = async (id: string, seats = [1, 2, 3]) => {
    for (const n of seats) await h.submit(id, 'draft', n)
    return id
  }
  const toReview = async (run: ContractRun) => {
    const id = await drafts(await open(run))
    await h.submit(id, 'merge')
    return id
  }
  const lost = async (id: string) => {
    await h.lose(id, 'draft', 2, '额度用完')
    await h.lose(id, 'draft', 3, '连不上')
  }

  // 这两次开得早，到后面就过了时限。
  const late = await drafts(await open('deadline'), [1, 2])
  await h.claim(late, 'draft', 3)
  const both = await open('two_pauses')
  await h.claim(both, 'draft', 1)
  await lost(both)
  clock.time = START

  const { service } = h.runtime
  h.edit('dd', { model: 'model-e' })
  for (const def of [
    threeDrafts(),
    filledIn('make-and-check', { maker: ['aa'], checker: ['bb'] }),
    filledIn(
      'three-drafts',
      { writer: ['aa', 'bb', 'dd'], lead: ['demo-bot'], reviewer: ['bb'] },
      { id: 'stale-people', name: '人变了的' },
    ),
  ])
    must(await service.save(APP, def, null))
  h.edit('dd', { model: undefined })
  writeBrokenFlow(at.home, APP, 'broken-file')

  const running = await open('running')
  await h.submit(running, 'draft', 1)
  await h.claim(running, 'draft', 2)
  const asking = await h.claim(running, 'draft', 3)
  await h.good(h.report(asking.role, asking.task, h.question))

  const round2 = await toReview('round2')
  await h.submit(round2, 'review', 1, { verdict: 'fix' })
  await h.claim(round2, 'merge')

  const swapped = await toReview('swapped')
  await h.lose(swapped, 'review', 1, '打不开稿子')
  await h.decide(swapped, { op: 'swap', step: 'review', seat: 1, to: 'cc' })
  await h.claim(swapped, 'review')

  const missing = await drafts(await open('missing'), [1, 2])
  await h.lose(missing, 'draft', 3, '额度用完')
  await h.claim(missing, 'merge')

  await lost(await drafts(await open('not_enough'), [1]))

  const exhausted = await toReview('back_exhausted')
  for (let i = 0; i < 2; i++) {
    await h.submit(exhausted, 'review', 1, { verdict: 'fix' })
    await h.submit(exhausted, 'merge')
  }
  await h.submit(exhausted, 'review', 1, { verdict: 'fix' })

  // 三份交了以后，复核的那位被移出了项目。
  const unfit = await drafts(await open('person_unfit'))
  h.edit('bb', {
    workspaces: (h.people.bb?.workspaces ?? []).filter((w) => w !== homeOf('person_unfit')),
  })
  await h.submit(unfit, 'merge')

  await h.submit(await toReview('your_turn'), 'review')
  const done = await toReview('done')
  await h.submit(done, 'review')
  const stopped = await drafts(await open('stopped'), [1])
  await h.claim(stopped, 'draft', 2)
  for (let i = 0; i < 3; i++) await h.start(FULL, threeDrafts())

  clock.time = NOW
  await h.runtime.sweep()
  await h.decide(done, { op: 'seen', step: 'read' })
  await h.decide(stopped, { op: 'stop' })
  await h.close()
  return { at, runs, knowledge }
}

let ready: Awaited<ReturnType<typeof seed>>
beforeAll(async () => {
  ready = await seed()
}, 60_000)
/** 有一条用例同时用两份，所以留着最近的两份，更早的关掉。 */
const alive: { h: FlowHub; side: Database }[] = []
const keep = async (n: number) => {
  for (const { h, side } of alive.splice(0, Math.max(0, alive.length - n))) {
    side.close()
    await h.drop()
  }
}
afterAll(async () => {
  await keep(0)
  rmSync(dirname(ready.at.home), { recursive: true, force: true })
})

flowServiceContract('真服务', async (): Promise<FlowWorld> => {
  const { at, runs, knowledge } = ready
  await keep(1)
  const h = await openFlowHub(copyHome(at), { clock: new FakeClock(NOW), knowledge })
  const callers = new Map(
    await Promise.all(Object.keys(h.people).map(async (id) => [id, await h.callerOf(id)] as const)),
  )
  const side = await openDatabase(raindownPaths(h.home).ledgerDb)
  alive.push({ h, side })
  return {
    service: h.service,
    empty: EMPTY,
    workspace: APP,
    flow: 'three-drafts',
    broken: 'broken-file',
    stale: 'stale-people',
    full: FULL,
    runs,
    caller: (role) => callers.get(role) as never,
    askExternal: () => {
      const task = h.taskOf(runs.running, 'draft', 2)
      const { question, options, recommended } = h.question
      must(
        h.store.append(
          {
            type: 'task.blocked',
            task_id: task,
            workspace: homeOf('running'),
            payload: {
              reason: 'question',
              message: '网上查到两种说法',
              question: { text: question, options, recommended },
              basis: 'reported',
              provenance: { external: true, via: ['role:bb'] },
            },
          } as never,
          { actor: 'role:bb' },
        ),
      )
      return { step: 'draft', seat: 2 }
    },
    touch: (run) => {
      // 直接往表里补一条检查结果：完成了的任务账本不会再收，约定只要"多了一条不改状态的事件"。
      side
        .prepare(
          `INSERT INTO events (ts, type, workspace, task_id, actor, payload_json)
           SELECT ts, type, workspace, task_id, actor, payload_json FROM events
            WHERE type = 'task.checked' AND task_id = ? LIMIT 1`,
        )
        .run(h.taskOf(runs[run], 'review'))
    },
    rename: (role, name) => h.edit(role, { name }),
    opinion: () => h.sheetsOf(runs.round2, 'review').at(-1) ?? '',
    claimOf: (run) => h.claimOf(h.taskOf(runs[run], 'merge')),
  }
})
