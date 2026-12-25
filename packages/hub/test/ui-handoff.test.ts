import { afterEach, describe, expect, test } from 'bun:test'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sweepExpiredClaims } from '../src/delivery/expiry.ts'
import { sha256Hex } from '../src/index.ts'
import { WS } from './delivery-fixtures.ts'
import { stepClock } from './ledger-helpers.ts'
import { credId, roleSecret } from './roles-fixtures.ts'
import { boardCards, cardHtml, type UiEnv, uiEnv } from './ui-fixtures.ts'

/**
 * 任务页的换手区、到期、三行记录与重试取消的说明（add-role-claims 第 10A 节；task-board-web "任务页"的
 * Scenario，task-handoff 的网页部分）。角色经真实路由与凭据调用：凭据 1、4 是 helper（代交），2 是 bot，
 * 3 是 bot2。
 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
const START = Date.parse('2026-12-20T10:00:00.000Z')
const pad = (n: number) => String(n).padStart(2, '0')
/** 页面上截止时间的写法：本地时区的年月日时分。 */
const absolute = (iso: string) => {
  const d = new Date(iso)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
async function setup(clock?: ReturnType<typeof stepClock>) {
  const e = await uiEnv({ roles: true, ...(clock ? { clock } : {}) })
  envs.push(e)
  return e
}

const roleClaim = async (e: UiEnv, n: number, id: string) => {
  const r = await e.roleCall(n, 'POST', `/v1/tasks/${id}/claim`, {})
  if (r.status !== 200) throw new Error(r.text)
  return r.body.data.claim.claim_id as string
}
const roleSubmit = async (e: UiEnv, n: number, id: string, claimId: string, output = '第一版') => {
  const r = await e.roleCall(n, 'POST', `/v1/tasks/${id}/report`, {
    claim_id: claimId,
    status: 'ready',
    summary: '整理好了',
    fields: { output },
  })
  if (r.status !== 200) throw new Error(r.text)
  return r.body.data.submission.submission_id as string
}
/** 中枢接口（使用者身份）；`e.post` 是网页表单。 */
const api = (e: UiEnv, path: string, body: Record<string, unknown> = {}) => e.e.post(path, body)

/** 页面上换手表单的片段。 */
const handoffForm = (html: string) => {
  const start = html.indexOf('data-form="handoff"')
  if (start < 0) return null
  return html.slice(start, html.indexOf('</form>', start))
}
const hasStopBox = (html: string) => (handoffForm(html) ?? '').includes('name="stop_confirmed"')

/** 照页面上的换手表单提交（隐藏字段原样回传）。 */
async function submitHandoff(
  e: UiEnv,
  id: string,
  html: string,
  fields: { mode: string; to?: string; stop?: boolean; note?: string },
) {
  const form = handoffForm(html)
  if (form === null) throw new Error('页面上没有换手表单')
  const seenClaim = /name="seen_claim_id" value="([^"]*)"/.exec(form)?.[1] ?? ''
  const seenSub = /name="seen_submission_id" value="([^"]*)"/.exec(form)?.[1]
  return e.post(`/ui/tasks/${id}/handoff`, {
    seen_claim_id: seenClaim,
    ...(seenSub ? { seen_submission_id: seenSub } : {}),
    mode: fields.mode,
    ...(fields.to ? { to: fields.to } : {}),
    ...(fields.stop ? { stop_confirmed: 'yes' } : {}),
    ...(fields.note ? { note: fields.note } : {}),
  })
}
/** 从某个标记起到结束标记为止的一段 HTML。 */
const block = (html: string, start: string, end: string) => {
  const from = html.indexOf(start)
  if (from < 0) throw new Error(`页面上没有 ${start}`)
  return html.slice(from, html.indexOf(end, from))
}
const page = async (e: UiEnv, id: string) => {
  const p = await e.get(`/ui/tasks/${id}`)
  expect(p.status).toBe(200)
  return p.html
}

