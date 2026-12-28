import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ENTRY_TITLE_MAX, ENTRY_WHAT_MAX, raindownPaths } from '@raindown/core'
import { codeIn, entryRig, HERE, send } from './entry-rig.ts'
import { must } from './ledger-helpers.ts'

/**
 * 总入口的几条边界（add-conversation D6–D8）：保存没落定的设置不能拿来授权；包里写现在做的人；
 * 每句的去向说得清。每一类拒绝都核过账本里一条都没多。
 */

setDefaultTimeout(30_000)
const closes: (() => unknown)[] = []
afterEach(async () => {
  for (const close of closes.splice(0)) await close()
})
const start = async () => {
  const s = await entryRig()
  closes.push(s.close)
  return s
}
type Rig = Awaited<ReturnType<typeof start>>
const ok = <T extends { status: number; text: string }>(r: T): T => {
  if (r.status >= 300) throw new Error(r.text)
  return r
}
const user = { caller: { kind: 'user' as const } }

describe('设置正在保存', () => {
  /** 提交前停住，放行以后按 `then` 成或不成。 */
  function gate(s: Rig, then: 0 | 1) {
    const hook = join(raindownPaths(s.env.home).config, '.git/hooks/pre-commit')
    const [reached, open] = [join(s.env.dir, 'reached'), join(s.env.dir, 'open')]
    writeFileSync(
      hook,
      `#!/bin/sh\ntouch '${reached}'\nwhile [ ! -e '${open}' ]; do sleep 0.02; done\nexit ${then}\n`,
      { mode: 0o755 },
    )
    return {
      async held() {
        while (!existsSync(reached)) await Bun.sleep(5)
      },
      open() {
        writeFileSync(open, '')
      },
      clear() {
        for (const f of [hook, reached, open]) rmSync(f, { force: true })
      },
    }
  }

  test('恢复没存成：等着的时候口头建单、领取、派活、起任务都请它重试，一条没写；撤回以后仍是暂停', async () => {
    const s = await start()
    const { pack } = await s.taken('派一下')
    must(await s.save({ paused: true }))
    const g = gate(s, 1)
    const saving = s.save()
    await g.held()
    for (const run of [
      () => s.relay(),
      () => s.route(pack, [send([1])]),
      () => s.report(pack, { status: 'start', summary: '做' }),
      () => s.call('demo-bot', `/v1/tasks/${pack.id}/claim`),
    ]) {
      const r = await s.nothing(run)
      expect([codeIn(r), r.body.error?.retryable, r.text]).toEqual(['hub_busy', true, r.text])
    }
    g.open()
    const r = await saving
    expect(r).toMatchObject({
      error: { code: 'config_commit_failed', details: { outcome: 'undone' } },
    })
    expect((await s.entry.setting(HERE))?.paused).toBe(true)
    expect(codeIn(await s.nothing(() => s.relay()))).toBe('not_entry')
    expect(codeIn(await s.nothing(() => s.route(pack, [send([1])])))).toBe('not_entry')
    expect(s.count()).toBe(0)
    g.clear()
  })

  test('存成了就按新的来；等着的时候没领过的一轮也先不给；和它无关的 bot 照常', async () => {
    const s = await start()
    await s.say('派一下')
    await s.say('你好', undefined, 'aa')
    const g = gate(s, 0)
    const saving = s.save({ can_send_to: ['cc'] })
    await g.held()
    expect(codeIn(await s.nothing(() => s.call('demo-bot', '/v1/tasks/claim-next')))).toBe(
      'hub_busy',
    )
    ok(await s.report(await s.next('aa'), { status: 'reply', summary: '好' }, 'aa'))
    expect(codeIn(await s.relay({}, 'aa'))).toBe('forbidden')
    g.open()
    must(await saving)
    expect((await s.next()).roster.map(([id]) => id)).toEqual(['cc'])
    ok(await s.relay({ assignee: 'cc' }))
    g.clear()
  })

  test('保存时使用者自己从对话里建任务：约定没落定，请他再点一次', async () => {
    const s = await start()
    const { chat_id, turn_id: _ } = await s.say('做一件', undefined, 'aa')
    const g = gate(s, 1)
    const saving = s.save({ paused: true })
    await g.held()
    const seen = s.view(chat_id).seen
    const task = () =>
      s.chat.toTask({ chat_id, msgs: [1], to: 'aa', title: '做', seen, key: s.key() } as never)
    const r = await s.nothing(task)
    expect(r.ok ? 'ok' : r.error.code).toBe('hub_busy')
    g.open()
    await saving
    must(await task())
    g.clear()
  })
})

