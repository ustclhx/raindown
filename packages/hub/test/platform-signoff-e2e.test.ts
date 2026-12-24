import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { PLATFORM_SIGN_OFF_TEXT } from '@raindown/core'
import {
  askData,
  asked,
  entry,
  record,
  type Sheet,
  says,
  signOffWorld,
  type World,
  withProbe,
} from './platform-signoff-fixtures.ts'
import { type ProbeTarget, startTarget } from './probe-target.ts'
import { cleanRoots } from './roles-fixtures.ts'
import { cardHtml, unescapeHtml } from './ui-fixtures.ts'
import { startReceiver, type WakeReceiver } from './wake-hub-fixtures.ts'
import { visibleText } from './web-wording.ts'

/**
 * 平台签收从 bot 交单走到任务完成（add-platform-signoff D7–D9）：真实的中枢、账本和登记，假的平台程序。
 * D9 的表一行一条；四种状态和撤回在网页上各走一次。读取不漏不重见 `platform-signoff-read.test.ts`。
 */

setDefaultTimeout(60_000)
const roots: string[] = []
const worlds: World[] = []
const targets: ProbeTarget[] = []
const receivers: WakeReceiver[] = []
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.stop()
  for (const t of targets.splice(0)) await t.close()
  for (const r of receivers.splice(0)) r.stop()
  cleanRoots(roots)
})
async function world(o: Parameters<typeof signOffWorld>[1] & { off?: boolean } = {}) {
  const w = await signOffWorld(roots, o)
  worlds.push(w)
  await w.start()
  await w.register()
  if (!o.off) await w.enable()
  return w
}
const back = (w: World, id: string, submission_id: string, reason = '点错了') =>
  w.user(`/v1/tasks/${id}/return`, { submission_id, reason })

describe('从交单到完成', () => {
  test('问了、点了通过：任务完成，写明在哪个平台、什么时候签的；之后不再读', async () => {
    const w = await world()
    const t = await w.submitted()
    expect(t.prompt).toContain(`${t.id} 第 1 版`)
    expect(await w.signOff(t.id)).toEqual({
      platform: '示例平台',
      last_read_at: null,
      problem: null,
      state: 'looking',
    })
    asked(w, t)
    await w.round()
    expect(await w.signOff(t.id)).toMatchObject({ state: 'asked', problem: null })
    expect((await w.signOff(t.id)).last_read_at).not.toBeNull()
    asked(w, t, says('e-2', t.at(2), 'e-1', '通过'))
    await w.round()
    const shown = await w.show(t.id)
    expect(shown.task.status).toBe('done')
    expect(shown.delivery.submissions[0].decision).toMatchObject({
      by: 'user',
      platform_answer: {
        bot: 'demo-bot',
        platform: '示例平台',
        item: 'i-1',
        ask: 'e-1',
        answer: 'e-2',
        asked_at: t.at(1),
        answered_at: t.at(2),
      },
    })
    expect(shown.delivery.platform_sign_off).toBeUndefined()
    const reads = w.reads().length
    await w.round()
    expect(w.reads().length).toBe(reads)
    expect(w.state()).toEqual({ version: 1, bots: {} })
  })

  test('写了意见：退回，写的话是修改意见；改好再交的新版另问一次', async () => {
    const w = await world()
    const t = await w.submitted()
    asked(w, t, says('e-2', t.at(2), 'e-1', '可以，但明天再发'))
    await w.round()
    const shown = await w.show(t.id)
    expect(shown.task.status).toBe('running')
    expect(shown.delivery.submissions[0].decision.text).toBe('可以，但明天再发')
    const second = await t.submit(t.claim_id, '明天再发')
    expect(second.prompt).toContain('第 2 版')
    asked(
      w,
      { ...t, at: second.at },
      says('e-2', second.at(2), 'e-1', '通过'),
      record('e-3', second.at(3), askData(second.prompt)),
      says('e-4', second.at(4), 'e-3', '通过'),
    )
    await w.round()
    expect(await w.status(t.id)).toBe('done')
  })
})

