import { afterEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ENTRY_DAILY_CHAT_MAX,
  fail,
  ok,
  TRIAL_DELIVERABLE,
  trialDecoyContract,
  trialMainContract,
} from '@raindown/core'
import { notWritten } from '../src/chat/context.ts'
import type { EntryService } from '../src/chat/types.ts'
import type { EventInput } from '../src/index.ts'
import { CHAT_FAKE, saveEntry } from './chat-fake.ts'
import { idsIn, leaked } from './chat-ids.ts'
import { CHAT_ROLES, createChatReal, credsOf, entryStub } from './chat-real.ts'
import { REGISTERED } from './delivery-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { credId, writePrincipal } from './roles-fixtures.ts'

/**
 * 领取和回话的每一种错误都过一遍（add-conversation D3）：说明和细节里的编号，只能是它此刻看得到的。每种错误来之前，
 * 它都在另一个项目里聊过、起过任务，然后进不去那个项目了。
 *
 * 新加一种错误要在 `cases` 里补一条，不补这里就报错。
 */

const HERE = CHAT_FAKE.workspaces.plain
const GONE = CHAT_FAKE.workspaces.leftover

const closes: (() => unknown)[] = []
afterEach(async () => {
  for (const close of closes.splice(0)) await close()
})

async function start(role = 'aa', entry?: EntryService | true) {
  const s = await createChatReal({ trial_first: 1, ...(entry === undefined ? {} : { entry }) })
  closes.push(s.close)
  const { env, chat } = s
  let key = 0
  const say = async (workspace: string, text: string, to = role) =>
    must(await chat.send({ workspace, to, text, key: `${++key}` }))
  const call = (path: string, body: unknown = {}, nth: 0 | 1 = 0) =>
    env.roleCall(credsOf(role)[nth], 'POST', path, body)
  const next = async () => (await call('/v1/tasks/claim-next')).body.data
  const report = (p: { id: string; claim_id: string }, body: object, nth: 0 | 1 = 0) =>
    call(`/v1/tasks/${p.id}/report`, { claim_id: p.claim_id, ...body }, nth)
  const save = (r: string, paused = false) =>
    saveEntry(s.entry, HERE, { role: r, can_send_to: null, playbook: null, paused })

  // 在那个项目里：回过一轮、起过一张任务、还有一轮在等，然后进不去了。
  await say(GONE, '聊一句')
  must2(await report(await next(), { status: 'reply', summary: '好' }))
  await say(GONE, '做一件')
  must2(await report(await next(), { status: 'start', summary: '做一件' }))
  const waiting = await say(GONE, '还没取的')
  const leave = () => {
    const file = CHAT_ROLES[role]?.file as unknown as { workspaces: string[] }
    writePrincipal(env.home, role, {
      ...file,
      workspaces: file.workspaces.filter((w) => w !== GONE),
    })
  }
  return { ...s, say, call, next, report, save, leave, waiting }
}
type Rig = Awaited<ReturnType<typeof start>>
type Reply = Awaited<ReturnType<Rig['call']>>
const must2 = (r: Reply) => {
  if (r.status !== 200) throw new Error(r.text)
  return r
}
/** 离开那个项目，再在这个项目里领到一轮。 */
const taken = async (s: Rig, text = '在吗') => {
  s.leave()
  await s.say(HERE, text)
  return s.next()
}

const stub = entryStub()
/** 备料时读到的是旧约定，之后都是新的。 */
let reads = 0

/** 每种错误怎么来。 */
const cases: Record<
  string,
  { role?: string; entry?: EntryService | true; run(s: Rig): Promise<Reply> }
