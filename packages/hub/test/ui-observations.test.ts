import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { knowledgeSnapshots, localDate, raindownPaths } from '@raindown/core'
import { createAutomation } from '../src/automation/index.ts'
import { readSignalView } from '../src/kb/signals.ts'
import { staleNote } from './brain-pages.ts'
import { OTHER_WS, WS } from './delivery-fixtures.ts'
import { stepClock } from './ledger-helpers.ts'
import { writePrincipal } from './roles-fixtures.ts'
import { crumbsOf, currentOf } from './shell-html.ts'
import {
  approveFields as approveFieldsOf,
  boardItem,
  canReject,
  formTo,
  HOST,
  LAYOUTS,
  linksIn,
  ORIGIN,
  type UiEnv,
  uiEnv,
  unescapeHtml,
} from './ui-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/**
 * 网页第 9B 节（add-observations-and-triage D13、D18；task-board-web"新建能读外部内容的角色""先改执行人范围再批"
 * "待批的建议在等你里""指给能读外部内容的角色没勾只读"，以及建议页的各种状态、看板小标、任务页的只读与来源）。
 *
 * 全部经真实挂载的网页应用与同一份建议服务、交付服务；角色经真实凭据调用接口。
 * 断言只比较状态码、布尔值、计数和编号；页面先算成布尔值再比，失败时只看到哪几条不成立。
 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

/** 一组"说明 → 是否成立"，失败时只看到哪几条不成立。 */
const checks = (list: Record<string, boolean>) =>
  expect(
    Object.entries(list)
      .filter(([, v]) => !v)
      .map(([k]) => k),
  ).toEqual([])

const TRIAGE = 6
const FR = 7
const AA = 8

/** 这几页的内部词（9A 收进可见文字守卫；这里先按同一份名单核这节的页面）。 */
const INTERNAL_WORDS = /\b(origin|subject|provenance|readonly|automation|fingerprint)\b/i

async function setup() {
  const e = await uiEnv({
    roles: true,
    extraRoles: {
      triage: {
        file: {
          name: '分诊',
          kind: 'automated',
          workspaces: [WS, OTHER_WS],
          can: ['task_propose', 'kb_propose'],
          claim_minutes: 60,
        },
        creds: [TRIAGE],
      },
      fr: {
        file: {
          name: '外部读者',
          kind: 'automated',
          workspaces: [WS],
          reads_external: true,
          can: ['task_propose'],
          claim_minutes: 60,
        },
        creds: [FR],
      },
      aa: {
        file: { name: '执行甲', kind: 'automated', workspaces: [WS, OTHER_WS], claim_minutes: 60 },
        creds: [AA],
      },
      bb: { file: { name: '执行乙', kind: 'automated', workspaces: [WS] }, creds: [9] },
    },
  })
  envs.push(e)
  return e
}

const GOAL = '把健康检查超时从 2 秒调到 5 秒'

/** 角色经真实接口提一条建议，返回编号。 */
async function propose(e: UiEnv, n = TRIAGE, over: Record<string, unknown> = {}) {
  const r = await e.roleCall(n, 'POST', '/v1/suggestions', {
    workspace: WS,
    kind: 'task',
    task: { goal: GOAL, assignee: 'aa' },
    why: '最近一周连续失败都是超时',
    touches: ['config'],
    ...over,
  })
  if (r.status !== 201) throw new Error(`提建议 ${r.status}`)
  await e.reactor?.idle()
  return r.body.data.suggestion.id as string
}

/** GET 一页：页面说法守卫一起核；返回可见文字。 */
async function page(e: UiEnv, path: string) {
  const r = await e.get(path)
  const text = visibleText(unescapeHtml(r.html))
  expect(webWordingProblems(r.html).map((p) => p.word)).toEqual([])
  expect(INTERNAL_WORDS.test(text)).toBe(false)
  return { ...r, text }
}

/** 页面上隐藏字段的值；没有为 null。 */
const field = (html: string, name: string) =>
  new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? null

/** 能批时批准表单会提交的内容；不能批时为空。 */
const approveFields = (html: string, id: string) => approveFieldsOf(html, id) ?? {}
const canApprove = (html: string, id: string) => approveFieldsOf(html, id) !== null
const fingerprint = (f: Record<string, string>) =>
  f.approval ? JSON.parse(f.approval).fingerprint : undefined

const tasksNow = (e: UiEnv) => e.store.listTasks({ limit: -1 }).length

/** 改角色设置（像另一个标签页在角色页上保存）。 */
async function editRole(e: UiEnv, id: string, workspaces: string[]) {
  const file = readFileSync(join(raindownPaths(e.home).config, 'principals', `${id}.yaml`), 'utf8')
  const name = /^name: (.+)$/m.exec(file)?.[1] ?? id
  const r = await e.post(`/ui/roles/${id}`, {
    name,
    workspaces,
    claim_minutes: '60',
  })
  expect(r.status).toBe(303)
}