describe('到期的任务', () => {
  test('页首写明等你安排，没有回复框；没勾确认提交被拦下；勾上后转给另一个角色成功', async () => {
    const clock = stepClock(START, 0)
    const e = await setup(clock)
    const task = await e.create()
    await roleClaim(e, 2, task.id)
    clock.advance(61 * 60_000)
    expect(sweepExpiredClaims(e.store, clock)).toBe(1)
    await e.reactor?.idle()

    const board = await e.get('/ui/board')
    expect(boardCards(board.html).find((c) => c.id === task.id)?.column).toBe('waiting_you')
    expect(cardHtml(board.html, task.id)).toContain(`href="/ui/tasks/${task.id}#actions"`)
    const inbox = await e.get('/ui/inbox')
    expect(inbox.html).toContain(`href="/ui/tasks/${task.id}#handoff"`)
    expect(inbox.html).toContain('去任务页换手')

    const html = await page(e, task.id)
    expect(html).toContain('领取已到截止时间，等你安排')
    expect(html).toContain('data-expired="true"')
    expect(html).not.toContain('data-form="reply"')
    expect(html).toContain('id="handoff"')
    expect(hasStopBox(html)).toBe(true)
    expect(html).toContain('data-handoff-promise')
    for (const role of ['bot', 'bot2', 'helper']) {
      expect(handoffForm(html)).toContain(`<option value="${role}"`)
    }
    expect(html).toContain('上一位是自动评审。')

    const seq = e.store.seq()
    const unconfirmed = await submitHandoff(e, task.id, html, {
      mode: 'reassign',
      to: 'bot2',
      note: '接着做',
    })
    expect(unconfirmed.status).toBe(409)
    expect(unconfirmed.html).toContain('请先确认它已经停下')
    expect(unconfirmed.html).toContain('接着做')
    expect(unconfirmed.html).toMatch(/<option value="bot2" selected/)
    expect(handoffForm(unconfirmed.html)).not.toContain('checked')
    expect(e.store.seq()).toBe(seq)

    // 到期后新打开的页面用的是同一个最近领取编号，这是合法的。
    const ok = await submitHandoff(e, task.id, html, { mode: 'reassign', to: 'bot2', stop: true })
    expect([ok.status, ok.location]).toEqual([303, `/ui/tasks/${task.id}`])
    expect(e.store.activeClaim(task.id)?.claimant).toBe('role:bot2')
  })
})

describe('放回之后再转不用再勾', () => {
  test('勾选确认后放回，再在新页面上转给别人：没有勾选框，提交成功', async () => {
    const e = await setup()
    const task = await e.create()
    await roleClaim(e, 2, task.id)
    const first = await page(e, task.id)
    expect(hasStopBox(first)).toBe(true)
    const released = await submitHandoff(e, task.id, first, { mode: 'release', stop: true })
    expect(released.status).toBe(303)
    expect(e.store.getTask(task.id)?.status).toBe('queued')
    const second = await page(e, task.id)
    expect(hasStopBox(second)).toBe(false)
    expect(second).not.toContain('data-handoff-promise')
    const moved = await submitHandoff(e, task.id, second, { mode: 'reassign', to: 'bot2' })
    expect(moved.status).toBe(303)
    expect(e.store.activeClaim(task.id)?.claimant).toBe('role:bot2')
  })

  test('到期后放回再转给别人：放回时确认一次，转给别人时没有勾选框，最近领取编号仍是到期的那条', async () => {
    const clock = stepClock(START, 0)
    const e = await setup(clock)
    const task = await e.create()
    const claimId = await roleClaim(e, 2, task.id)
    clock.advance(61 * 60_000)
    expect(sweepExpiredClaims(e.store, clock)).toBe(1)
    await e.reactor?.idle()
    const expired = await page(e, task.id)
    expect(hasStopBox(expired)).toBe(true)
    const released = await submitHandoff(e, task.id, expired, { mode: 'release', stop: true })
    expect(released.status).toBe(303)
    expect(e.store.getTask(task.id)?.status).toBe('queued')
    const queued = await page(e, task.id)
    expect(hasStopBox(queued)).toBe(false)
    expect(queued).not.toContain('data-handoff-promise')
    expect(handoffForm(queued)).toContain(`name="seen_claim_id" value="${claimId}"`)
    const moved = await submitHandoff(e, task.id, queued, { mode: 'reassign', to: 'bot2' })
    expect(moved.status).toBe(303)
    expect(e.store.activeClaim(task.id)?.claimant).toBe('role:bot2')
  })

  test('角色报失败后重试：重试旁写明风险，重试后转给别人不用勾', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await roleClaim(e, 2, task.id)
    const failed = await e.roleCall(2, 'POST', `/v1/tasks/${task.id}/report`, {
      claim_id: claimId,
      status: 'failed',
      summary: '做不下去',
      reason: '缺权限',
    })
    expect(failed.status).toBe(200)
    const html = await page(e, task.id)
    expect(html).toContain(
      '它自己报了失败，通常表示它已经停下；但它如果其实还在运行，重试后可能和新的处理方同时改同一份内容。',
    )
    expect(html).toContain('data-form="retry"')
    expect(handoffForm(html)).toBeNull()
    const retried = await e.post(`/ui/tasks/${task.id}/retry`)
    expect([retried.status, retried.location]).toEqual([303, `/ui/tasks/${task.id}`])
    expect(e.store.getTask(task.id)?.status).toBe('queued')
    const after = await page(e, task.id)
    expect(hasStopBox(after)).toBe(false)
    const moved = await submitHandoff(e, task.id, after, { mode: 'reassign', to: 'bot2' })
    expect(moved.status).toBe(303)
    expect(e.store.activeClaim(task.id)?.claimant).toBe('role:bot2')
  })
})