> = {
  claim_limit: {
    async run(s) {
      await s.next()
      s.leave()
      const other = await s.say(HERE, '在吗')
      return s.call(`/v1/tasks/${other.turn_id}/claim`)
    },
  },
  not_found: {
    async run(s) {
      s.leave()
      return s.call(`/v1/tasks/${s.waiting.turn_id}/claim`)
    },
  },
  claim_inactive: {
    async run(s) {
      const pack = await s.next()
      s.leave()
      return s.report(pack, { status: 'reply', summary: '迟了' })
    },
  },
  not_claimable: {
    async run(s) {
      s.leave()
      const contract = trialMainContract({
        workspace: HERE,
        roleId: 'aa',
        runId: 'tr-000000000001',
        code: 'Ab12Cd',
        decoyId: 't-d1',
      })
      const trial = { ...contract.trial, credential_id: credId(credsOf('aa')[1]) }
      const made = (task_id: string, c: object) =>
        ({
          type: 'task.created',
          task_id,
          workspace: HERE,
          payload: { contract: c, deliverable: TRIAL_DELIVERABLE },
        }) as EventInput
      const decoy = trialDecoyContract({ workspace: HERE, runId: 'tr-000000000001' })
      must(
        s.env.store.appendMany([made('t-m1', { ...contract, trial }), made('t-d1', decoy)], {
          actor: 'user',
        }),
      )
      const { turn_id } = await s.say(HERE, '在吗')
      return s.call(`/v1/tasks/${turn_id}/claim`, {}, 1)
    },
  },
  invalid_arguments: {
    async run(s) {
      const pack = await taken(s)
      return s.report(pack, { status: 'route', summary: 'x', actions: [] })
    },
  },
  secret_detected: {
    async run(s) {
      const pack = await taken(s)
      return s.report(pack, { status: 'reply', summary: `密钥 ${REGISTERED}` })
    },
  },
  submission_conflict: {
    async run(s) {
      const pack = await taken(s)
      const body = { status: 'reply', summary: '好', idempotency_key: 'r' }
      must2(await s.report(pack, body))
      return s.report(pack, { ...body, summary: '不好' })
    },
  },
  not_entry: {
    role: 'demo-bot',
    async run(s) {
      must(await s.save('demo-bot'))
      const pack = await taken(s)
      must(await s.save('demo-bot', true))
      return s.report(pack, { status: 'start', summary: '做' })
    },
  },
  route_rejected: {
    role: 'demo-bot',
    entry: true,
    async run(s) {
      must(await s.save('demo-bot'))
      const pack = await taken(s)
      // 离开的那个项目里它自己起的那张，此刻看不到。
      const task = s.env.store.listTasks({ workspace: GONE })[0]?.id
      const actions = [
        { op: 'stop', msgs: [1], task },
        { op: 'dispatch', msgs: [1], to: 'nobody', title: '做' },
      ]
      return s.report(pack, { status: 'route', summary: '停', actions })
    },
  },
  dispatch_limit: {
    role: 'demo-bot',
    entry: true,
    async run(s) {
      must(await s.save('demo-bot'))
      s.leave()
      const five = async () => {
        await s.say(HERE, '办')
        const actions = Array.from({ length: 5 }, (_, i) => ({
          op: 'dispatch',
          msgs: [1],
          to: 'aa',
          title: `做 ${i}`,
        }))
        return s.report(await s.next(), { status: 'route', summary: '派', actions })
      }
      for (let n = 0; n < ENTRY_DAILY_CHAT_MAX; n += 5) must2(await five())
      return five()
    },
  },
  readonly_task: {
    role: 'demo-bot',
    async run(s) {
      s.leave()
      const { chat_id } = await s.say(HERE, '最近怎么样', 'bb')
      const bb = (path: string, body: object) =>
        s.env.roleCall(credsOf('bb')[0], 'POST', path, body)
      const pack = (await bb('/v1/tasks/claim-next', {})).body.data
      const said = { claim_id: pack.claim_id, status: 'reply', summary: '外面说的' }
      must2(await bb(`/v1/tasks/${pack.id}/report`, said))
      // 页面上转不给它，直接写进账本。
      must(
        s.env.store.append(
          {
            type: 'chat.sent',
            workspace: HERE,
            payload: {
              chat_id,
              turn_id: 'q-00000000000000e1',
              to: 'demo-bot',
              msgs: [3],
              refs: [2],
              key: `k:${'e'.repeat(64)}`,
            },
          },
          { actor: 'user', texts: [{ chat_id, n: 3, text: '整理', external: false }] },
        ),
      )
      return s.report(await s.next(), { status: 'start', summary: '整理' })
    },
  },
  hub_busy: {
    entry: {
      ...stub,
      usable: (ws) => {
        const now = stub.usable(ws)
        return now && { ...now, page: ok(reads++ === 0 ? null : 'weekly-report') }
      },
    },
    async run(s) {
      must(await s.save('demo-bot'))
      const pack = await taken(s)
      reads = 0
      return s.report(pack, { status: 'start', summary: '做' })
    },
  },
}

test.each(Object.entries(cases))('%s', async (code, { role = 'aa', entry, run }) => {
  const s = await start(role, entry)
  const r = await run(s)
  expect([r.body.error?.code, r.text]).toEqual([code, r.text])
  const { store, home } = s.env
  // 它自己在网址里写的那个编号不算漏。
  expect(leaked(store, home, role, r.text, code === 'not_found' ? s.waiting.turn_id : '')).toEqual(
    [],
  )
})

test('写账本没成时，账本自己的说明一个字也不往外给', () => {
  const inner = '任务 t-20261221-000000-aaaaaa 已由 c-0123456789abcdef 领取'
  for (const code of ['claim_inactive', 'secret_detected', 'invalid_event', 'already_claimed'])
    expect(idsIn(JSON.stringify(notWritten(fail('failure', code, inner))))).toEqual([])
  expect(idsIn(JSON.stringify(notWritten(fail('retryable', 'hub_busy', inner))))).toEqual([])
})

test('给角色的错误都在上面过了一遍', () => {
  const read = (f: string) => readFileSync(join(import.meta.dir, `../src/chat/${f}.ts`), 'utf8')
  const both = read('claim') + read('report') + read('route-actions')
  const codes = new Set(
    [
      ...both.matchAll(/(?:refuse|fail)\(\s*(?:'(?:failure|retryable|usage)',\s*)?'([a-z_]+)'/g),
    ].map((m) => m[1] as string),
  )
  const short = { gone: 'not_found', inactive: 'claim_inactive', bad: 'invalid_arguments' }
  for (const [fn, code] of Object.entries(short)) if (both.includes(`${fn}(`)) codes.add(code)
  // 建任务那一步的错误原样交给它。
  for (const m of read('new-task').matchAll(
    /(?:refuse|fail)\(\s*'(?:failure|retryable|usage)',\s*'([a-z_]+)'/g,
  ))
    codes.add(m[1] as string)
  // 一轮的话合起来最多 2000 字，一定装得进一张任务（`chatRoom`）；使用者转成任务时才会太长。
  for (const never of ['internal_error', 'task_too_long']) codes.delete(never)
  expect([...codes].filter((c) => !(c in cases))).toEqual([])
})