describe('各种情况（D9）', () => {
  test('换版、换人接手、取消、已在 Raindown 处理：旧题停止读取，旧答复不起作用', async () => {
    const w = await world()
    const ends: [string, string, (t: Sheet) => Promise<{ status: number }>][] = [
      [
        '换版',
        'verifying',
        async (t) => {
          await back(w, t.id, t.submission_id)
          await t.submit(t.claim_id, '第二稿')
          return { status: 200 }
        },
      ],
      [
        '换人',
        'queued',
        (t) =>
          w.user(`/v1/tasks/${t.id}/handoff`, {
            mode: 'release',
            seen_claim_id: t.claim_id,
            seen_submission_id: t.submission_id,
            stop_confirmed: true,
          }),
      ],
      ['取消', 'cancelled', (t) => w.user(`/v1/tasks/${t.id}/cancel`, { reason: '不做了' })],
      [
        '已签收',
        'done',
        (t) => w.user(`/v1/tasks/${t.id}/accept`, { submission_id: t.submission_id }),
      ],
    ]
    for (const [name, status, end] of ends) {
      const t = await w.submitted()
      asked(w, t)
      await w.round()
      expect([name, (await w.signOff(t.id)).state]).toEqual([name, 'asked'])
      expect([name, (await end(t)).status]).toEqual([name, 200])
      asked(w, t, says('e-2', t.at(2), 'e-1', '通过'))
      w.lists()
      const reads = w.reads().length
      await w.round()
      expect([name, await w.status(t.id)]).toEqual([name, status])
      // 换了版的还要找新版的题；其余的一条命令也不跑。
      if (name !== '换版') expect([name, w.reads().length]).toEqual([name, reads])
      expect((await w.events(t.id)).some((e) => 'platform_answer' in e.payload)).toBe(false)
      await w.user(`/v1/tasks/${t.id}/cancel`, {})
    }
  })

  test('签收后在平台上改口：不自动改；在 Raindown 撤回后，旧答复不会再签', async () => {
    const w = await world()
    const t = await w.submitted()
    const yes = says('e-2', t.at(2), 'e-1', '通过')
    asked(w, t, yes)
    await w.round()
    expect(await w.status(t.id)).toBe('done')
    asked(w, t, yes, says('e-3', t.at(3), 'e-1', '要改'))
    await w.round()
    expect(await w.status(t.id)).toBe('done')
    expect((await back(w, t.id, t.submission_id)).status).toBe(200)
    await w.round()
    expect(await w.status(t.id)).toBe('queued')
    const types = await w.types(t.id)
    expect(types.filter((x) => x === 'task.accepted')).toHaveLength(1)
  })

  test('bot 忘了问、改了题面、同一题问第二遍：留在"等你"，在 Raindown 点一次', async () => {
    const w = await world()
    const t = await w.submitted()
    w.lists(entry('i-1', { updatedAt: t.at(3), description: t.id }))
    w.records('i-1', [record('e-0', t.at(1), {})])
    await w.round()
    expect(await w.signOff(t.id)).toMatchObject({ state: 'looking', problem: null })
    const changed = t.prompt.replace('可以通过吗', '行不行')
    const extra = [{ label: '通过' }, { label: '要改', description: '会很慢' }]
    w.lists(entry('i-1', { updatedAt: t.at(9), description: t.id }))
    w.records(
      'i-1',
      [record('e-0', t.at(1), {})],
      [
        record('e-1', t.at(2), askData(changed)),
        says('e-2', t.at(3), 'e-1', '可以'),
        record('e-3', t.at(4), askData(t.prompt, extra)),
        says('e-4', t.at(5), 'e-3', '通过'),
      ],
    )
    await w.round()
    expect(await w.signOff(t.id)).toMatchObject({ state: 'looking' })
    // 终于照原文问了，又问了第二遍，本人答的是第二遍。
    w.lists(entry('i-1', { updatedAt: t.at(12), description: t.id }))
    w.records(
      'i-1',
      [record('e-0', t.at(1), {})],
      [record('e-4', t.at(5), {})],
      [
        record('e-5', t.at(6), askData(t.prompt)),
        record('e-6', t.at(7), askData(t.prompt)),
        says('e-7', t.at(8), 'e-6', '通过'),
      ],
    )
    await w.round()
    expect(await w.signOff(t.id)).toMatchObject({ state: 'asked' })
    expect(await w.status(t.id)).toBe('verifying')
    const mine = await w.user(`/v1/tasks/${t.id}/accept`, { submission_id: t.submission_id })
    expect(mine.status).toBe(200)
    await w.round()
    expect(await w.status(t.id)).toBe('done')
  })

  test('没启用（平台分不清本人和 bot）：没有题面，答了也不认；普通任务照样自动完成', async () => {
    const w = await world({ off: true })
    const t = await w.submitted()
    expect(t.receipt).not.toHaveProperty('ask_owner')
    expect(await w.signOff(t.id)).toBeUndefined()
    const prompt = `签收 Raindown 任务 ${t.id} 第 1 版结果（目标：「把示例页面发布出去」），可以通过吗？`
    asked(w, { ...t, prompt }, says('e-2', t.at(2), 'e-1', '通过'))
    await w.round()
    expect(await w.status(t.id)).toBe('verifying')
    expect([w.reads(), existsSync(w.statePath)]).toEqual([[], false])
    const plain = await w.submitted({ owner_sign_off: false })
    expect(plain.receipt.state).toBe('auto_accepted')
    // 之后才启用：启用之前交的这一版仍不认（D7）。
    await w.enable()
    await w.round()
    expect([await w.status(t.id), w.reads()]).toEqual(['verifying', []])
    expect(await w.signOff(t.id)).toBeUndefined()
    // 原样重发，回执也不让 bot 去问一道不会读的题；之后交的才有。
    const again = await t.submit()
    expect(again.submission_id).toBe(t.submission_id)
    expect(again.receipt).toMatchObject({ duplicate: true, waiting: 'owner' })
    expect(again.receipt).not.toHaveProperty('ask_owner')
    expect((await w.submitted()).receipt).toHaveProperty('ask_owner')
  })

  test('选"要改"引起的退回不叫醒 bot；撤回叫醒一次', async () => {
    const rx = startReceiver()
    receivers.push(rx)
    const w = await world({ wake: { url: rx.url('aa'), pickup_minutes: 60 } })
    const t = await w.submitted()
    await rx.nth('aa', 1)
    asked(w, t, says('e-2', t.at(2), 'e-1', '要改'))
    await w.round()
    const shown = await w.show(t.id)
    expect(shown.task.status).toBe('running')
    expect(shown.delivery.submissions[0].decision.text).toContain('具体意见见平台')
    const second = await t.submit(t.claim_id, '第二稿')
    asked(w, { ...second, id: t.id }, says('e-2', second.at(2), 'e-1', '通过'))
    await w.round()
    expect(await w.status(t.id)).toBe('done')
    expect(rx.count('aa')).toBe(1)
    expect((await back(w, t.id, second.submission_id)).status).toBe(200)
    await rx.nth('aa', 2)
    await w.round()
    expect(rx.count('aa')).toBe(2)
  })
})