describe('陈旧的换手', () => {
  test('两个窗口：第一个转给 B 后，第二个的提交被拒，重渲染没有勾选、带新的领取编号，B 仍持有', async () => {
    const e = await setup()
    const task = await e.create()
    await roleClaim(e, 2, task.id)
    const w1 = await page(e, task.id)
    const w2 = await page(e, task.id)
    const a = await submitHandoff(e, task.id, w1, { mode: 'reassign', to: 'bot2', stop: true })
    expect(a.status).toBe(303)
    const bClaim = e.store.activeClaim(task.id)?.claim_id
    const seq = e.store.seq()
    const b = await submitHandoff(e, task.id, w2, {
      mode: 'reassign',
      to: 'helper',
      stop: true,
      note: '第二个窗口',
    })
    expect(b.status).toBe(409)
    expect(b.html).toContain(
      '这张任务在你打开页面之后变了，这次没有换手。请刷新页面，看清最新状态后再操作',
    )
    expect(hasStopBox(b.html)).toBe(true)
    expect(handoffForm(b.html)).not.toContain('checked')
    expect(handoffForm(b.html)).toContain(`name="seen_claim_id" value="${bClaim}"`)
    expect(b.html).toContain('第二个窗口')
    expect(e.store.seq()).toBe(seq)
    expect(e.store.activeClaim(task.id)?.claimant).toBe('role:bot2')
    expect(e.types(task.id).filter((t) => t === 'task.handed_off')).toHaveLength(1)
  })

  test('重复提交：同一张"转给 B"的表单发两次，第二次被拒，没有第二条领取', async () => {
    const e = await setup()
    const task = await e.create()
    await roleClaim(e, 2, task.id)
    const html = await page(e, task.id)
    const first = await submitHandoff(e, task.id, html, {
      mode: 'reassign',
      to: 'bot2',
      stop: true,
    })
    const second = await submitHandoff(e, task.id, html, {
      mode: 'reassign',
      to: 'bot2',
      stop: true,
    })
    expect([first.status, second.status]).toEqual([303, 409])
    expect(e.store.taskClaims(task.id)).toHaveLength(2)
  })

  test('编号对不上：打开页面后角色交了结果单，旧页面接管被拒；刷新后带上结果单编号再接管成功并作废它', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await roleClaim(e, 2, task.id)
    const old = await page(e, task.id)
    expect(handoffForm(old)).not.toContain('seen_submission_id')
    const sid = await roleSubmit(e, 2, task.id, claimId)
    const seq = e.store.seq()
    const stale = await submitHandoff(e, task.id, old, { mode: 'takeover', stop: true })
    expect(stale.status).toBe(409)
    expect(stale.html).toContain('请刷新页面，看清最新状态后再操作')
    expect(handoffForm(stale.html)).toContain(`name="seen_submission_id" value="${sid}"`)
    expect(e.store.seq()).toBe(seq)
    expect(e.store.getTask(task.id)?.status).toBe('verifying')
    const ok = await submitHandoff(e, task.id, stale.html, { mode: 'takeover', stop: true })
    expect([ok.status, ok.location]).toEqual([303, `/ui/tasks/${task.id}?voided=${sid}`])
    const after = await e.get(ok.location ?? '')
    expect(after.html).toContain(`data-voided="${sid}"`)
    expect(after.html).toContain(`原来那份结果单作废了，不能再签收或退回`)
    expect(after.html).toMatch(new RegExp(`data-submission-id="${sid}" data-state="void"`))
    expect(after.html).toContain('已作废（换手）')
    // 不带结果票的普通打开不再显示这条提示。
    expect(await page(e, task.id)).not.toContain('data-voided=')
  })

  test('退回后重交，旧页面接管被拒；刷新后作废的是新的那份', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await roleClaim(e, 2, task.id)
    const s1 = await roleSubmit(e, 2, task.id, claimId)
    const w2 = await page(e, task.id)
    expect(handoffForm(w2)).toContain(`name="seen_submission_id" value="${s1}"`)
    expect(
      (await api(e, `/v1/tasks/${task.id}/return`, { submission_id: s1, reason: '再改改' })).status,
    ).toBe(200)
    const s2 = await roleSubmit(e, 2, task.id, claimId, '第二版')
    const seq = e.store.seq()
    const stale = await submitHandoff(e, task.id, w2, { mode: 'takeover', stop: true })
    expect(stale.status).toBe(409)
    expect(stale.html).toContain(
      '这张任务在你打开页面之后变了，这次没有换手。请刷新页面，看清最新状态后再操作',
    )
    expect(handoffForm(stale.html)).not.toContain('checked')
    expect(e.store.seq()).toBe(seq)
    expect(e.store.getTask(task.id)?.status).toBe('verifying')
    expect(e.store.taskSubmissions(task.id).find((x) => x.submission_id === s2)?.state).not.toBe(
      'void',
    )
    const ok = await submitHandoff(e, task.id, await page(e, task.id), {
      mode: 'takeover',
      stop: true,
    })
    expect(ok.location).toBe(`/ui/tasks/${task.id}?voided=${s2}`)
    expect((await e.get(ok.location ?? '')).html).toContain(`data-voided="${s2}"`)
  })
})

