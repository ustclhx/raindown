import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import type { KnowledgeSnapshots, TaskView } from '@raindown/core'
import { hubTokensPath } from '../src/index.ts'
import { APP, ENTRY, entryBench, MORE, OPEN, runs, single } from './flow-entry-fixtures.ts'
import { type FlowHub, type Json, PEOPLE, type Reply } from './flow-hub-fixtures.ts'
import { pageKnowledge } from './flow-page-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { credId, roleRecord, roleSecret, writeRegistry } from './roles-fixtures.ts'

/**
 * 总入口开工撞在一起时（add-playbook-flows F7）：中间每等一次，都先核它此刻还是不是总入口，再认重发号，没有旧的才
 * 核别的。都经真实的凭据和建任务接口，等的那一下由知识库快照停住。
 */

setDefaultTimeout(30_000)
const bench = entryBench()

/** `during(n, 做什么)`：第 n 次取完快照、还没往下走时做；`after` 是再往下走，正要查建页时刻时做。 */
async function fresh() {
  let real: KnowledgeSnapshots | undefined
  let taken = 0
  let at: { n: number; run: () => unknown; later: boolean } | null = null
  const knowledge: KnowledgeSnapshots = {
    async take() {
      const snap = await (real as KnowledgeSnapshots).take()
      taken++
      if (at !== null && taken === at.n) {
        const { run, later } = at
        at = null
        if (!later) await run()
        else if (snap.state === 'ok') {
          // 查建页时刻从读这个提交开始。
          let first = true
          return Object.defineProperty({ ...snap }, 'commit', {
            get() {
              if (first) run()
              first = false
              return snap.commit
            },
          })
        }
      }
      return snap
    },
  }
  const h = await bench({}, { knowledge })
  real = pageKnowledge(h.home)
  h.set({}, MORE)
  const plan = (n: number, run: () => unknown, later = false) => {
    taken = 0
    at = { n, run, later }
  }
  return {
    ...h,
    during: (n: number, run: () => unknown) => plan(n, run),
    after: (n: number, run: () => unknown) => plan(n, run, true),
  }
}
type Hub = Awaited<ReturnType<typeof fresh>>

const code = (r: Reply) => r.body.error?.code
const made = (h: FlowHub) =>
  [APP, MORE].flatMap((ws) => h.service.runs(ws, 50)).length +
  h.store.listTasks({ limit: -1 }).filter((t: TaskView) => t.basis?.kind === 'relayed').length

/** 开运行时取两次快照（建任务一次、开始一次），开普通任务时一次。 */
const KINDS: [string, Json, number[]][] = [
  ['运行', { playbook: runs.id }, [1, 2]],
  ['单步页', { playbook: 'one-step' }, [1]],
  ['指给人', { assignee: 'aa' }, [1]],
]
async function ready(h: Hub) {
  for (const ws of [APP, MORE]) {
    await h.allow(runs, OPEN, ws)
    await h.allow(single(), OPEN, ws)
  }
}