describe('网页上', () => {
  const plain = (html: string) => visibleText(unescapeHtml(html)).replace(/\s+/g, ' ')

  test('四种状态各走一次：任务页和看板写的就是那一句', async () => {
    let code = 500
    const target = await startTarget((_q, res) => {
      res.statusCode = code
      res.end('ok')
    })
    targets.push(target)
    target.hold()
    const w = await world({ prepare: withProbe(target.url()) })
    const t = await w.submitted({ deliverable: 'probed' })
    const web = await w.browser()
    const reads = async (state: keyof typeof PLATFORM_SIGN_OFF_TEXT) => {
      expect(await w.signOff(t.id)).toMatchObject({ state, problem: null })
      const { full, short } = PLATFORM_SIGN_OFF_TEXT[state]
      expect(plain(await web.get(`/ui/tasks/${t.id}`))).toContain(full('示例平台'))
      expect(plain(cardHtml(await web.get('/ui/board'), t.id))).toContain(short('示例平台'))
    }
    await reads('looking')
    asked(w, t)
    await w.round()
    await reads('asked')
    asked(w, t, says('e-2', t.at(2), 'e-1', '通过'))
    await w.round()
    await reads('waiting_evidence')
    target.release()
    await w.evidence().idle()
    await w.round()
    await reads('evidence_failed')
    code = 200
    expect((await w.user(`/v1/tasks/${t.id}/evidence`, {})).status).toBe(200)
    await w.evidence().idle()
    // 查通过了、平台还没再读：不再说没通过。
    await reads('waiting_evidence')
    await w.round()
    expect(await w.status(t.id)).toBe('done')
    expect(plain(await web.get(`/ui/tasks/${t.id}`))).toContain('已在 示例平台 上签收')
  })

  test('平台上签收，从网页表单撤回：任务回到待领，写明撤回的是哪个平台上的签收', async () => {
    const w = await world()
    const t = await w.submitted()
    asked(w, t, says('e-2', t.at(2), 'e-1', '通过'))
    await w.round()
    const web = await w.browser()
    const page = `/ui/tasks/${t.id}`
    const html = await web.get(page)
    expect(html).toContain('撤回签收')
    expect(html).toContain(`value="${t.submission_id}"`)
    const _submission = t.submission_id
    expect(await web.post(`${page}/return`, { _submission, _reason: '不是我点的' })).toBe(303)
    expect(await w.status(t.id)).toBe('queued')
    expect(plain(await web.get(page))).toContain('你撤回了在 示例平台 上的签收，原因：“不是我点的”')
    await w.round()
    expect(await w.status(t.id)).toBe('queued')
  })
})