describe('三行记录与每份结果单各写谁交的', () => {
  test('自动化角色交的被退回，接管后转给助手、助手代交、本人签收；页面不出现凭据明文与摘要', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await roleClaim(e, 2, task.id)
    const s1 = await roleSubmit(e, 2, task.id, claimId)
    expect(
      (await api(e, `/v1/tasks/${task.id}/return`, { submission_id: s1, reason: '再改改' })).status,
    ).toBe(200)

    // 接管（要确认 bot 停手），做完后转给自己带的助手（上一位是本人，不用确认）。
    const running = await page(e, task.id)
    expect(hasStopBox(running)).toBe(true)
    expect(running).toContain('Raindown 不会停掉正在运行的工具')
    const scope = block(running, 'data-cancel-scope', '</form>')
    expect(scope).toContain('停手确认只管这一张任务')
    expect(scope).toContain('另建任务去改同一份内容')
    expect(scope).toContain('不会拦着两边同时改')
    expect(
      (await submitHandoff(e, task.id, running, { mode: 'takeover', stop: true })).status,
    ).toBe(303)
    const mine = await page(e, task.id)
    expect(mine).toContain('<span data-record="handled">你本人</span>')
    expect(hasStopBox(mine)).toBe(false)
    expect(mine).not.toContain('data-handoff-promise')
    const moved = await submitHandoff(e, task.id, mine, {
      mode: 'reassign',
      to: 'helper',
      note: '内容已改好，请按约定交结果',
    })
    expect(moved.status).toBe(303)
    const helperClaim = e.store.activeClaim(task.id)?.claim_id ?? ''
    const s2 = await roleSubmit(e, 1, task.id, helperClaim)
    expect((await api(e, `/v1/tasks/${task.id}/accept`, { submission_id: s2 })).status).toBe(200)

    const html = await page(e, task.id)
    const who = (sid: string) =>
      new RegExp(`data-submitted-by="${sid}">([^<]+) · <`).exec(html)?.[1]?.split('：').at(-1)
    expect(who(s1)).toBe('自动评审（角色自己交）')
    // 当前这份是谁交的只写在三行里，结果单下面不再写一遍。
    expect(html).toContain('<span data-record="submitted">写作助手（代你交）</span>')
    expect(html).not.toMatch(new RegExp(`data-submitted-by="${s2}">[^/]*写作助手`))
    expect(html).toMatch(/<span data-record="handled">写作助手/)
    expect(html).toContain('<span data-record="signed">你本人（本人确认，由助手代交）</span>')
    // 哪份凭据交的，写在页尾"编号"里对应的那份结果单旁边。
    const cred = (sid: string) =>
      new RegExp(`data-credential="${sid}">[^<]*<code[^>]*>([^<]+)<`).exec(html)?.[1]
    expect([cred(s1), cred(s2)]).toEqual([credId(2), credId(1)])
    for (const n of [1, 2]) {
      expect(html).not.toContain(roleSecret(n))
      expect(html).not.toContain(sha256Hex(roleSecret(n)))
    }
    // 结束了：没有换手区和动作按钮。
    expect(handoffForm(html)).toBeNull()
    for (const p of ['/ui/board', '/ui/inbox']) {
      const other = (await e.get(p)).html
      for (const n of [1, 2]) {
        expect(other).not.toContain(roleSecret(n))
        expect(other).not.toContain(sha256Hex(roleSecret(n)))
      }
    }
  })

  test('换手区显示上一位最近调用和换手后被拒的次数；本人领的任务不显示停手说明', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await roleClaim(e, 2, task.id)
    const before = await page(e, task.id)
    expect(before).toContain('data-previous-call')
    expect(before).toContain('它最近一次联系 Raindown：')
    expect(before).toContain('换手不会自动停掉正在运行的工具')
    expect(block(before, 'data-stop-hint', '</p>')).toContain('请先关掉它的会话。')
    expect(before).toContain('换手能保证什么、不能保证什么')
    // 先选角色，再写留言。
    expect(before.indexOf('name="to"')).toBeGreaterThan(0)
    expect(before.indexOf('name="to"')).toBeLessThan(before.indexOf('name="note"'))
    expect(before).toContain('旧的领取不能再往 Raindown 写任何东西')
    expect(before).toContain('“已停下”是否属实，Raindown 没法核实')
    expect((await submitHandoff(e, task.id, before, { mode: 'takeover', stop: true })).status).toBe(
      303,
    )
    for (let i = 0; i < 3; i++) {
      const r = await e.roleCall(2, 'POST', `/v1/tasks/${task.id}/report`, {
        claim_id: claimId,
        status: 'ready',
        summary: '整理好了',
        fields: { output: '见共享文档第三节' },
      })
      expect(r.status).toBe(409)
    }
    const after = await page(e, task.id)
    expect(after).toContain(`data-rejected="${claimId}"`)
    expect(after).toContain('换手后，旧的一方又来写了 3 次，都被拒收（最近一次')
    expect(after).not.toContain('data-handoff-promise')
    // 有换手区时只在换手区出现一次，领取记录里不重复。
    expect(after.split(`data-rejected="${claimId}"`).length - 1).toBe(1)
    expect(block(after, 'data-section="claims"', '</details>')).not.toContain('data-rejected')

    const own = await e.create()
    await e.claim(own.id)
    const ownPage = await page(e, own.id)
    expect(hasStopBox(ownPage)).toBe(false)
    expect(ownPage).not.toContain('data-handoff-promise')
    expect(ownPage).toContain('同一个角色接了几个工具时，它们共用这次领取')
  })
  test('任务已签收后旧领取又来写：被拒收的一行显示在领取记录里对应那条领取旁边、只出现一次；不登录的请求和角色凭据都读不到', async () => {
    const e = await setup()
    const task = await e.create()
    const oldClaim = await roleClaim(e, 2, task.id)
    const before = await page(e, task.id)
    expect((await submitHandoff(e, task.id, before, { mode: 'takeover', stop: true })).status).toBe(
      303,
    )
    const mine = e.store.activeClaim(task.id)?.claim_id ?? ''
    expect(mine).not.toBe('')
    const done = await api(e, `/v1/tasks/${task.id}/report`, {
      claim_id: mine,
      status: 'ready',
      summary: '我接着做完了',
      fields: { output: '见共享文档' },
    })
    expect(done.status).toBe(200)
    const sid = done.body.data.submission.submission_id as string
    expect((await api(e, `/v1/tasks/${task.id}/accept`, { submission_id: sid })).status).toBe(200)
    const late = await e.roleCall(2, 'POST', `/v1/tasks/${task.id}/report`, {
      claim_id: oldClaim,
      status: 'ready',
      summary: '迟到的结果',
      fields: { output: 'x' },
    })
    expect([late.status, late.body.error?.code]).toEqual([409, 'claim_inactive'])

    const html = await page(e, task.id)
    expect(handoffForm(html)).toBeNull()
    const claims = block(html, 'data-section="claims"', '</section>')
    const item = block(claims, `data-claim-id="${oldClaim}"`, '</li>')
    expect(item).toContain(`data-rejected="${oldClaim}"`)
    expect(item).toContain('换手后，旧的一方又来写了 1 次，都被拒收（最近一次')
    expect(html.split(`data-rejected="${oldClaim}"`).length - 1).toBe(1)
    expect(block(claims, `data-claim-id="${mine}"`, '</li>')).not.toContain('data-rejected')

    const anon = await e.get(`/ui/tasks/${task.id}`, { cookie: null })
    expect(anon.status).not.toBe(200)
    expect(anon.html).not.toContain('data-rejected')
    const asRole = await e.roleCall(2, 'GET', `/v1/tasks/${task.id}`)
    expect(asRole.status).toBe(200)
    expect(asRole.text).not.toContain('又来写')
    expect(asRole.text).not.toContain('"rejected":[{')
  })
})

