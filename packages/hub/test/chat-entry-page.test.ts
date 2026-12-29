import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { playbookText } from '../../core/test/flow-def.ts'
import { writeText } from '../../core/test/helpers.ts'
import { entryRig, HERE } from './entry-rig.ts'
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
