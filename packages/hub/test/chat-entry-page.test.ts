import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { playbookText } from '../../core/test/flow-def.ts'
import { writeText } from '../../core/test/helpers.ts'
import { codeIn, entryRig, HERE, send } from './entry-rig.ts'
import { must } from './ledger-helpers.ts'
import { bookText, commitAll } from './playbook-fixtures.ts'

/** 总入口派出的活按哪一页做法（add-playbook-flows 3.2）。 */

setDefaultTimeout(30_000)

const closes: (() => unknown)[] = []
afterEach(async () => {
  for (const close of closes.splice(0)) await close()
})
const start = async (o: Parameters<typeof entryRig>[0] = {}) => {
  const s = await entryRig(o)
  closes.push(s.close)
  const page = async (name: string, text: string) => {
    writeText(join(s.env.home, 'brain', 'skills', name, 'SKILL.md'), text)
    await commitAll(s.env.home)
  }
  const file = join(s.env.home, 'config', 'workspaces', 'demo-app.yaml')
  return {
    ...s,
    page,
    weekly: (o: Parameters<typeof bookText>[0] = {}) =>
      page('weekly-report', bookText({ reads: [], ...o })),
    /** 照手改过的样子换掉 `entry` 里的几行。 */
    written: (rows: string) =>
      writeFileSync(
        file,
        `${readFileSync(file, 'utf8').split('\nentry:')[0]}\nentry:\n  role: demo-bot\n${rows}`,
      ),
    text: () => readFileSync(file, 'utf8'),
  }
}
const RUNS = playbookText('weekly-report', {
  kind: 'weekly-report',
  every: { daily_at: '09:00' },
  post: 'writer',
  gives: [{ name: 'report', label: '周报', type: 'text', required: true }],
})

describe('设置', () => {
  test('选一页做法：存得下、读得回；升级前写的约定保存时去掉', async () => {
    const s = await start()
    await s.weekly()
    s.written('  deliverable: general\n  # 说明\n')
    expect(await s.entry.setting(HERE)).toMatchObject({ playbook: null, problem: null })
    must(await s.save({ playbook: 'weekly-report' }))
    expect(await s.entry.setting(HERE)).toMatchObject({ playbook: 'weekly-report', problem: null })
    expect(s.text()).not.toContain('deliverable')
    expect(s.text()).toContain('# 说明')
    must(await s.save())
    expect(s.text()).not.toContain('playbook')
  })

  test('会开成运行的、没有的、写坏的、别的项目的：不保存，写明原因', async () => {
    const s = await start()
    await s.page('weekly-report', RUNS)
    await s.page('broken', bookText({ name: 'broken', reads: [], extra: ['what: 1'] }))
    await s.page('theirs', bookText({ name: 'theirs', reads: [], workspace: 'ws/demo-site' }))
    const before = await s.entry.setting(HERE)
    for (const [playbook, why] of [
      ['weekly-report', '会开成一次运行'],
      ['nothing', '不在了'],
      ['broken', 'what'],
      ['theirs', '属于别的项目'],
    ] as const) {
      const r = await s.save({ playbook })
      expect([playbook, r.ok ? '' : r.error.message]).toEqual([
        playbook,
        expect.stringContaining(why),
      ])
    }
    expect(await s.entry.setting(HERE)).toEqual(before)
  })

  test('写着别的约定、两样都写、选的页删了、变成会开运行：各写明原因，别的设置没丢', async () => {
    const s = await start()
    await s.weekly()
    const why = async () => {
      const now = await s.entry.setting(HERE)
      expect(now).toMatchObject({ role: 'demo-bot', can_send_to: ['aa'] })
      return [now?.problem?.code, now?.problem?.message]
    }
    const said = (text: string) => ['playbook_unusable', expect.stringContaining(text)]
    s.written('  can_send_to: [aa]\n  deliverable: design-review\n')
    expect(await why()).toEqual(said('design-review 没有了'))
    s.written('  can_send_to: [aa]\n  deliverable: general\n  playbook: weekly-report\n')
    expect(await why()).toEqual(said('同时写了'))
    s.written('  can_send_to: [aa]\n  playbook: weekly-report\n')
    expect(await why()).toEqual([undefined, undefined])
    await s.page('weekly-report', RUNS)
    expect(await why()).toEqual(said('会开成一次运行'))
    s.written('  can_send_to: [aa]\n  playbook: gone\n')
    expect(await why()).toEqual(said('gone 不在了'))
  })
})