describe('任务页的其他变化', () => {
  test('网页建任务表单带 trial 字段：拒绝、不建任务、账本序号不变', async () => {
    const e = await setup()
    const form = await e.get('/ui/tasks/new')
    const seq = e.store.seq()
    const r = await e.post('/ui/tasks', {
      _key: e.hidden(form.html, '_key'),
      workspace: WS,
      goal: '想混进试单',
      deliverable: 'general',
      context: '',
      parent: '',
      trial: 'tr-0123456789ab',
    })
    expect(r.status).toBe(400)
    expect(r.html).toContain('表单里有 1 项不认识的内容，任务没有创建')
    expect(e.store.seq()).toBe(seq)
    expect(e.store.listTasks({ limit: -1 })).toHaveLength(0)
  })

  test('领取记录显示截止时间与是否由你指派；托管任务页写"执行配置与工具"', async () => {
    const e = await setup()
    const task = await e.create()
    await roleClaim(e, 2, task.id)
    const html = await page(e, task.id)
    expect(html).toContain('data-due-at')
    const moved = await submitHandoff(e, task.id, html, {
      mode: 'reassign',
      to: 'bot2',
      stop: true,
    })
    expect(moved.status).toBe(303)
    expect(await page(e, task.id)).toContain('（由你指派）')
    const { task: managed } = await e.managedLease()
    const m = await page(e, managed.id)
    expect(m).toContain('执行配置与工具')
    expect(m).not.toContain('角色与执行器')
  })

  test('有角色读不出来：换手和新建任务都写明，不说还没有能进这个项目的角色', async () => {
    const e = await setup()
    const task = await e.create()
    const fine = await page(e, task.id)
    expect(fine).not.toContain('data-roles-unread')
    const dir = join(e.home, 'config', 'principals')
    for (const f of readdirSync(dir)) writeFileSync(join(dir, f), 'name: [\n')
    const broken = await page(e, task.id)
    expect(broken).toContain('有角色现在读不出来')
    expect(broken).not.toContain('还没有能进这个项目的角色')
    expect((await e.get('/ui/tasks/new')).html).toContain('有角色现在读不出来')
  })

  test('上级任务显示它的目标并能点开，不显示编号', async () => {
    const e = await setup()
    const parent = await e.create()
    const form = await e.get('/ui/tasks/new')
    const made = await e.post('/ui/tasks', {
      _key: e.hidden(form.html, '_key'),
      workspace: WS,
      goal: '跟着上一张做',
      deliverable: 'general',
      context: '',
      parent: parent.id,
    })
    expect(made.status).toBe(303)
    const { html } = await e.get(made.location ?? '')
    const link = new RegExp(`<a [^>]*href="/ui/tasks/${parent.id}"[^>]*>([^<]*)</a>`).exec(html)
    expect(link?.[1]).toBe(parent.contract.goal)
  })

  test('截止时间写成年月日时分：未来半小时、已经过期、没有截止时间', async () => {
    const clock = stepClock(START, 0)
    const e = await setup(clock)
    // bot2 的领取时长是 30 分钟：截止在将来，不能写成"刚刚"。
    const task = await e.create()
    await roleClaim(e, 3, task.id)
    const due = e.store.activeClaim(task.id)?.due_at ?? ''
    expect(Date.parse(due) - clock.peek()).toBe(30 * 60_000)
    const time = `<time datetime="${due}">${absolute(due)}</time>`
    const html = await page(e, task.id)
    expect(html).toContain(`<span data-due-at="${due}">${time}</span>`)
    // 正在做的这一次，截止时间只在"目标与约定"里写一次。
    expect(html.split(time)).toHaveLength(2)
    // 过期之后：领取记录里仍是同一个绝对时间。
    clock.advance(31 * 60_000)
    expect(sweepExpiredClaims(e.store, clock)).toBe(1)
    const after = await page(e, task.id)
    expect(after).toContain(`· 截止 ${time}`)
    expect(after).not.toContain('data-due-at=')
    // 本人领取没有截止时间。
    const own = await e.create()
    await e.claim(own.id)
    const mine = await page(e, own.id)
    expect(mine).not.toContain('data-due-at')
    expect(mine).not.toContain('截止')
  })

  test('删除角色后从受影响分组回到任务：换手区仍显示它原来的最近调用时间和标识', async () => {
    const e = await setup()
    const task = await e.create()
    await roleClaim(e, 3, task.id)
    const before = await page(e, task.id)
    const used =
      /data-previous-call[^>]*>[^<]*它最近一次联系 Raindown：<time datetime="([^"]+)"/.exec(
        before,
      )?.[1]
    expect(used).toBeTruthy()
    const removed = await e.post('/ui/roles/bot2/remove')
    expect(removed.status).toBe(303)
    const result = await e.get(removed.location ?? '')
    const link = new RegExp(`href="(/ui/tasks/${task.id}#handoff)"`).exec(result.html)?.[1]
    expect(link).toBeTruthy()
    const after = (await e.get((link ?? '').replace('#handoff', ''))).html
    expect(after).toContain('上一位是bot2')
    expect(after).toContain(`它最近一次联系 Raindown：<time datetime="${used}"`)
    expect(after).not.toContain('还没有它联系 Raindown 的记录')
  })

  test('试单任务页：没有换手区、重试和取消', async () => {
    const e = await setup()
    const r = e.trials ? await e.trials.start('bot') : null
    if (!r?.ok) throw new Error('试单没建成')
    const html = await page(e, r.data.main_task_id)
    expect(handoffForm(html)).toBeNull()
    expect(html).not.toContain('data-form="retry"')
    expect(html).not.toContain('data-form="cancel"')
  })
})