describe('现在是谁在做', () => {
  const by = async (s: Rig, chat_id: string) => {
    await s.say('怎么样了', chat_id)
    return s.next()
  }
  test('转给别人、使用者自己接手以后重领：写的是现在这个人', async () => {
    for (const how of ['转给别人', '自己接手'] as const) {
      const s = await start()
      const { chat_id, pack, task } = await s.withTask()
      must(await s.bot.startTask(task))
      expect((await by(s, chat_id)).tasks?.[0]?.slice(0, 2)).toEqual([task, 'aa'])
      if (how === '转给别人') must(await s.owner.handOff(task, 'dd'))
      else {
        const seen = s.store.activeClaim(task)?.claim_id
        const body = { mode: 'takeover', seen_claim_id: seen, stop_confirmed: true }
        must(await s.env.delivery.handoff(task, body, user as never))
      }
      const now = await by(s, chat_id)
      expect(now.tasks?.[0]?.slice(0, 2)).toEqual([task, how === '转给别人' ? 'dd' : '使用者'])
      expect(now.id).toBe(pack.id)
      // 看着现在这个人停的，照停。
      const all = now.owner.map(([n]) => n)
      ok(await s.route(now, [{ op: 'stop', msgs: all, task }]))
    }
  })

  test('那一包之后使用者自己领走了：补和停都不做；还是派给的那个来领的，照样能补', async () => {
    const s = await start()
    const { pack, task, n } = await s.withTask()
    must(await s.env.delivery.claimTask(task, {}, user as never))
    for (const op of ['attach', 'stop']) {
      const r = await s.nothing(() => s.route(pack, [{ op, msgs: [n], task }]))
      expect([codeIn(r), r.text.includes('刚才变了')]).toEqual(['route_rejected', true])
    }
    const t = await start()
    const same = await t.withTask()
    must(await t.bot.startTask(same.task))
    ok(await t.route(same.pack, [{ op: 'attach', msgs: [same.n], task: same.task }]))
  })

  test('名字和标题太长：留一个省略号，算在字数里', async () => {
    const s = await start()
    s.role('aa', { name: '一个名字特别特别特别长的专门查订单的帮手甲乙丙' })
    const { chat_id, pack } = await s.taken('办')
    const titles = ['这是一个特别长的标题希望看到最后甲乙丙', '刚好十五个字的一个标题甲乙丙丁']
    ok(
      await s.route(
        pack,
        titles.map((title) => send([1], 'aa', { title })),
      ),
    )
    const next = await by(s, chat_id)
    const what = String(next.roster.find(([id]) => id === 'aa')?.[2])
    expect([[...what].length, what.at(-1)]).toEqual([ENTRY_WHAT_MAX, '…'])
    const shown = next.tasks?.map((t) => String(t[3])) as string[]
    expect(shown.map((t) => [[...t].length, t.endsWith('…')])).toEqual([
      [ENTRY_TITLE_MAX, true],
      [ENTRY_TITLE_MAX, false],
    ])
  })
})

describe('每句的去向', () => {
  test('不用回的又有别的去向、两个决定一模一样：整批不收，写明第几个和第几个', async () => {
    const s = await start()
    const { chat_id, pack, task, n } = await s.withTask()
    const ignore = { op: 'ignore', msgs: [n] }
    const attach = { op: 'attach', msgs: [n], task }
    const cases: [object[], string][] = [
      [[send([n]), send([n])], '第 1 个和第 2 个'],
      [[send([n]), send([n], 'cc'), send([n])], '第 1 个和第 3 个'],
      [[attach, attach], '第 1 个和第 2 个'],
      [[send([n]), ignore], '第 1 个和第 2 个'],
      [[ignore, attach], '第 1 个和第 2 个'],
      [[{ op: 'reply', msgs: [n], text: '好' }, ignore], '第 1 个和第 2 个'],
      [[{ op: 'ask', msgs: [n], text: '哪个？' }, ignore], '第 1 个和第 2 个'],
      [[{ op: 'ask', msgs: [n], text: '哪个？' }, send([n])], '第 1 个和第 2 个'],
    ]
    for (const [actions, which] of cases) {
      const r = await s.nothing(() => s.route(pack, actions))
      expect([codeIn(r), r.body.error?.message]).toEqual([
        'invalid_arguments',
        expect.stringContaining(which),
      ])
    }
    // 派给不同的人、标题不同、约束不同，都不算重复。
    const fine = [
      send([n]),
      send([n], 'cc'),
      send([n], 'aa', { title: '另一件' }),
      send([n], 'aa', { sign_off: true }),
    ]
    ok(await s.route(pack, fine))
    expect(s.view(chat_id).cards).toHaveLength(5)
  })
})