describe('派活', () => {
  type Rig = Awaited<ReturnType<typeof start>>
  /** aa 读得到全局的页。 */
  const ready = async (o: Parameters<typeof entryRig>[0] = {}) => {
    const s = await start(o)
    await s.weekly()
    s.role('aa', { workspaces: [HERE, 'ws/global'] })
    return s
  }
  /** 对话里派一张、替使用者建一张，都只指给 aa；返回两张各自固定的约定和做法，没建成的是原因。 */
  async function both(s: Rig) {
    const { pack } = await s.taken('写这周的周报')
    const out = []
    for (const run of [() => s.route(pack, [send([1])]), () => s.relay()]) {
      const seq = s.store.seq()
      const r = await run()
      const created = s.store.eventsAfter(seq, {}, 10).find((e) => e.type === 'task.created')
      if (created?.type !== 'task.created') out.push(r.body.error?.message)
      else {
        const { contract, deliverable, knowledge } = created.payload
        out.push([
          contract.assignee,
          deliverable?.name,
          knowledge && 'playbook' in knowledge ? knowledge.playbook?.id : undefined,
        ])
      }
    }
    // 没派成的那一轮回掉，不然下一次领不了新的。
    if (typeof out[0] === 'string') await s.report(pack, { status: 'reply', summary: '派不了' })
    return out
  }

  test('没选、写着自带的名字：用自带的通用约定；选了一页：两种都按那一页，指给谁不变', async () => {
    const s = await ready()
    expect(await both(s)).toEqual([
      ['aa', 'general', undefined],
      ['aa', 'general', undefined],
    ])
    s.written('  deliverable: review\n')
    expect((await both(s))[1]).toEqual(['aa', 'general', undefined])
    must(await s.save({ playbook: 'weekly-report' }))
    expect(await both(s)).toEqual([
      ['aa', 'weekly-report', 'skills/weekly-report'],
      ['aa', 'weekly-report', 'skills/weekly-report'],
    ])
  })

  test('写着自定义的、选的页删了、变成会开运行的：停在那里写明原因，不改用自带的；仍是总入口', async () => {
    const s = await ready()
    must(await s.save({ playbook: 'weekly-report' }))
    const first = { idempotency_key: 'k-old' }
    const old = (await s.relay(first)).body.data
    const stopped = async (says: string) => {
      const n = s.count()
      for (const said of await both(s)) expect(said).toContain(says)
      expect(s.count()).toBe(n)
      expect(s.entry.usable(HERE)?.role).toBe('demo-bot')
      // 以前建成的那张，原样重发仍拿得回来。
      expect((await s.relay(first)).body).toEqual({ ok: true, data: { ...old, created: false } })
    }
    await s.page('weekly-report', RUNS)
    await stopped('会开成一次运行')
    rmSync(join(s.env.home, 'brain', 'skills', 'weekly-report'), { recursive: true })
    await commitAll(s.env.home)
    await stopped('不在了')
    s.written('  deliverable: design-review\n')
    await stopped('design-review 没有了')
  })

  test('派出去的途中页的内容变了：这一张整份按取到的那一版，下一张按新的', async () => {
    let midway: (() => Promise<void>) | null = null
    const s = await ready({
      afterKnowledge: async () => {
        const run = midway
        midway = null
        await run?.()
      },
    })
    must(await s.save({ playbook: 'weekly-report' }))
    const ways = [
      async () => {
        const { pack } = await s.taken('写这周的周报')
        return () => s.route(pack, [send([1])])
      },
      async () => () => s.relay(),
    ]
    for (const [i, way] of ways.entries()) {
      const gives = [`{ name: more_${i}, label: 另外, type: evidence }`]
      const made = async (change: boolean) => {
        const run = await way()
        const seq = s.store.seq()
        if (change) midway = () => s.weekly({ gives })
        expect((await run()).status).toBeLessThan(300)
        expect(midway).toBeNull()
        const e = s.store.eventsAfter(seq, {}, 10).find((x) => x.type === 'task.created')
        if (e?.type !== 'task.created') throw new Error('没有建成')
        const { deliverable, knowledge } = e.payload
        const version =
          knowledge && 'playbook' in knowledge ? knowledge.playbook?.version : undefined
        return [JSON.stringify(deliverable).includes(`more_${i}`), version]
      }
      expect(await made(true)).toEqual([false, i + 1])
      expect(await made(false)).toEqual([true, i + 2])
    }
  })

  test('派出去的途中换了选的页：不建，说明可以重试；原样再来就按新选的', async () => {
    let midway: (() => Promise<void>) | null = null
    const s = await ready({
      afterKnowledge: async () => {
        const run = midway
        midway = null
        await run?.()
      },
    })
    await s.page('daily-report', bookText({ reads: [], name: 'daily-report' }))
    const { pack } = await s.taken('写这周的周报')
    const relayed = { idempotency_key: 'k-mid' }
    for (const run of [() => s.route(pack, [send([1])]), () => s.relay(relayed)]) {
      s.written('  playbook: weekly-report\n')
      midway = async () => s.written('  playbook: daily-report\n')
      expect(codeIn(await s.nothing(run))).toBe('hub_busy')
      const seq = s.store.seq()
      expect((await run()).status).toBeLessThan(300)
      const e = s.store.eventsAfter(seq, {}, 10).find((x) => x.type === 'task.created')
      expect(e?.type === 'task.created' && e.payload.contract.playbook).toBe('daily-report')
    }
  })

  test('接活的读不到那一页：不建，写明原因', async () => {
    const s = await start()
    await s.weekly()
    must(await s.save({ playbook: 'weekly-report' }))
    s.role('aa', { workspaces: [HERE] })
    const r = await s.nothing(() => s.relay())
    expect(codeIn(r)).toBe('pages_unreadable')
  })
})