describe('换手与重试入口的安全做法', () => {
  test('跨站请求与没有会话：拒绝，不读表单、不写账本', async () => {
    const e = await setup()
    const task = await e.create()
    await roleClaim(e, 2, task.id)
    const html = await page(e, task.id)
    const seenClaim = /name="seen_claim_id" value="([^"]*)"/.exec(html)?.[1] ?? ''
    const seq = e.store.seq()
    for (const path of [`/ui/tasks/${task.id}/handoff`, `/ui/tasks/${task.id}/retry`]) {
      const fields = { seen_claim_id: seenClaim, mode: 'takeover', stop_confirmed: 'yes' }
      expect((await e.post(path, fields, { origin: 'https://evil.example' })).status).toBe(403)
      expect((await e.post(path, fields, { origin: null })).status).toBe(403)
      const anon = await e.post(path, fields, { cookie: null })
      expect(anon.status).toBe(401)
      expect(anon.html).not.toContain('整理上周的反馈')
    }
    expect(e.store.seq()).toBe(seq)
    expect(e.store.activeClaim(task.id)?.claimant).toBe('role:bot')
  })

  test('重试重复提交：第二次不再放回，只有一次重试', async () => {
    const e = await setup()
    const task = await e.create()
    const claimId = await roleClaim(e, 2, task.id)
    await e.roleCall(2, 'POST', `/v1/tasks/${task.id}/report`, {
      claim_id: claimId,
      status: 'failed',
      summary: '做不下去',
      reason: '缺权限',
    })
    const a = await e.post(`/ui/tasks/${task.id}/retry`)
    const b = await e.post(`/ui/tasks/${task.id}/retry`)
    expect(a.status).toBe(303)
    expect(b.status).toBeGreaterThanOrEqual(400)
    expect(e.types(task.id).filter((t) => t === 'task.requeued').length).toBe(1)
    expect(e.store.getTask(task.id)?.status).toBe('queued')
  })

  test('换手表单里带不认识的项：400，不换手', async () => {
    const e = await setup()
    const task = await e.create()
    await roleClaim(e, 2, task.id)
    const html = await page(e, task.id)
    const seenClaim = /name="seen_claim_id" value="([^"]*)"/.exec(html)?.[1] ?? ''
    const seq = e.store.seq()
    const r = await e.post(`/ui/tasks/${task.id}/handoff`, {
      seen_claim_id: seenClaim,
      mode: 'takeover',
      stop_confirmed: 'yes',
      force: '1',
    })
    expect(r.status).toBe(400)
    expect(e.store.seq()).toBe(seq)
  })
})

