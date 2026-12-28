import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ENTRY_TITLE_MAX, ENTRY_WHAT_MAX, raindownPaths } from '@raindown/core'
import { ENTRY_UNRECORDED } from '../src/chat/entry.ts'
import { codeIn, entryRig, HERE, send } from './entry-rig.ts'
import { must } from './ledger-helpers.ts'

/**
 * 总入口的几条边界（add-conversation D6–D8）：项目文件换上去就算数，记不进历史也不退回；包里写现在做的人；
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

describe('记不进历史也算数', () => {
  const file = (s: Rig) => join(raindownPaths(s.env.home).config, 'workspaces/demo-app.yaml')
  const history = (s: Rig) =>
    execFileSync('git', ['show', 'HEAD:workspaces/demo-app.yaml'], {
      cwd: raindownPaths(s.env.home).config,
      encoding: 'utf8',
    })
  const pausedIn = (text: string) => /^ {2}paused: true$/m.test(text)
  /** 文件、历史里是不是暂停。 */
  const both = (s: Rig) => [pausedIn(readFileSync(file(s), 'utf8')), pausedIn(history(s))]
  /** 提交前停住，放行以后不成。 */
  function gate(s: Rig) {
    const hook = join(raindownPaths(s.env.home).config, '.git/hooks/pre-commit')
    const [reached, open] = [join(s.env.dir, 'reached'), join(s.env.dir, 'open')]
    writeFileSync(
      hook,
      `#!/bin/sh\ntouch '${reached}'\nwhile [ ! -e '${open}' ]; do sleep 0.02; done\nexit 1\n`,
      { mode: 0o755 },
    )
    closes.unshift(() => writeFileSync(open, ''))
    return {
      async held() {
        while (!existsSync(reached)) await Bun.sleep(5)
      },
      open: () => writeFileSync(open, ''),
      clear: () => rmSync(hook, { force: true }),
    }
  }
  const relays = async (s: Rig, yes: boolean) => {
    if (yes) ok(await s.relay())
    else expect(codeIn(await s.nothing(() => s.relay()))).toBe('not_entry')
  }

  test('钩子失败：恢复立刻能派活、暂停立刻不能，都写明没记进历史；好了以后一次补齐', async () => {
    const s = await start()
    must(await s.save({ paused: true }))
    const hook = join(raindownPaths(s.env.home).config, '.git/hooks/pre-commit')
    writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const back = must(await s.save())
    expect([back.setting?.paused, back.note]).toEqual([false, ENTRY_UNRECORDED])
    expect(both(s)).toEqual([false, true])
    await relays(s, true)
    expect(must(await s.save({ paused: true, can_send_to: ['aa'] })).note).toBe(ENTRY_UNRECORDED)
    await relays(s, false)
    rmSync(hook)
    expect(must(await s.save({ paused: true, can_send_to: ['aa', 'cc'] })).note).toBeNull()
    expect(history(s)).toBe(readFileSync(file(s), 'utf8'))
  })

  test('钩子卡住：点了就算数；这时别的保存等不到锁，请它重试、文件不动；放行以后立刻能改', async () => {
    const s = await start()
    const { pack } = await s.taken('派一下')
    const g = gate(s)
    const pausing = s.save({ paused: true })
    await g.held()
    expect(both(s)).toEqual([true, false])
    await relays(s, false)
    expect(codeIn(await s.nothing(() => s.route(pack, [send([1])])))).toBe('not_entry')
    const compose = async () => must(await s.chat.compose({ workspace: HERE }))
    expect((await compose()).default_to).toBeNull()
    const before = readFileSync(file(s), 'utf8')
    expect(await s.save()).toMatchObject({ error: { code: 'lock_timeout', kind: 'retryable' } })
    expect(readFileSync(file(s), 'utf8')).toBe(before)
    g.open()
    expect(must(await pausing).note).toBe(ENTRY_UNRECORDED)
    g.clear()
    expect(must(await s.save()).note).toBeNull()
    expect(both(s)).toEqual([false, false])
    ok(await s.route(pack, [send([1])]))
  })

  test('保存途中进程被杀：恢复已经算数，留下的暂存不挡住暂停；还卡着时暂停也立刻算数', async () => {
    for (const wait of [true, false]) {
      const s = await start()
      must(await s.save({ paused: true }))
      const g = gate(s)
      const code = `
        const { ok, readWorkspaceEntrySync, saveWorkspaceEntry } = await import('@raindown/core')
        const { home, ref } = JSON.parse(process.env.SAVE)
        const now = readWorkspaceEntrySync(home, ref)
        await saveWorkspaceEntry(home, ref, { ...now.entry, paused: false }, now.version, () => ok(null))`
      const child = Bun.spawn([process.execPath, '-e', code], {
        cwd: import.meta.dir,
        env: { ...process.env, SAVE: JSON.stringify({ home: s.env.home, ref: HERE }) },
      })
      await g.held()
      child.kill('SIGKILL')
      await child.exited
      const config = raindownPaths(s.env.home).config
      if (wait) {
        g.open()
        while (existsSync(join(config, '.git/index.lock'))) await Bun.sleep(5)
        g.clear()
      }
      expect(both(s)).toEqual([false, true])
      await relays(s, true)
      const r = must(await s.save({ paused: true }))
      expect([r.setting?.paused, r.note]).toEqual([true, wait ? null : ENTRY_UNRECORDED])
      expect(both(s)).toEqual([true, true])
      await relays(s, false)
    }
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

  test('字段没写、写空、太长：都说得出是第几个决定的哪一项', async () => {
    const s = await start()
    const { pack } = await s.taken('办')
    const { title: _, ...untitled } = send([1])
    for (const [actions, words] of [
      [[send([1]), send([1], 'cc', { title: '' })], '第 2 个决定请写标题'],
      [[send([1], 'aa', { title: '  ' })], '第 1 个决定请写标题'],
      [[untitled], '第 1 个决定请写标题'],
      [[send([1], 'aa', { title: '长'.repeat(500) })], '第 1 个决定的标题（title）：标题最多'],
      [[send([1]), { op: 'reply', msgs: [1], text: '' }], '第 2 个决定请写要说的话'],
      [[{ op: 'stop', msgs: [1] }], '第 1 个决定请写是哪张任务'],
      [[{ ...send([1]), sign_off: false }], '第 1 个决定的sign_off'],
      [[{ ...send([1]), more: 1 }], '第 1 个决定：'],
      [[{ op: 'nothing', msgs: [1] }], '第 1 个决定的要做什么'],
    ] as [object[], string][]) {
      const r = await s.nothing(() => s.route(pack, actions))
      expect([codeIn(r), r.body.error?.message]).toEqual([
        'invalid_arguments',
        expect.stringContaining(words),
      ])
      expect(r.text).not.toMatch(/Invalid|Too small|expected/)
    }
  })
})