describe('建议页', () => {
  // add-reviewed-knowledge 8B.3 起网页能批知识修改（原断言"不显示批准表单、指向命令行、网页提交批准不生效"按新行为改写）：
  // 只显示差异、没有可编辑正文，批准表单只带页面所见的指纹；表单里多带别的项（例如旧的 approval）按不认识的内容拒绝，建议仍待批。
  test('知识修改：建议页显示差异、没有可编辑正文；批准表单只带指纹，多带别的项被拒、建议仍待批', async () => {
    const e = await setup()
    const after =
      '---\ntype: resource\nresource_kind: domain\ntitle: 示例域名\nsummary: 示例域名\nworkspace: ws/product-app\nsources:\n  - 用户确认（2026-12-01）\nverified_on: 2026-12-01\n---\n正文\n'
    const r = await e.roleCall(TRIAGE, 'POST', '/v1/suggestions', {
      kind: 'kb_diff',
      kb_diff: { path: 'internal/domains/example-com', after },
      why: '补一条域名',
    })
    expect(r.status).toBe(201)
    const id = r.body.data.suggestion.id as string
    // 看板和全部提醒：还没有的条目用提议里写的标题，和建议页一致。
    for (const path of ['/ui/board', '/ui/inbox']) {
      const listed = await page(e, path)
      expect(listed.html).toContain('知识修改：示例域名')
      expect(listed.html).not.toContain('internal/domains/example-com')
    }
    const p = await page(e, `/ui/suggestions/${id}`)
    const fields = [...p.html.matchAll(/<input type="hidden" name="([^"]+)"/g)].map((m) => m[1])
    checks({
      打开: p.status === 200,
      标题: p.html.includes('<title>知识修改：示例域名 · Raindown</title>'),
      有差异: p.html.includes('data-section="diff"'),
      没有可编辑正文: !p.html.includes('name="after"') && !p.html.includes('name="approval"'),
      批准表单: p.html.includes(`/ui/suggestions/${id}/approve"`),
      只带指纹: fields.join(',') === 'fingerprint',
    })
    const bad = await e.post(
      `/ui/suggestions/${id}/approve`,
      { approval: '{}' },
      { handmade: true },
    )
    expect(bad.status).toBe(400)
    expect(e.store.getSuggestion(id)?.state).toBe('pending')
  })

  test('先显示全文、再给批准入口；批准后建的任务链接回建议，建议页写已批准并链接到任务', async () => {
    const e = await setup()
    const id = await propose(e)
    const p = await page(e, `/ui/suggestions/${id}`)
    const goalAt = p.html.indexOf(GOAL, p.html.indexOf('<main'))
    const approveAt = p.html.indexOf(
      formTo(p.html, `/ui/suggestions/${id}/approve`) ?? '没有批准表单',
    )
    const fields = approveFields(p.html, id)
    checks({
      打开: p.status === 200,
      标题: p.html.includes(' · 建议 · Raindown</title>'),
      导航高亮看板: currentOf(p.html).join() === '看板',
      面包屑: crumbsOf(p.html) === '看板 › product-app › 建议',
      全文在前: goalAt > 0 && approveAt > goalAt,
      理由: p.html.includes('最近一周连续失败都是超时'),
      涉及: p.text.includes('配置'),
      谁提的: p.text.includes('分诊 提的') && !p.text.includes('（triage） 提的'),
      批准后建什么: /指给谁\s*执行甲\s*交付约定/.test(p.text),
      带指纹: /^[0-9a-f]{64}$/.test(fingerprint(fields) ?? ''),
      指给aa: fields.assignee === 'aa',
      有驳回: canReject(p.html, id),
    })
    const before = tasksNow(e)
    const ok = await e.post(`/ui/suggestions/${id}/approve`, fields)
    expect(ok.status).toBe(303)
    const taskId = /\/ui\/tasks\/(t-[^/?#]+)/.exec(ok.location ?? '')?.[1] ?? ''
    const task = await page(e, `/ui/tasks/${taskId}`)
    const after = await page(e, `/ui/suggestions/${id}`)
    checks({
      建了一张: tasksNow(e) === before + 1,
      任务链接回建议: task.html.includes(`data-from-suggestion="${id}"`),
      建议页已批准: after.text.includes('已批准，任务已经建好'),
      链接到任务: after.html.includes(`/ui/tasks/${taskId}`),
      不再有批准: !canApprove(after.html, id),
    })
  })

  test('先改所选角色能进的项目再批：先写"已经变了"并说清变了什么、没建任务；刷新后写"所选角色现在不能进这个项目"；把项目加回或换人后批准成功', async () => {
    const e = await setup()
    const id = await propose(e)
    const opened = await page(e, `/ui/suggestions/${id}`)
    const seen = approveFields(opened.html, id)
    expect(fingerprint(seen)).toBeDefined()
    // 另一个标签页：把执行人 aa 的项目改掉（移出 WS）。
    await editRole(e, 'aa', [OTHER_WS])
    const before = tasksNow(e)
    const events = e.eventCount()
    const stale = await e.post(`/ui/suggestions/${id}/approve`, seen)
    const staleText = visibleText(unescapeHtml(stale.html))
    checks({
      状态码: stale.status === 409,
      内容变了: staleText.includes(
        '刚才点击批准时，所选角色或交付约定已经变了，这次没有批准，也没有建任务',
      ),
      说清变了什么: staleText.includes(`执行甲已不能进项目“${WS.slice(3)}”`),
      显示最新内容: stale.html.includes(GOAL),
      用语: webWordingProblems(stale.html).length === 0,
      没建任务: tasksNow(e) === before,
      账本没动: e.eventCount() === events,
    })
    // 刷新：这一组合不成立，写明原因；没有能用的指纹，硬交也不成。
    const fresh = await page(e, `/ui/suggestions/${id}`)
    checks({
      写明不能进: fresh.text.includes('所选角色现在不能进这个项目'),
      没有批准表单: !canApprove(fresh.html, id),
      原选的角色照写是谁: fresh.text.includes('执行甲（aa） · 现在不能选'),
    })
    const forced = await e.post(`/ui/suggestions/${id}/approve`, {
      ...seen,
      approval: '',
    })
    checks({
      硬交被拒: forced.status === 409,
      硬交写原因: visibleText(unescapeHtml(forced.html)).includes('所选角色现在不能进这个项目'),
      仍没建: tasksNow(e) === before,
    })
    // 换一个执行人：重新取指纹后批准成功。
    const other = await page(e, `/ui/suggestions/${id}?assignee=bb&deliverable=general`)
    const bb = approveFields(other.html, id)
    checks({ 换人后有指纹: bb.assignee === 'bb' && fingerprint(bb) !== fingerprint(seen) })
    // 旧指纹（aa 那一组）不能拿来批新组合。
    const mixed = await e.post(`/ui/suggestions/${id}/approve`, {
      ...bb,
      approval: JSON.stringify({
        ...JSON.parse(bb.approval ?? '{}'),
        fingerprint: fingerprint(seen),
      }),
    })
    expect(mixed.status).toBe(409)
    expect(tasksNow(e)).toBe(before)
    const done = await e.post(`/ui/suggestions/${id}/approve`, bb)
    expect(done.status).toBe(303)
    const taskId = /\/ui\/tasks\/(t-[^/?#]+)/.exec(done.location ?? '')?.[1] ?? ''
    const task = e.store.getTask(taskId)
    checks({
      建了一张: tasksNow(e) === before + 1,
      指给bb: task?.contract.kind === 'delivery' && task.contract.assignee === 'bb',
    })
  })

  test('把项目加回执行人的范围：刷新后重新取指纹，批准成功', async () => {
    const e = await setup()
    const id = await propose(e)
    await editRole(e, 'aa', [OTHER_WS])
    const blocked = await page(e, `/ui/suggestions/${id}`)
    expect(fingerprint(approveFields(blocked.html, id))).toBeUndefined()
    await editRole(e, 'aa', [WS, OTHER_WS])
    const back = await page(e, `/ui/suggestions/${id}`)
    const fields = approveFields(back.html, id)
    expect(fields.assignee).toBe('aa')
    expect((await e.post(`/ui/suggestions/${id}/approve`, fields)).status).toBe(303)
  })

  test('带外部内容的建议：全文与批准入口一起折叠，写明批准后会作为你自己的任务发出去；看板卡片与收件箱不露目标', async () => {
    const e = await setup()
    const id = await propose(e, FR, { task: { goal: GOAL } })
    const p = await page(e, `/ui/suggestions/${id}`)
    const details = p.html.indexOf('data-external="true"')
    const close = p.html.indexOf('</details>', details)
    const approveAt = p.html.indexOf(
      formTo(p.html, `/ui/suggestions/${id}/approve`) ?? '没有批准表单',
    )
    const board = await page(e, '/ui/board')
    const inbox = await page(e, '/ui/inbox')
    checks({
      折叠: details > 0,
      全文在折叠里: p.html.indexOf(GOAL) > details && p.html.indexOf(GOAL) < close,
      批准在折叠里: approveAt > details && approveAt < close,
      写明以你的名义: p.text.includes('会以你本人的名义按上面的目标建一张任务'),
      看板卡片在: board.html.includes(`data-suggestion-id="${id}"`),
      看板不露目标: !board.html.includes(GOAL),
      收件箱链接到建议页: inbox.html.includes(`/ui/suggestions/${id}`),
      收件箱不露目标: !inbox.html.includes(GOAL),
    })
  })

  test('提议人已不在项目里、已驳回、已被取代：各有一句话和下一步；收件箱条目链接到建议页', async () => {
    const e = await setup()
    const first = await propose(e)
    const inbox = await page(e, '/ui/inbox')
    expect(inbox.html.includes(`href="/ui/suggestions/${first}"`)).toBe(true)
    const second = await propose(e, TRIAGE, { replaces: first })
    const old = await page(e, `/ui/suggestions/${first}`)
    checks({
      已取代: old.text.includes('角色提了新的建议，这一条不用再处理'),
      指向新的: old.html.includes(`/ui/suggestions/${second}`),
      不能再批: !canApprove(old.html, first),
    })
    // 提议人被移出项目：仍可批，写明。
    await editRole(e, 'triage', [OTHER_WS])
    const out = await page(e, `/ui/suggestions/${second}`)
    checks({
      写明不在项目: out.text.includes('提议的角色现在不能进这个项目了'),
      仍能批: canApprove(out.html, second),
    })
    const rejected = await e.post(`/ui/suggestions/${second}/reject`, { _note: '先不改' })
    expect(rejected.status).toBe(303)
    expect(
      e.store.eventsByPayload('suggestion.rejected', 'id', second).map((x) => x.payload),
    ).toEqual([{ id: second, reason: '先不改' }])
    const after = await page(e, `/ui/suggestions/${second}`)
    checks({
      已驳回: after.text.includes('这条建议已驳回'),
      没有驳回入口: !canReject(after.html, second),
    })
    // 处理过的再批：建议已处理，没建任务。
    const before = tasksNow(e)
    const again = await e.post(`/ui/suggestions/${second}/approve`, approveFields(out.html, second))
    checks({
      再批被拒: again.status === 409,
      写明处理过: visibleText(unescapeHtml(again.html)).includes('已经处理过了'),
      没建任务: tasksNow(e) === before,
    })
  })

  test('跨站提交批准、驳回都被拒且账本不变；正向对照：同源同样的表单生效', async () => {
    const e = await setup()
    const id = await propose(e)
    const fields = approveFields((await page(e, `/ui/suggestions/${id}`)).html, id)
    const events = e.eventCount()
    for (const path of [`/ui/suggestions/${id}/approve`, `/ui/suggestions/${id}/reject`]) {
      const evil = await e.post(path, path.endsWith('approve') ? fields : {}, {
        origin: 'http://evil.example',
      })
      const missing = await e.post(path, path.endsWith('approve') ? fields : {}, { origin: null })
      expect([evil.status, missing.status]).toEqual([403, 403])
    }
    expect(e.eventCount()).toBe(events)
    expect((await e.post(`/ui/suggestions/${id}/approve`, fields)).status).toBe(303)
    const other = await propose(e)
    expect((await e.post(`/ui/suggestions/${other}/reject`, {})).status).toBe(303)
  })

  test('没有这条建议：404，说明下一步', async () => {
    const e = await setup()
    const r = await page(e, '/ui/suggestions/sg-000000000000')
    expect(r.status).toBe(404)
    expect(r.text.includes('找不到这条建议')).toBe(true)
  })
})

describe('看板', () => {
  test('待批的建议在等你里：清单、四列、按项目三种排列都有，链接到建议页；按另一个项目筛选不出现；批准后不见了', async () => {
    const e = await setup()
    const id = await propose(e)
    const inWaiting = (html: string) => {
      const at = html.indexOf(`data-suggestion-id="${id}"`)
      if (at < 0) return false
      const group = html.lastIndexOf('data-group="', at)
      return html.startsWith('data-group="waiting_you"', group)
    }
    for (const layout of LAYOUTS) {
      const b = await page(e, `/ui/board?layout=${layout}`)
      checks({
        [`${layout} 在等你里`]: inWaiting(b.html),
        [`${layout} 链接到建议页`]: linksIn(b.html).some(
          ([href, name]) => href === `/ui/suggestions/${id}` && name === '去看',
        ),
        [`${layout} 写谁提的`]: boardItem(b.html, `data-suggestion-id="${id}"`).includes('>分诊<'),
      })
      const other = await page(
        e,
        `/ui/board?layout=${layout}&workspace=${encodeURIComponent(OTHER_WS)}`,
      )
      const mine = await page(e, `/ui/board?layout=${layout}&workspace=${encodeURIComponent(WS)}`)
      checks({
        [`${layout} 筛别的项目不出现`]:
          other.status === 200 && !other.html.includes(`data-suggestion-id="${id}"`),
        [`${layout} 筛本项目出现`]: inWaiting(mine.html),
      })
    }
    const fields = approveFields((await page(e, `/ui/suggestions/${id}`)).html, id)
    expect((await e.post(`/ui/suggestions/${id}/approve`, fields)).status).toBe(303)
    for (const layout of LAYOUTS) {
      const b = await page(e, `/ui/board?layout=${layout}`)
      expect(b.html.includes(`data-suggestion-id="${id}"`)).toBe(false)
    }
  })

  test('小标只有只读、含外部内容、自动检查没通过三个；只读任务的卡片标只读，普通任务不标', async () => {
    const e = await setup()
    const plain = await e.create()
    const ro = (
      await e.call('POST', '/v1/delivery-tasks', {
        goal: '只看不改',
        workspace: WS,
        readonly: true,
      })
    ).body.data.task.id as string
    const b = await page(e, '/ui/board')
    const card = (id: string) => boardItem(b.html, `data-task-id="${id}"`)
    const badges = [...b.html.matchAll(/data-badge="([^"]+)"/g)].map((m) => m[1])
    checks({
      只读卡片标只读: card(ro).includes('data-badge="readonly"'),
      普通卡片不标: card(plain.id) !== '' && !card(plain.id).includes('data-badge='),
      只有三种小标:
        badges.length > 0 &&
        badges.every((x) => ['readonly', 'external', 'evidence-failed'].includes(x as string)),
    })
    const t = await page(e, `/ui/tasks/${ro}`)
    checks({
      任务页标只读: t.html.includes('data-badge="readonly"'),
      写明只读: t.text.includes('只能通过 Raindown 查看、记录和交结果单'),
      没有自动开出: !t.html.includes('data-automation-origin'),
    })
  })
})

describe('新建任务页的只读', () => {
  test('指给能读外部内容的角色没勾只读：写明为什么、勾上就行，保留已填内容，没建任务；勾上后建成只读任务', async () => {
    const e = await setup()
    const form = await page(e, `/ui/tasks/new?workspace=${encodeURIComponent(WS)}`)
    const key = field(form.html, '_key') ?? ''
    checks({
      有只读勾选: form.html.includes('name="readonly"'),
      说明: form.text.includes('指给能读外部内容的角色时必须勾'),
      标出外读角色: form.text.includes('外部读者 · 能读外部内容，只接只读任务'),
    })
    const before = tasksNow(e)
    const fields = {
      _key: key,
      workspace: WS,
      goal: '看看昨天的告警',
      deliverable: 'general',
      context: '',
      parent: '',
      assignee: 'fr',
    }
    const bad = await e.post('/ui/tasks', fields)
    const text = visibleText(unescapeHtml(bad.html))
    checks({
      被拒: bad.status === 403 || bad.status === 422 || bad.status === 409,
      写明原因: text.includes(
        '任务没有创建：所选角色能读外部内容，只能接只读任务。请勾上“只读”，或换一个角色。',
      ),
      保留目标: bad.html.includes('看看昨天的告警'),
      保留执行人: /<option value="fr" selected/.test(bad.html),
      更多设置已展开: /<details(?=[^>]* open)[^>]*id="nt-more"/.test(bad.html),
      没建任务: tasksNow(e) === before,
    })
    const good = await e.post('/ui/tasks', {
      ...fields,
      _key: field(bad.html, '_key') ?? '',
      readonly: 'yes',
    })
    expect(good.status).toBe(303)
    const id = /\/ui\/tasks\/(t-[^/?#]+)/.exec(good.location ?? '')?.[1] ?? ''
    checks({
      建成: tasksNow(e) === before + 1,
      是只读: e.store.taskObservation(id)?.readonly === true,
    })
  })
})

describe('角色', () => {
  const principalFile = (e: UiEnv, id: string) =>
    join(raindownPaths(e.home).config, 'principals', `${id}.yaml`)

  test('新建能读外部内容的角色：和"建任务"一起被拒、不写文件；只选它就建成；角色页只显示、没有开关，修改时带上也不认', async () => {
    const e = await setup()
    const wizard = await page(e, '/ui/roles/new/start')
    checks({
      有选项: wizard.html.includes('id="r-reads-external"'),
      原因写好: wizard.html.includes('能读外部内容的角色不能开“建任务”'),
      // 变灰随勾选状态走、由样式表处理：新建表单里"建任务"不预先禁用，免得取消"能读外部内容"后还点不了
      建任务没预先禁用: /id="r-can-task_create"(?![^>]* disabled=)/.test(wizard.html),
    })
    const base = {
      id: 'feed',
      name: '读外部',
      kind: 'automated',
      workspaces: [WS],
      claim_minutes: '60',
      reads_external: 'yes',
    }
    const both = await e.post('/ui/roles', { ...base, can: 'task_create' })
    checks({
      组合被拒: both.status === 422,
      写明: visibleText(unescapeHtml(both.html)).includes('能读外部内容的角色不能开“建任务”'),
      没写文件: !existsSync(principalFile(e, 'feed')),
      不重复提示: !both.html.includes('data-reads-external-both'),
      保留勾选: /id="r-reads-external"[^>]*checked/.test(both.html),
    })
    const made = await e.post('/ui/roles', { ...base, can: 'data_query' })
    expect(made.status).toBe(303)
    const file = readFileSync(principalFile(e, 'feed'), 'utf8')
    const role = await page(e, '/ui/roles/feed')
    checks({
      文件里能读外部: /^reads_external: true$/m.test(file),
      文件里没有建任务: !file.includes('task_create'),
      文件里有查数据: file.includes('data_query'),
      角色页只显示: role.text.includes('能读外部内容（建好后不能改，要换请新建角色）'),
      没有开关: !role.html.includes('name="reads_external"'),
      建任务变灰且不能勾: /<input[^>]*data-can="task_create"[^>]* disabled=""/.test(role.html),
    })
    // 修改时保存（不带这一项）：能力照旧、能读外部内容不变。
    const saved = await e.post('/ui/roles/feed', {
      name: '读外部',
      kind: 'automated',
      workspaces: [WS],
      can: 'data_query',
      claim_minutes: '60',
    })
    expect(saved.status).toBe(303)
    const kept = readFileSync(principalFile(e, 'feed'), 'utf8')
    // 修改表单带上这一项：不认，文件不变。
    const sneaky = await e.post(
      '/ui/roles/feed',
      {
        name: '读外部',
        kind: 'automated',
        workspaces: [WS],
        can: 'data_query',
        claim_minutes: '60',
        reads_external: 'yes',
      },
      { handmade: true },
    )
    checks({
      保存后仍能读外部: /^reads_external: true$/m.test(kept) && kept.includes('data_query'),
      带上被拒: sneaky.status === 400,
      文件不变: readFileSync(principalFile(e, 'feed'), 'utf8') === kept,
    })
  })

  test('不读外部内容的角色：角色页写"不读外部内容"，"建任务"照常可勾', async () => {
    const e = await setup()
    const role = await page(e, '/ui/roles/bot')
    checks({
      写明: role.text.includes('不读外部内容（建好后不能改，要换请新建角色）'),
      建任务可勾: /<input(?=[^>]*data-can="task_create")(?![^>]* disabled=)[^>]* checked=/.test(
        role.html,
      ),
      不是自动化区之外的角色没有自动化区: role.html.includes('data-section="automation"'),
    })
    const human = await page(e, '/ui/roles/helper')
    expect(human.html.includes('data-section="automation"')).toBe(false)
  })

  test('自动化区：规则配置有问题时写明是哪一条哪一项；没有规则时写怎么加', async () => {
    const e = await setup()
    writePrincipal(e.home, 'watcher', {
      name: '值班',
      kind: 'automated',
      workspaces: [WS],
      can: [],
      automation: [
        {
          id: 'down',
          when: { on: 'data', source: 'nosuch' },
          if: { check: 'consecutive_failures', n: 3 },
          // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
          then: { open: 'triage', goal: '看看 {source}' },
          per_day: 2,
        },
      ],
    })
    const role = await page(e, '/ui/roles/watcher')
    const at = role.html.indexOf('data-rule="down"')
    const rule =
      at < 0
        ? ''
        : visibleText(
            unescapeHtml(role.html.slice(at, role.html.indexOf('</li>\n', at) + 1 || undefined)),
          )
    checks({
      有这条: at > 0,
      第几条: role.html.includes('规则 <code>down</code>'),
      什么时候: rule.includes('数据源 nosuch 收到新数据时'),
      满足什么: rule.includes('连续失败 3 次'),
      做什么: rule.includes('建一张只读的分诊任务'),
      每天最多: rule.includes('2 张'),
      今天: role.html.includes('data-rule-today="0"'),
      哪一项: role.text.includes('什么时候：数据源 nosuch 不存在'),
      没有编辑表单: !role.html.includes('name="automation"'),
    })
    const empty = await page(e, '/ui/roles/bot2')
    expect(empty.text.includes('还没有自动化规则')).toBe(true)
  })
})

test('批准按当前选择复核，未重新预览不能建任务，两个标签页只有一个能成功', async () => {
  const e = await setup()
  const id = await propose(e)
  const url = `/ui/suggestions/${id}`
  const fields = approveFields((await page(e, url)).html, id)
  const before = tasksNow(e)
  for (const change of [{ assignee: 'bb' }, { readonly: 'true' }]) {
    const stale = await e.post(`${url}/approve`, { ...fields, ...change })
    expect(stale.status).toBe(409)
    expect(tasksNow(e)).toBe(before)
  }
  const fresh = approveFields((await page(e, `${url}?assignee=bb&readonly=true`)).html, id)
  expect(fresh.readonly).toBe('true')
  const results = await Promise.all([
    e.post(`${url}/approve`, fresh),
    e.post(`${url}/approve`, fresh),
  ])
  expect(results.map((x) => x.status).sort()).toEqual([303, 409])
  expect((await e.post(`${url}/approve`, fields)).status).toBe(409)
  expect(tasksNow(e)).toBe(before + 1)
})

test('没有脚本：改了选择不重新看就批准，只给新的预览，不建任务；再批准才按改过的建', async () => {
  const e = await setup()
  for (const by of [TRIAGE, FR]) {
    const id = await propose(e, by)
    const url = `/ui/suggestions/${id}`
    const before = tasksNow(e)
    // 浏览器提交的是选择框此刻选的，和页面打开时的快照。
    const first = approveFields((await page(e, url)).html, id)
    expect(first).toMatchObject({ assignee: 'aa', deliverable: 'general' })
    const picked = { ...first, assignee: 'bb', sign_off: 'true' }
    const stale = await e.post(`${url}/approve`, {
      ...picked,
      // 外部来的建议，批准是单独一张表单，没有驳回理由那一格。
      ...(by === TRIAGE ? { _note: '先只改一处' } : {}),
    })
    expect([stale.status, tasksNow(e)]).toEqual([409, before])
    const text = visibleText(unescapeHtml(stale.html))
    expect(text).toContain('没有建任务')
    expect(text).toContain('你勾了“我要亲自看”')
    const fresh = approveFields(stale.html, id)
    expect(fresh).toMatchObject({ assignee: 'bb', sign_off: 'true' })
    const done = await e.post(`${url}/approve`, fresh)
    expect(done.status).toBe(303)
    const task = e.store.getTask(done.location?.split('/').at(-1) ?? '')
    expect(task?.contract).toMatchObject({ owner_sign_off: true })
    expect(JSON.stringify(task?.contract)).toContain('bb')
  }
})

test('没有脚本：点“更新预览”回到带着这组选择的地址，不批准', async () => {
  const e = await setup()
  const id = await propose(e)
  const url = `/ui/suggestions/${id}`
  const { html } = await page(e, url)
  const button = /<button[^>]*name="_preview"[^>]*>/.exec(html)?.[0] ?? ''
  expect(button).toContain('form="approve"')
  const events = e.eventCount()
  const r = await e.post(`${url}/approve`, {
    ...approveFields(html, id),
    assignee: 'bb',
    readonly: 'true',
    _preview: 'yes',
    _note: '',
  })
  expect([r.status, r.location]).toEqual([
    303,
    `${url}?assignee=bb&deliverable=general&readonly=true#decide`,
  ])
  expect(e.eventCount()).toBe(events)
  const again = approveFields((await page(e, r.location?.split('#')[0] ?? '')).html, id)
  expect(again).toMatchObject({ assignee: 'bb', readonly: 'true' })
})

test('只读和角色能力冲突时预览说明原因，不给批准按钮', async () => {
  const e = await setup()
  const id = await propose(e)
  const url = `/ui/suggestions/${id}`
  const a = await page(e, `${url}?assignee=fr`)
  expect(a.text.includes('只能接只读任务') && !a.html.includes('name="approval"')).toBe(true)
  writePrincipal(e.home, 'bb', { kind: 'automated', workspaces: [WS], can: ['task_create'] })
  const b = await page(e, `${url}?assignee=bb&readonly=true`)
  expect(b.text.includes('不能接只读任务') && !b.html.includes('name="approval"')).toBe(true)
})

test('收起外部建议只关闭提醒，看板仍待批；驳回后原文仍在折叠里', async () => {
  const e = await setup()
  const mark = '测试折叠文字'
  const id = await propose(e, FR, { task: { goal: `${mark}<b>示例</b>` } })
  const r = await e.ui.request(`/ui/items/sug.${id}/act`, {
    method: 'POST',
    headers: { Origin: ORIGIN, Host: HOST, Cookie: e.session, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'dismiss' }),
  })
  expect(r.status).toBe(200)
  expect((await r.text()).includes(mark)).toBe(false)
  expect(e.store.getInboxItem(`sug.${id}`)?.state).toBe('closed')
  expect(e.store.getSuggestion(id)?.state).toBe('pending')
  const board = await page(e, '/ui/board')
  expect(board.html.includes(id) && !board.html.includes(mark)).toBe(true)
  const url = `/ui/suggestions/${id}`
  expect((await e.post(`${url}/reject`)).status).toBe(303)
  writePrincipal(e.home, 'fr', { kind: 'automated', workspaces: [OTHER_WS], reads_external: true })
  const closed = await page(e, url)
  const inside = closed.html.split('data-section="external"')[1]?.split('</details>')[0]
  expect(inside?.includes(`${mark}&lt;b&gt;`)).toBe(true)
  expect(closed.html.split('data-section="external"')[0]?.includes(mark)).toBe(false)
  expect(closed.html.includes('你仍可决定批准或驳回')).toBe(false)
})

test('自动化按本地日算已开和未开成，调高上限后不把旧的受阻说成现在开满', async () => {
  const clock = stepClock(new Date(2026, 11, 21, 23, 59).getTime(), 0)
  const e = await uiEnv({ roles: true, clock })
  envs.push(e)
  const set = (per_day: number) =>
    writePrincipal(e.home, 'watcher', {
      kind: 'automated',
      workspaces: [WS],
      automation: [
        {
          id: 'daily',
          when: { on: 'schedule', daily_at: '09:00', workspace: WS },
          if: { check: 'knowledge_signals' },
          // biome-ignore lint/suspicious/noThenProperty: 规则字段
          then: { open: 'task', goal: '整理昨天的情况' },
          per_day,
        },
      ],
    })
  set(1)
  let ready = false
  const a = createAutomation({
    home: e.home,
    ledger: e.store,
    evidence: () => ({ kind: 'automated', reads_external: false }),
    hasCredential: () => ready,
    knowledge: knowledgeSnapshots(raindownPaths(e.home).brain),
    registeredSecrets: e.registeredSecrets,
    now: clock,
  })
  let notes = 0
  const fire = async () => {
    staleNote(e.home, `old-${++notes}`, WS)
    const view = await readSignalView(e.home, localDate(new Date(clock())))
    const at = new Date(clock())
    expect(a.fireSchedule('watcher', 'daily', at, { state: 'unavailable' }, view).ok).toBe(true)
  }
  const view = async () => (await page(e, '/ui/roles/watcher')).text
  await fire()
  expect((await view()).includes('今天有满足条件却没建成的')).toBe(true)
  ready = true
  clock.advance(1000)
  await fire()
  expect((await view()).includes('今天已建满 1 张')).toBe(true)
  const task = e.store.listTasks({ limit: -1 })[0]
  if (!task) throw new Error('没有开任务')
  expect((await e.post(`/ui/tasks/${task.id}/cancel`, {})).status).toBe(303)
  clock.advance(1000)
  await fire()
  set(2)
  const raised = await view()
  expect(raised.includes('今天已建满')).toBe(false)
  expect(raised.includes('当时已到每天的上限')).toBe(true)
  clock.advance(60000)
  const next = await page(e, '/ui/roles/watcher')
  expect(next.html.includes('data-rule-today="0"') && !next.text.includes('没建成的')).toBe(true)
})

test('预览后角色权限变了：批准时写明，不建任务', async () => {
  const e = await setup()
  const id = await propose(e)
  const url = `/ui/suggestions/${id}`
  const fields = approveFields((await page(e, url)).html, id)
  const before = tasksNow(e)
  writePrincipal(e.home, 'aa', {
    kind: 'automated',
    workspaces: [WS, OTHER_WS],
    can: ['task_propose'],
  })
  const stale = await e.post(`${url}/approve`, fields)
  expect(stale.status).toBe(409)
  expect(stale.html).toContain('权限变了')
  expect(tasksNow(e)).toBe(before)
})

test('升级前提的建议写着自定义约定：没有批准按钮，写明原因和怎么办', async () => {
  const e = await setup()
  const id = await propose(e)
  const old = e.store.getSuggestion(id)
  if (old?.payload.kind !== 'task') throw new Error('不是任务建议')
  const { payload } = old
  const other = 'sg-0123456789ab'
  const r = e.store.append(
    {
      type: 'suggestion.created',
      workspace: old.workspace,
      payload: { ...payload, id: other, task: { ...payload.task, deliverable: 'long-gone' } },
    } as never,
    { actor: 'role:triage' },
  )
  expect(r.ok ? '' : r.error.message).toBe('')
  const shown = await page(e, `/ui/suggestions/${other}`)
  expect(shown.html).not.toContain('name="approval"')
  expect(shown.text).toContain('写着已经没有的交付约定')
})