describe('换手区的选择与说明', () => {
  /** bot 领了任务又到期：状态是"等你安排"，上一位是 bot。 */
  async function expiredTask() {
    const clock = stepClock(START, 0)
    const e = await setup(clock)
    const task = await e.create()
    await roleClaim(e, 2, task.id)
    clock.advance(61 * 60_000)
    expect(sweepExpiredClaims(e.store, clock)).toBe(1)
    await e.reactor?.idle()
    return { e, task }
  }

  test('到期页：红框带出原截止时间；下拉框不替人预选，上一位带标注；先选角色再写留言；说明分条、最要紧的一句加粗', async () => {
    const { e, task } = await expiredTask()
    const html = await page(e, task.id)
    const due = e.store.taskClaims(task.id).at(-1)?.due_at ?? ''
    expect(due).not.toBe('')
    expect(html).toContain(`（<time datetime="${due}">${absolute(due)}</time>）之前没有交结果`)
    const form = handoffForm(html) ?? ''
    expect(html).toMatch(/<h3[^>]*>换手<\/h3>/)
    expect(form).toContain('<option value="" selected')
    expect(form).toContain('请选择角色')
    expect(form).toContain('自动评审（上一位）')
    expect(form).not.toMatch(/<option value="bot"[^>]* selected/)
    expect(form.indexOf('name="to"')).toBeGreaterThan(-1)
    expect(form.indexOf('name="to"')).toBeLessThan(form.indexOf('name="note"'))
    expect(form.indexOf('name="note"')).toBeLessThan(form.indexOf('name="mode" value="takeover"'))
    expect(html).toContain('<strong>换手不会自动停掉正在运行的工具。</strong>')
    expect(html).toContain('href="/ui/roles/bot"')
    // 原有的每一点都还在，且分条写。
    const promise = html.slice(html.indexOf('data-handoff-promise'))
    for (const point of [
      '旧的领取不能再往 Raindown 写任何东西',
      '推过的提交、发出的消息，Raindown 看不见，也拦不住',
      '“已停下”是否属实，Raindown 没法核实',
      '旧角色如果还能进这个项目，照样能读这张任务',
      '同一个角色的另一份凭据，仍有这个角色的权限',
      '不同任务之间不互相拦',
    ]) {
      expect(promise).toContain(point)
    }
    expect(html).not.toContain('对方电脑')
    expect(html).not.toContain('中枢')
    expect(html).not.toContain('换人')
  })

  test('不选角色就提交：不换手，错误在页首、提示指向下方的下拉框；接管不受下拉框影响', async () => {
    const { e, task } = await expiredTask()
    const html = await page(e, task.id)
    const seq = e.store.seq()
    // 浏览器实际会发的：空的下拉框、留言、已勾选的确认。
    const none = await submitHandoff(e, task.id, html, {
      mode: 'reassign',
      to: '',
      stop: true,
      note: '请你接手',
    })
    expect(none.status).toBe(422)
    expect(none.html).toContain(
      '这次没有换手。转给别人前，请先选好要接手的角色。请查看下方的任务状态和可用操作。',
    )
    expect(none.html).not.toContain('在上面')
    const form = handoffForm(none.html) ?? ''
    expect(form).toContain('请你接手')
    expect(form).not.toContain('checked')
    expect(none.html.indexOf('这次没有换手。转给别人前')).toBeLessThan(
      none.html.indexOf('data-form="handoff"'),
    )
    expect(e.store.seq()).toBe(seq)
    expect(e.store.getTask(task.id)?.status).toBe('blocked')
    const took = await submitHandoff(e, task.id, html, { mode: 'takeover', stop: true })
    expect(took.status).toBe(303)
    expect(e.store.activeClaim(task.id)?.claimant).toBe('user')
  })

  test('已指给角色、还没人领的任务：不选角色就提交，提示指向下方的"转给所选角色"，账本不动', async () => {
    const e = await setup()
    const task = await e.create({ assignee: 'bot2' })
    const html = await page(e, task.id)
    expect(html).toContain('转给所选角色')
    const seq = e.store.seq()
    const none = await submitHandoff(e, task.id, html, { mode: 'reassign', to: '', note: '换人' })
    expect(none.status).toBe(422)
    expect(none.html).toContain(
      '这次没有换手。转给别人前，请先选好要接手的角色。请查看下方的任务状态和可用操作。',
    )
    expect(none.html).toContain('转给所选角色')
    expect(none.html).not.toContain('指给所选角色')
    expect(handoffForm(none.html)).toContain('换人')
    expect(e.store.seq()).toBe(seq)
  })

  test('换手下拉框里的角色名与任务页别处同一种写法：只写名字', async () => {
    const e = await setup()
    const made = await e.post('/ui/roles', {
      id: 'same',
      name: 'same',
      kind: 'automated',
      workspaces: [WS],
      claim_minutes: '60',
    })
    expect(made.status).toBe(303)
    const task = await e.create()
    const select = block(await page(e, task.id), 'id="f-handoff-to"', '</select>')
    expect(select).toContain('<option value="same">same</option>')
    expect(select).not.toContain('same（same）')
    expect(select).toContain('>写作助手</option>')
  })

  test('上一位角色已删除：只写"请先关掉它的会话"，不再指向已不存在的角色页', async () => {
    const e = await setup()
    const task = await e.create()
    await roleClaim(e, 3, task.id)
    const before = block(await page(e, task.id), 'data-stop-hint', '</p>')
    expect(before).toContain('请先关掉它的会话。')
    expect(before).toContain('href="/ui/roles/bot2"')
    expect(before).toContain('撤销它的凭据')
    expect((await e.post('/ui/roles/bot2/remove')).status).toBe(303)
    const after = block(await page(e, task.id), 'data-stop-hint', '</p>')
    expect(after).toContain('请先关掉它的会话。')
    expect(after).not.toContain('/ui/roles/bot2')
    expect(after).not.toContain('撤销它的凭据')
    expect(after).not.toContain('已被删除')
  })

  test('待领任务：从没指派过的写"指给"，指派过的写"转给"', async () => {
    const e = await setup()
    const fresh = await e.create()
    const freshHtml = await page(e, fresh.id)
    expect(freshHtml).toMatch(/<h3[^>]*>指给某个角色<\/h3>/)
    expect(freshHtml).toContain('指给哪个角色')
    expect(freshHtml).toContain('指给所选角色')
    const given = await e.create({ goal: '已经指过的任务', assignee: 'bot2' })
    const givenHtml = await page(e, given.id)
    expect(givenHtml).toMatch(/<summary[^>]*>.*转给某个角色<\/summary>/)
    expect(givenHtml).toContain('转给哪个角色')
  })
})