describe('同一个号', () => {
  test('同时在两个项目用：只成一样，另一个说号用过，不说旧的在哪；先后用也一样', async () => {
    for (const [what, args] of KINDS)
      for (const [other, second] of KINDS) {
        const h = await fresh()
        await ready(h)
        const key = { idempotency_key: 'one-key' }
        const two = [
          { ...args, ...key },
          { ...second, ...key, workspace: MORE },
        ]
        const both = await Promise.all(two.map((more) => h.ask(more)))
        const said = both.map((r) => [r.status, code(r)])
        expect([what, other, said.toSorted()]).toEqual([
          what,
          other,
          [
            [201, undefined],
            [409, 'idempotency_conflict'],
          ],
        ])
        expect(made(h)).toBe(1)
        const lost = both.findIndex((r) => r.status !== 201)
        const again = await h.nothing(() => h.ask(two[lost]))
        expect(code(again)).toBe('idempotency_conflict')
        const [run, task] = [both[1 - lost]?.body.data.run_id, both[1 - lost]?.body.data.task?.id]
        for (const text of [both[lost]?.text, again.text])
          for (const mark of [APP, MORE, run ?? task]) expect(text).not.toContain(mark)
      }
  }, 120_000)

  test('一样的同时来两次：只成一次，都拿到那一次', async () => {
    for (const [what, args] of KINDS) {
      const h = await fresh()
      await ready(h)
      const first = { ...args, idempotency_key: 'twice' }
      const both = await Promise.all([h.ask(first), h.ask(first)])
      expect([what, both.map((r) => r.body.data.created).toSorted()]).toEqual([what, [false, true]])
      const ids = both.map((r) => r.body.data.run_id ?? r.body.data.task.id)
      expect(ids[0]).toBe(ids[1])
      expect(made(h)).toBe(1)
    }
  })

  test('第二张凭据用同一个号、重启以后再发：都拿回原来那次', async () => {
    const h = await fresh()
    await ready(h)
    const args = KINDS.map(([, a], i) => ({
      ...{ workspace: APP, goal: '做一份', idempotency_key: `mine-${i}` },
      ...a,
    }))
    const first: Reply[] = []
    for (const a of args) first.push(await h.ask(a))
    const { tokens } = JSON.parse(readFileSync(hubTokensPath(h.home), 'utf8'))
    const spare = Object.keys(PEOPLE).length + 1
    writeRegistry(h.home, [...tokens, roleRecord(spare, ENTRY, 'automated')])
    const next = await h.restart()
    const seq = next.store.seq()
    for (const [i, a] of args.entries())
      for (const secret of [next.secretOf(ENTRY), roleSecret(spare)]) {
        const again = await next.send(secret, 'POST', '/v1/delivery-tasks', a)
        expect(again.body.data).toEqual({ ...first[i]?.body.data, created: false })
      }
    expect(next.store.seq()).toBe(seq)
  })

  test('真改了名单：一样的照样拿回来，换了内容是号用过，新的才说不在名单里', async () => {
    const h = await fresh()
    await ready(h)
    for (const [what, args] of KINDS) {
      h.set({})
      const first = { ...args, idempotency_key: `kept-${what}` }
      const got = (await h.ask(first)).body.data
      h.set({ can_send_to: ['cc'] })
      expect((await h.nothing(() => h.ask(first))).body.data).toEqual({ ...got, created: false })
      const changed = await h.nothing(() => h.ask({ ...first, goal: '换一样' }))
      expect([what, code(changed)]).toEqual([what, 'idempotency_conflict'])
      const anew = await h.nothing(() => h.ask(args))
      expect([what, code(anew)]).toEqual([what, 'invalid_arguments'])
    }
  })
})

const replaced = (h: Hub) => {
  h.edit('dd', { can: ['task_create'] })
  h.set({ role: 'dd' })
}

describe('等的时候变了', () => {
  test('暂停、换人、撤了凭据、收回项目：重发和新开都先被拒，返回里没有旧的编号', async () => {
    const changes: [string, (h: Hub) => unknown, string][] = [
      ['暂停', (h) => h.set({ paused: true }), 'not_entry'],
      ['换人', replaced, 'not_entry'],
      ['撤凭据', async (h) => must(await h.credentials.revoke(credId(6))), 'unauthorized'],
      ['收回项目', (h) => h.edit(ENTRY, { workspaces: [MORE] }), 'unknown_workspace'],
    ]
    for (const [what, change, want] of changes)
      for (const [kind, args, waits] of KINDS)
        for (const n of waits)
          for (const resend of [true, false]) {
            const h = await fresh()
            await ready(h)
            const first = { ...args, idempotency_key: 'k' }
            let id = '没有旧的'
            h.during(n, async () => {
              // 等的时候同一个请求的另一份先成了，接着它就不是总入口了。
              if (resend) {
                const { data } = (await h.ask(first)).body
                id = data.run_id ?? data.task.id
              }
              await change(h)
            })
            const r = await h.ask(first)
            expect([what, kind, n, resend, code(r)]).toEqual([what, kind, n, resend, want])
            expect(r.text).not.toContain(id)
            expect(made(h)).toBe(resend ? 1 : 0)
          }
  }, 120_000)

  test('正在查建页时刻时关了这一页，或删了岗位里的人：不开', async () => {
    const off = (page: string) => (h: Hub) =>
      h.change(APP, { section: 'playbooks', item: page, next: null })
    for (const [page, waits] of [
      [runs.id, [1, 2]],
      ['one-step', [1]],
    ] as const)
      for (const n of waits)
        for (const change of [off(page), (h: Hub) => h.set({ can_send_to: ['cc'] })]) {
          const h = await fresh()
          await ready(h)
          h.after(n, () => change(h))
          const r = await h.nothing(() => h.ask({ playbook: page }))
          expect([page, n, r.status >= 400, made(h)]).toEqual([page, n, true, 0])
        }
  }, 60_000)
})
