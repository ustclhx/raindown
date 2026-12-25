import { afterEach, describe, expect, test } from 'bun:test'
import { readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { observationWords } from '@raindown/core'
import { createDailyReports } from '../src/reports/daily.ts'
import { SUBMIT_FORM_MAX_BYTES } from '../src/ui/forms.ts'
import { askedSeq } from './asked-seq.ts'
import {
  deliveryQuestion,
  expectAnsweredVia,
  OTHER_WS,
  REGISTERED,
  WS,
} from './delivery-fixtures.ts'
import { drafts, must, sys } from './ledger-helpers.ts'
import { testToken } from './server-fixtures.ts'
import {
  boardCards,
  fieldHtml,
  formFields,
  HOST,
  ORIGIN,
  type UiEnv,
  uiEnv,
} from './ui-fixtures.ts'
import { visibleText } from './web-wording.ts'

/**
 * 新建任务页、任务页与写入口（add-delivery-tasks 第 7B 节；task-board-web "新建任务页""任务页"
 * "交结果表单""网页上的签收与退回""网页的安全做法沿用现有规则"，delivery-tasks "换键原样再送审"的网页部分，
 * hub-daemon "冒用身份签收"的网页部分，deliverable-spec "带观察期的约定""首次初始化后直接建任务"，大小）。
 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
async function setup() {
  const e = await uiEnv()
  envs.push(e)
  return e
}

const deliverableFile = (e: UiEnv, name: string) =>
  join(e.home, 'config', 'deliverables', `${name}.yaml`)
/** 运行时拼出来的疑似令牌网址（不写成整段字面量）。 */
const tokenUrl = () => `https://example.test/r?${['access', 'token'].join('_')}=${'q7'.repeat(12)}`

const submissions = (e: UiEnv, id: string) => e.store.taskSubmissions(id)
const typesOf = (e: UiEnv, id: string) => e.types(id)

describe('新建任务页', () => {
  test('只列合法的约定、只显示标题；建好后 303 到任务页，重复提交同一张表单只建一张', async () => {
    const e = await setup()
    const page = await e.get('/ui/tasks/new')
    expect(page.status).toBe(200)
    expect(page.html).toContain('<option value="general" selected="">通用交付</option>')
    writeFileSync(deliverableFile(e, 'broken'), 'title: [\n')
    expect((await e.get('/ui/tasks/new')).html).not.toContain('value="broken"')
    const form = {
      _key: e.hidden(page.html, '_key'),
      workspace: WS,
      goal: '整理上周的反馈',
      deliverable: 'general',
      context: 'brain/notes/a.md\n\n  https://example.test/doc  \n',
      parent: '',
    }
    const [a, b] = await Promise.all([e.post('/ui/tasks', form), e.post('/ui/tasks', form)])
    expect(a.status).toBe(303)
    expect(b.status).toBe(303)
    expect(a.location).toBe(b.location)
    const tasks = e.store.listTasks({ limit: -1 })
    expect(tasks).toHaveLength(1)
    expect(a.location).toBe(`/ui/tasks/${tasks[0]?.id}`)
    expect(tasks[0]?.contract).toMatchObject({
      kind: 'delivery',
      goal: '整理上周的反馈',
      context: ['brain/notes/a.md', 'https://example.test/doc'],
    })
    expect(tasks[0]?.created_by).toBe('user')
  })

  test('选错约定：422、显示 invalid_deliverable 与具体问题，保留目标，没有建任务', async () => {
    const e = await setup()
    const page = await e.get('/ui/tasks/new')
    // 页面打开之后约定文件被改坏。
    writeFileSync(deliverableFile(e, 'general'), 'title: 通用交付\nfields: []\nchecks: []\n')
    const before = e.eventCount()
    const r = await e.post('/ui/tasks', {
      _key: e.hidden(page.html, '_key'),
      workspace: WS,
      goal: '这段目标要保留在表单里',
      deliverable: 'general',
    })
    expect(r.status).toBe(422)
    expect(r.html).toContain('invalid_deliverable')
    expect(r.html).toContain('checks')
    expect(r.html).toContain('这段目标要保留在表单里')
    expect(e.store.listTasks({ limit: -1 })).toHaveLength(0)
    expect(e.eventCount()).toBe(before)
  })
})

describe('新建任务页：列不出来的和收起来的', () => {
  const more = (html: string) => /<details[^>]*id="nt-more"[^>]*>/.exec(html)?.[0] ?? ''

  test('约定文件写错：写明哪几份没列出来；一份能用的也没有时写明建不了和怎么恢复', async () => {
    const e = await setup()
    const fine = (await e.get('/ui/tasks/new')).html
    expect(fine).not.toContain('data-deliverables-unread')
    writeFileSync(deliverableFile(e, 'broken'), 'title: [\n')
    const some = (await e.get('/ui/tasks/new')).html
    expect(some).toContain('data-deliverables-unread="some"')
    expect(some).toContain('broken.yaml 暂时读不出来，没有列在这里')
    const dir = join(e.home, 'config', 'deliverables')
    for (const f of readdirSync(dir)) writeFileSync(join(dir, f), 'title: [\n')
    const none = (await e.get('/ui/tasks/new')).html
    expect(none).toContain('data-deliverables-unread="all"')
    expect(none).toContain('现在没有能用的交付约定，建不了任务')
    expect(none).toContain('general.yaml')
    rmSync(dir, { recursive: true })
    expect((await e.get('/ui/tasks/new')).html).toContain('raindown init')
  })

  test('更多设置：缺省收起；填过的、被拒后回填的展开', async () => {
    const e = await setup()
    const page = (await e.get('/ui/tasks/new')).html
    expect(more(page)).not.toContain(' open')
    // 收起的几项都在里面。
    const inside = page.slice(page.indexOf('id="nt-more"'), page.indexOf('</details>'))
    for (const name of ['readonly', 'context', 'parent']) expect(inside).toContain(`name="${name}"`)
    expect(more((await e.get('/ui/tasks/new?parent=t-1')).html)).toContain(' open')
    const send = async (fields: Record<string, string>) =>
      more(
        (
          await e.post('/ui/tasks', {
            _key: e.hidden(page, '_key'),
            workspace: WS,
            goal: '',
            deliverable: 'general',
            ...fields,
          })
        ).html,
      )
    expect(await send({})).not.toContain(' open')
    for (const fields of [{ readonly: 'yes' }, { context: 'a.md' }, { parent: 't-没有' }])
      expect(await send(fields)).toContain(' open')
  })

  test('原来选的角色已不可用：写在这一项下面，选项里没有它，换不换项目都不会再提交它', async () => {
    const e = await setup()
    const page = (await e.get('/ui/tasks/new')).html
    const r = await e.post('/ui/tasks', {
      _key: e.hidden(page, '_key'),
      workspace: WS,
      goal: '给已经删掉的角色',
      deliverable: 'general',
      assignee: 'gone',
    })
    expect(r.status).toBeGreaterThanOrEqual(400)
    expect(r.html).toMatch(/data-unavailable="assignee">原来选的角色「gone」现在不可用/)
    const select = /<select[^>]*name="assignee"[\s\S]*?<\/select>/.exec(r.html)?.[0] ?? ''
    expect(select).toContain('<option value="" selected="">')
    expect(select).not.toContain('gone')
  })
})

describe('任务页', () => {
  test('交付约定的版本写在页尾折叠的编号里', async () => {
    const e = await setup()
    const task = await e.create()
    const version = e.store.getTask(task.id)?.deliverable?.version ?? '没有版本'
    const { html } = await e.get(`/ui/tasks/${task.id}`)
    expect(html.split(version)).toHaveLength(2)
    expect(html.indexOf(version)).toBeGreaterThan(html.indexOf('data-section="run-details"'))
    // 没有内容的不写。
    expect(visibleText(html)).not.toMatch(/没有指定技能|还没有结果单|还没有签收|还没有人领取/)
  })

  test('首次初始化后直接建任务：交结果表单有两项，"产出在哪"标必填', async () => {
    const e = await setup()
    const task = await e.create()
    expect((await e.get(`/ui/tasks/${task.id}`)).html).not.toContain('data-form="submit"')
    await e.claim(task.id)
    const page = await e.get(`/ui/tasks/${task.id}`)
    const names = [...page.html.matchAll(/name="field\.([^"]+)"/g)].map((m) => m[1])
    expect(names).toEqual(['output', 'evidence'])
    expect(fieldHtml(page.html, 'output')).toContain('data-required="true"')
    expect(fieldHtml(page.html, 'output')).toContain('maxlength="2000"')
    expect(fieldHtml(page.html, 'evidence')).not.toContain('data-required')
    expect(page.html).toContain('<title>整理上周的反馈 · Raindown</title>')
  })

  test('带观察期的约定：页面写明不影响签收，要到期检查效果在决策里写度量，链到说明（与 task show 同一句）', async () => {
    const e = await setup()
    writeFileSync(
      deliverableFile(e, 'watched'),
      [
        'title: 带观察期',
        'fields:',
        '  - { name: output, label: 产出在哪, type: text }',
        'checks:',
        '  - checker: human_confirm',
        'observation: { days: 7 }',
        '',
      ].join('\n'),
    )
    const task = await e.create({ deliverable: 'watched' })
    const page = await e.get(`/ui/tasks/${task.id}`)
    expect(page.html).toContain('data-observation="7"')
    const line = /<p data-observation=[^>]*>([\s\S]*?)<\/p>/.exec(page.html)?.[1] ?? ''
    expect(visibleText(line).replace(/\s+/g, '')).toBe(observationWords(7).replace(/\s+/g, ''))
    expect(line).toContain('href="https://github.com/ustclhx/raindown/blob/main/docs/outcomes.md"')
    expect(page.html).not.toContain('不生效')
  })

  test('查看已签收的任务：两份结果单、退回原因、签收人与本人确认，终态没有任何动作按钮', async () => {
    const e = await setup()
    const task = await e.create()
    expect((await e.post(`/ui/tasks/${task.id}/claim`)).status).toBe(303)
    expect((await e.webSubmit(task.id)).status).toBe(303)
    const first = submissions(e, task.id)[0]?.submission_id ?? ''
    const ret = await e.post(`/ui/tasks/${task.id}/return`, {
      _submission: first,
      _note: '缺少截图',
    })
    expect(ret.status).toBe(303)
    expect((await e.webSubmit(task.id, { 'field.output': '截图已补' })).status).toBe(303)
    const second = submissions(e, task.id)[1]?.submission_id ?? ''
    expect((await e.post(`/ui/tasks/${task.id}/accept`, { _submission: second })).status).toBe(303)
    expect(e.store.getTask(task.id)?.status).toBe('done')

    const page = await e.get(`/ui/tasks/${task.id}`)
    const subs = [...page.html.matchAll(/data-submission-id="([^"]+)" data-state="([^"]+)"/g)]
    expect(subs.map((m) => [m[1], m[2]])).toEqual([
      [second, 'accepted'],
      [first, 'returned'],
    ])
    expect(page.html).toContain('退回，原因：缺少截图')
    expect(page.html).toContain('签收人 <span class="font-medium">你本人</span>（本人确认）')
    expect(page.html).not.toContain('data-form=')
    expect(page.html).not.toContain('data-section="actions"')
  })

  test('网页退回：回到 running，显示原因与新的交结果表单；退回原因为空被拒', async () => {
    const e = await setup()
    const { task, submissionId } = await e.verifying()
    const before = e.eventCount()
    const blank = await e.post(`/ui/tasks/${task.id}/return`, {
      _submission: submissionId,
      _note: '   ',
    })
    expect(blank.status).toBe(400)
    expect(blank.html).toContain('invalid_arguments')
    expect(e.eventCount()).toBe(before)
    const r = await e.post(`/ui/tasks/${task.id}/return`, {
      _submission: submissionId,
      _note: '结论太笼统',
    })
    expect(r.status).toBe(303)
    expect(r.location).toBe(`/ui/tasks/${task.id}`)
    expect(e.store.getTask(task.id)?.status).toBe('running')
    const page = await e.get(`/ui/tasks/${task.id}`)
    expect(page.html).toContain('结论太笼统')
    expect(page.html).toContain('data-form="submit"')
    expect(page.html).not.toContain('data-form="sign-off"')
  })

  test('对着旧页面签收：stale_submission，第二份仍待验收，没有新事件', async () => {
    const e = await setup()
    const { task, submissionId: first } = await e.verifying()
    const oldPage = await e.get(`/ui/tasks/${task.id}`)
    expect(e.hidden(oldPage.html, '_submission')).toBe(first)
    await e.post(`/ui/tasks/${task.id}/return`, { _submission: first, _note: '再看看' })
    expect((await e.webSubmit(task.id, { 'field.output': '第二版' })).status).toBe(303)
    const second = submissions(e, task.id)[1]?.submission_id
    const before = e.eventCount()
    const r = await e.post(`/ui/tasks/${task.id}/accept`, {
      _submission: e.hidden(oldPage.html, '_submission'),
    })
    expect(r.status).toBe(409)
    expect(r.html).toContain('stale_submission')
    expect(e.eventCount()).toBe(before)
    expect(e.store.pendingSubmission(task.id)?.submission_id).toBe(second)
    expect(e.store.getTask(task.id)?.status).toBe('verifying')
    // 重渲染的页面针对的是当前待验收的第二份。
    expect(e.hidden(r.html, '_submission')).toBe(second ?? '')
    // 表单的 action 不带片段：出错页停在页首，先看到唯一的错误提示，不会直接滚到新单的签收按钮。
    const actions = [...r.html.matchAll(/<form[^>]*\saction="([^"]*)"/g)].map((m) => m[1] ?? '')
    expect(actions.length).toBeGreaterThan(3)
    for (const a of actions) expect(a).not.toContain('#')
    for (const a of [...oldPage.html.matchAll(/<form[^>]*\saction="([^"]*)"/g)])
      expect(a[1]).not.toContain('#')
  })

  test('托管任务没卡住时任务页没有操作：显示合同、状态与派工；交付任务的写入口拒绝，回复说明没有卡住', async () => {
    const e = await setup()
    const { task } = await e.managedLease()
    const page = await e.get(`/ui/tasks/${task.id}`)
    expect(page.status).toBe(200)
    expect(page.html).toContain('data-kind="managed"')
    expect(page.html).toContain('节点 n1')
    expect(page.html).not.toContain('data-form=')
    const before = e.eventCount()
    for (const [action, code] of [
      ['claim', 'wrong_task_kind'],
      ['cancel', 'wrong_task_kind'],
      ['reply', 'not_blocked'],
      ['retry', 'lease_active'],
    ] as const) {
      const r = await e.post(`/ui/tasks/${task.id}/${action}`, { _text: '好' })
      expect([action, r.status]).toEqual([action, 409])
      expect(r.html).toContain(code)
    }
    expect(e.eventCount()).toBe(before)
    expect((await e.get('/ui/tasks/t-nope')).status).toBe(404)
  })

  /** 一张卡住的托管任务；`ended` 表示执行器已退出、租约已释放。 */
  async function managedBlocked(
    reason: 'question' | 'awaiting_approval' | 'crashed' | 'other',
    o: { ended?: boolean; question?: object } = {},
  ) {
    const e = await setup()
    const { task, lease, nodes } = await e.managedLease()
    const base = { lease_token: lease.lease_token }
    const message = '节点报告：卡住了'
    if (o.ended)
      must(
        nodes.complete(lease.lease_id, {
          ...base,
          outcome: 'blocked',
          blocked_reason: reason,
          tail: ['最后一行输出'],
          message,
        }),
      )
    else
      must(
        nodes.renew(lease.lease_id, {
          ...base,
          blocked: { reason, message, ...(o.question ? { question: o.question as never } : {}) },
        }),
      )
    /** 看板上这张卡的分列，和"去处理"有没有落点。 */
    const card = async () => {
      const board = (await e.get('/ui/board')).html
      const found = boardCards(board).find((c) => c.id === task.id)
      return {
        column: found?.column,
        link: board.includes(`href="/ui/tasks/${task.id}#actions"`),
        landing: (await e.get(`/ui/tasks/${task.id}`)).html.includes('id="actions"'),
      }
    }
    return { e, task, lease, nodes, card }
  }

  test('托管任务执行器退出：看板归到等你，"去处理"落在回复与重试上；重试后重新派工、离开等你', async () => {
    const { e, task, card } = await managedBlocked('crashed', { ended: true })
    expect(await card()).toEqual({ column: 'waiting_you', link: true, landing: true })
    const page = await e.get(`/ui/tasks/${task.id}`)
    expect(page.html).toContain('最后一行输出')
    expect(page.html).toContain('工具崩溃')
    const stale = await e.post(`/ui/tasks/${task.id}/retry`, { _block: '0' })
    expect(stale.status).toBe(409)
    expect(e.store.getTask(task.id)?.status).toBe('blocked')
    for (const form of ['reply', 'retry']) expect(page.html).toContain(`data-form="${form}"`)
    expect(page.html).not.toContain('data-form="approve"')
    expect(
      (await e.post(`/ui/tasks/${task.id}/retry`, { _block: e.hidden(page.html, '_block') }))
        .status,
    ).toBe(303)
    expect(e.store.getTask(task.id)?.status).toBe('queued')
    expect(e.types(task.id)).toContain('task.requeued')
    expect(await card()).toEqual({ column: 'todo', link: false, landing: false })
  })

  test('执行器还占着受阻的托管任务：能回复，不给会被拒的重试', async () => {
    const { e, task, card } = await managedBlocked('other')
    expect(await card()).toEqual({ column: 'waiting_you', link: true, landing: true })
    const page = await e.get(`/ui/tasks/${task.id}`)
    expect(page.html).toContain('data-form="reply"')
    expect(page.html).not.toContain('data-form="retry"')
    expect(page.html).not.toContain('回复或重试')
    expect(
      (await e.post(`/ui/tasks/${task.id}/retry`, { _block: e.hidden(page.html, '_block') })).html,
    ).toContain('lease_active')
    expect(
      (
        await e.post(`/ui/tasks/${task.id}/reply`, {
          _block: e.hidden(page.html, '_block'),
          _text: '继续',
        })
      ).status,
    ).toBe(303)
    expect(await card()).toMatchObject({ column: 'doing', landing: false })
  })

  test('托管任务提问：选项和自己写的回答都能提交；回复后离开等你，页面不再给操作', async () => {
    const question = {
      text: '用哪个分支？',
      options: [
        { label: '主分支', description: '直接改' },
        { label: '新分支', description: '开新的' },
      ],
      recommended: '主分支',
    }
    const { e, task, card } = await managedBlocked('question', { question })
    expect(await card()).toEqual({ column: 'waiting_you', link: true, landing: true })
    const page = await e.get(`/ui/tasks/${task.id}`)
    expect(page.html).toContain('value="新分支"')
    // 执行器还占着这一轮：只能回复，不能重试。
    expect(page.html).not.toContain('data-form="retry"')
    expect(
      (
        await e.post(`/ui/tasks/${task.id}/reply`, {
          _block: e.hidden(page.html, '_block'),
          _option: '新分支',
        })
      ).status,
    ).toBe(303)
    expect(e.store.taskReplies(task.id)).toMatchObject([
      { kind: 'text', text: '新分支', by: 'user' },
    ])
    expect(await card()).toEqual({ column: 'doing', link: false, landing: false })
  })

  test('托管任务等授权：能批准或驳回，各写一条本人的回复；别的写法不写事件', async () => {
    for (const kind of ['approve', 'deny'] as const) {
      const { e, task, card } = await managedBlocked('awaiting_approval')
      expect(await card()).toEqual({ column: 'waiting_you', link: true, landing: true })
      const page = await e.get(`/ui/tasks/${task.id}`)
      for (const form of ['approve', 'deny']) expect(page.html).toContain(`data-form="${form}"`)
      // 只有批准和驳回，没有第二个说"不"的地方。
      expect(page.html).not.toContain('data-form="reply"')
      const before = e.eventCount()
      const wrong = await e.post(`/ui/tasks/${task.id}/reply`, {
        _block: e.hidden(page.html, '_block'),
        _kind: 'accept',
      })
      expect(wrong.status).toBeGreaterThanOrEqual(400)
      expect(e.eventCount()).toBe(before)
      expect(
        (
          await e.post(`/ui/tasks/${task.id}/reply`, {
            _block: e.hidden(page.html, '_block'),
            _kind: kind,
          })
        ).status,
      ).toBe(303)
      expect(e.store.taskReplies(task.id)).toMatchObject([{ kind, by: 'user' }])
      expect(await card()).toMatchObject({ column: 'doing', landing: false })
    }
  })

  test('托管任务等授权：任务页和全部提醒都能带理由驳回，理由可以不填；没交成的填回去', async () => {
    for (const from of ['task', 'inbox'] as const)
      for (const reason of ['先别动线上，换测试环境', '']) {
        const { e, task } = await managedBlocked('awaiting_approval')
        await e.reactor?.idle()
        const item = e.store.listInboxItems({ state: 'open' }).find((i) => i.task_id === task.id)
        const [page, action] =
          from === 'task'
            ? [`/ui/tasks/${task.id}`, `/ui/tasks/${task.id}/reply`]
            : ['/ui/inbox', `/ui/items/${item?.id}/act`]
        const { html } = await e.get(page)
        const deny = /<form(?=[^>]*data-form="deny")[\s\S]*?<\/form>/.exec(html)?.[0] ?? ''
        expect(deny).toContain(`action="${action}"`)
        expect(deny).toContain('placeholder="驳回理由（可不填）"')
        const fields = formFields(deny)
        const name = from === 'task' ? '_text' : 'text'
        expect(fields[name]).toBe('')
        expect((await e.post(action, { ...fields, [name]: reason })).status).toBe(303)
        const [reply, ...more] = e.store.taskReplies(task.id)
        expect(more).toEqual([])
        expect(reply).toMatchObject({ kind: 'deny', by: 'user' })
        expect(reply?.text ?? '').toBe(reason)
        if (from === 'inbox') expect((await e.get(page)).html).toContain('已驳回')
        // 旧页面再交一次：不生效，写的理由还在。
        const again = await e.post(action, { ...fields, [name]: '再说一句' })
        expect(again.status).toBe(409)
        expect(e.store.taskReplies(task.id)).toHaveLength(1)
      }
  })

  test('任务已经取消或回复后，等节点确认期间日报不再算作等你，旧页面不能再批准', async () => {
    for (const cancel of [true, false]) {
      const { e, task, card } = await managedBlocked('awaiting_approval')
      const path = `/ui/tasks/${task.id}`
      const reports = createDailyReports({ ledger: e.store, clock: { now: Date.now } })
      const old = e.hidden((await e.get(path)).html, '_block')
      expect((await reports.today()).waiting.questions).toBe(1)
      if (cancel) must(e.tasks.cancelTask(task.id, { actor: 'user' }))
      else
        must(
          e.tasks.replyTask(
            task.id,
            { block_seq: askedSeq(e.store.taskEvents(task.id)), kind: 'deny' },
            { actor: 'user' },
          ),
        )
      expect((await reports.today()).waiting.questions).toBe(0)
      expect(await card()).toMatchObject({ column: 'doing', landing: false })
      expect((await e.post(`${path}/reply`, { _block: old, _kind: 'approve' })).status).toBe(409)
      expect(e.store.taskReplies(task.id).map((r) => r.kind)).toEqual(cancel ? [] : ['deny'])
    }
  })
  test('执行器已退出时批准会带回复排队，原表单不能再次批准', async () => {
    const { e, task } = await managedBlocked('awaiting_approval', { ended: true })
    const path = `/ui/tasks/${task.id}`
    const form = { _kind: 'approve', _block: e.hidden((await e.get(path)).html, '_block') }
    expect((await e.post(`${path}/reply`, form)).status).toBe(303)
    expect(e.store.getTask(task.id)?.status).toBe('queued')
    expect(e.types(task.id)).toContain('task.requeued_with_reply')
    await e.reactor?.idle()
    const before = e.eventCount()
    expect((await e.post(`${path}/reply`, form)).status).toBe(409)
    expect(e.eventCount()).toBe(before)
  })

  test('旧窗口的批准不能用于下一次请求', async () => {
    const { e, task, lease, nodes } = await managedBlocked('awaiting_approval')
    const path = `/ui/tasks/${task.id}`
    const old = e.hidden((await e.get(path)).html, '_block')
    must(
      e.tasks.replyTask(
        task.id,
        { block_seq: askedSeq(e.store.taskEvents(task.id)), kind: 'deny' },
        { actor: 'user' },
      ),
    )
    const token = { lease_token: lease.lease_token }
    const { reply } = must(nodes.renew(lease.lease_id, token))
    if (!reply) throw new Error('没有收到驳回')
    must(nodes.ackReply(lease.lease_id, { ...token, reply_id: reply.reply_id }))
    must(
      nodes.renew(lease.lease_id, {
        ...token,
        blocked: { reason: 'awaiting_approval', message: '另一项请求' },
      }),
    )
    await e.reactor?.idle()
    const before = e.eventCount()
    for (const form of [{ _kind: 'approve', _block: old }, { _kind: 'approve' }]) {
      const r = await e.post(`${path}/reply`, form)
      expect(r.status).toBe(409)
      expect(r.html).toContain('另一项请求')
    }
    expect(e.eventCount()).toBe(before)
  })

  test('托管审查任务页显示审查结论与对应提交，不提供合并操作', async () => {
    const e = await setup()
    const { task } = e.must(
      await e.tasks.createTask(
        {
          goal: '审查',
          workspace: WS,
          role: 'pr-reviewer',
          executor: 'claude-sdk',
          inputs: { review: { pr: 'https://github.com/acme/demo/pull/7' } },
        },
        { actor: 'user' },
      ),
    )
    const d = drafts(task.id, { ws: WS })
    const sha = 'b'.repeat(40)
    e.must(
      e.store.appendMany(
        [
          d['task.started'],
          d['lease.granted'],
          {
            ...d['task.done'],
            payload: {
              result: {
                summary: '已完成',
                executor: 'claude-sdk',
                node_id: 'n1',
                review: {
                  verdict: 'approve',
                  reviewed_sha: sha,
                  blocking: [],
                  notes: '留意 <说明>',
                },
              },
            },
          },
        ],
        sys,
      ),
    )
    const page = await e.get(`/ui/tasks/${task.id}`)
    expect(page.status).toBe(200)
    expect(page.html).toContain('审查通过')
    expect(page.html).toContain(sha)
    expect(page.html).toContain('留意 &lt;说明&gt;')
    expect(page.html).not.toContain('data-form=')
  })

  test('动态文字转义并先遮蔽登记值（含写入之后才登记的值）', async () => {
    const e = await setup()
    const late = ['plo', 'vex', 'umbra'].join('-')
    const task = await e.create({ goal: `<script>alert(1)</script> 附上 ${late}` })
    e.redactor.add('test/late', late)
    for (const path of [`/ui/tasks/${task.id}`, '/ui/board']) {
      const page = await e.get(path)
      expect(page.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
      expect(page.html).not.toContain('<script>alert(1)')
      expect(page.html).not.toContain(late)
    }
  })
})

describe('交结果表单', () => {
  test('网页上缺项：422，问题标在字段旁，保留输入，仍为 running；疑似密钥的值不出现在页面里', async () => {
    const e = await setup()
    const task = await e.create()
    await e.claim(task.id)
    const before = e.eventCount()
    const secretPath = `path:docs/${REGISTERED}.md`
    const url = tokenUrl()
    const r = await e.webSubmit(task.id, {
      _summary: '这段结论要保留',
      'field.output': '',
      'field.evidence': `commit:abc1234\n${url}\n${secretPath}`,
      'field.unknown_thing': '多出来的一项',
    })
    expect(r.status).toBe(422)
    expect(r.html).toContain('submission_rejected')
    expect(fieldHtml(r.html, 'output')).toContain('「产出在哪」必须填写')
    expect(fieldHtml(r.html, 'evidence')).toContain('疑似含有密钥')
    expect(r.html).toContain('约定里没有这个字段')
    expect(r.html).toContain('这段结论要保留')
    expect(r.html).not.toContain(REGISTERED)
    expect(r.html).not.toContain(url)
    expect(r.html).not.toContain(['access', 'token'].join('_'))
    expect(r.html).not.toContain('commit:abc1234')
    expect(e.store.getTask(task.id)?.status).toBe('running')
    expect(e.eventCount()).toBe(before)
    // 重渲染的表单换了新的提交键，领取编号不变。
    expect(e.hidden(r.html, '_claim')).toBe(e.store.activeClaim(task.id)?.claim_id ?? '')
    // 只缺结论时同样 422，问题标在结论旁。
    const blank = await e.webSubmit(task.id, { _summary: '  ' })
    expect(blank.status).toBe(422)
    expect(fieldHtml(blank.html, '_summary')).toContain('data-problems')
    expect(fieldHtml(blank.html, 'output')).toContain('见共享文档第三节')
  })

  test('双击提交：同一张表单并发两次，只有一份结果单、一条 submitted 与一条 checked，两次 303', async () => {
    const e = await setup()
    const task = await e.create()
    await e.claim(task.id)
    const form = await e.submitForm(task.id)
    const fields = {
      _claim: form._claim,
      _key: form._key,
      _summary: '整理好了',
      'field.output': '见共享文档第三节',
      'field.evidence': 'commit:abc1234\npath:docs/a.md',
    }
    const [a, b] = await Promise.all([
      e.post(`/ui/tasks/${task.id}/submit`, fields),
      e.post(`/ui/tasks/${task.id}/submit`, fields),
    ])
    expect([a.status, b.status]).toEqual([303, 303])
    expect(a.location).toBe(`/ui/tasks/${task.id}`)
    expect(b.location).toBe(a.location)
    const c = await e.post(`/ui/tasks/${task.id}/submit`, fields)
    expect(c.status).toBe(303)
    expect(submissions(e, task.id)).toHaveLength(1)
    const types = typesOf(e, task.id)
    expect(types.filter((t) => t === 'task.submitted')).toHaveLength(1)
    expect(types.filter((t) => t === 'task.checked')).toHaveLength(1)
    expect(submissions(e, task.id)[0]?.fields).toEqual([
      { name: 'output', type: 'text', text: '见共享文档第三节' },
      {
        name: 'evidence',
        type: 'evidence',
        refs: [
          { kind: 'commit', ref: 'abc1234' },
          { kind: 'path', ref: 'docs/a.md' },
        ],
      },
    ])
  })

  test('换键原样再送审：退回后新表单交同样内容得到新的提交编号', async () => {
    const e = await setup()
    const task = await e.create()
    await e.claim(task.id)
    expect((await e.webSubmit(task.id)).status).toBe(303)
    const first = submissions(e, task.id)[0]?.submission_id ?? ''
    await e.post(`/ui/tasks/${task.id}/return`, { _submission: first, _note: '再确认一次' })
    expect((await e.webSubmit(task.id)).status).toBe(303)
    const subs = submissions(e, task.id)
    expect(subs).toHaveLength(2)
    expect(subs[1]?.submission_id).not.toBe(first)
    expect(subs[1]?.state).toBe('pending')
  })

  test('约定字段叫 summary、idempotency_key 时也能正常交，数值与选项按类型转换', async () => {
    const e = await setup()
    writeFileSync(
      deliverableFile(e, 'odd'),
      [
        'title: 字段名特别',
        'fields:',
        '  - { name: summary, label: 摘要, type: text }',
        '  - { name: idempotency_key, label: 键, type: text }',
        '  - { name: score, label: 分数, type: number, integer: true }',
        '  - { name: level, label: 等级, type: choice, options: [高, 低] }',
        'checks:',
        '  - checker: required_fields',
        '    params: { fields: [summary, idempotency_key] }',
        '  - checker: human_confirm',
        '',
      ].join('\n'),
    )
    const task = await e.create({ deliverable: 'odd' })
    await e.claim(task.id)
    const form = await e.submitForm(task.id)
    expect(form.html).toContain('name="field.summary"')
    expect(form.html).toContain('type="radio"')
    expect(form.html).toContain('type="number"')
    const r = await e.post(`/ui/tasks/${task.id}/submit`, {
      _claim: form._claim,
      _key: form._key,
      _summary: '总的结论',
      'field.summary': '字段里的摘要',
      'field.idempotency_key': '字段里的键',
      'field.score': ' 42 ',
      'field.level': '低',
    })
    expect(r.status).toBe(303)
    const sub = submissions(e, task.id)[0]
    expect(sub?.summary).toBe('总的结论')
    expect(sub?.fields).toEqual([
      { name: 'summary', type: 'text', text: '字段里的摘要' },
      { name: 'idempotency_key', type: 'text', text: '字段里的键' },
      { name: 'score', type: 'number', number: 42 },
      { name: 'level', type: 'choice', choice: '低' },
    ])
  })

  test('大小：五个各 4000 字的中文字段能交；超过硬上限的请求在解析前被拒、无事件', async () => {
    const e = await setup()
    writeFileSync(
      deliverableFile(e, 'long'),
      [
        'title: 长文本',
        'fields:',
        ...[1, 2, 3, 4, 5].map(
          (i) => `  - { name: t${i}, label: 第${i}段, type: text, max_length: 4000 }`,
        ),
        'checks:',
        '  - checker: human_confirm',
        '',
      ].join('\n'),
    )
    const task = await e.create({ deliverable: 'long' })
    await e.claim(task.id)
    const form = await e.submitForm(task.id)
    const long = '测'.repeat(4000)
    const fields: Record<string, string> = {
      _claim: form._claim,
      _key: form._key,
      _summary: '好了',
    }
    for (const i of [1, 2, 3, 4, 5]) fields[`field.t${i}`] = long
    // 百分号编码下这份表单会膨胀到九倍，超过硬上限；multipart 按原始 UTF-8 传输。
    expect(new URLSearchParams(fields).toString().length).toBeGreaterThan(
      SUBMIT_FORM_MAX_BYTES * 0.9,
    )
    const ok = await e.post(`/ui/tasks/${task.id}/submit`, fields)
    expect(ok.status).toBe(303)
    expect(submissions(e, task.id)).toHaveLength(1)

    const other = await e.create({ deliverable: 'long' })
    await e.claim(other.id)
    const before = e.eventCount()
    const big = '测'.repeat(Math.ceil(SUBMIT_FORM_MAX_BYTES / 3) + 10)
    const declared = await e.post(`/ui/tasks/${other.id}/submit`, { ...fields, 'field.t1': big })
    expect(declared.status).toBe(413)
    // 不带 Content-Length 的流式请求体：边读边计数，超限即停。
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        const chunk = new TextEncoder().encode('x'.repeat(64 * 1024))
        for (let i = 0; i < 4; i++) ctrl.enqueue(chunk)
        ctrl.close()
      },
    })
    const streamed = await e.ui.request(`/ui/tasks/${other.id}/submit`, {
      method: 'POST',
      headers: {
        Host: HOST,
        Origin: ORIGIN,
        Cookie: e.session,
        'Content-Type': 'multipart/form-data; boundary=zzz',
      },
      body: stream,
      duplex: 'half',
    })
    expect(streamed.status).toBe(413)
    expect(e.eventCount()).toBe(before)
    expect(submissions(e, other.id)).toHaveLength(0)
  })
})

describe('网页上的其他写入口', () => {
  test('领取、回答提问、取消都以本人身份、web 渠道写入，成功后 303 回任务页', async () => {
    const e = await setup()
    const claimed = await e.create()
    const r = await e.post(`/ui/tasks/${claimed.id}/claim`)
    expect(r.status).toBe(303)
    expect(e.store.activeClaim(claimed.id)?.claimant).toBe('user')
    // 已经领过：不写事件，仍回到任务页。
    const before = e.eventCount()
    expect((await e.post(`/ui/tasks/${claimed.id}/claim`)).status).toBe(303)
    expect(e.eventCount()).toBe(before)

    const q = await deliveryQuestion(e.e)
    const page = await e.get(`/ui/tasks/${q.task.id}`)
    expect(page.html).toContain('data-form="reply"')
    expect(page.html).toContain('标题用哪个？')
    expect(page.html).toContain('（推荐）')
    const replied = await e.post(`/ui/tasks/${q.task.id}/reply`, {
      _block: e.hidden(page.html, '_block'),
      _option: 'B',
      _text: '',
    })
    expect(replied.status).toBe(303)
    await expectAnsweredVia(e.e, q, 'web', 'B')

    const cancelled = await e.create()
    expect((await e.post(`/ui/tasks/${cancelled.id}/cancel`)).status).toBe(303)
    expect(e.store.getTask(cancelled.id)?.status).toBe('cancelled')
    expect(e.events(cancelled.id).at(-1)?.actor).toBe('user')
  })

  test('冒用身份签收：网页身份固定为本人，不受请求头影响', async () => {
    const e = await setup()
    const a = await e.verifying()
    const b = await e.verifying({ workspace: OTHER_WS })
    const forged = {
      'X-Raindown-Actor': 'claude',
      Authorization: `Bearer ${testToken}`,
    }
    expect(
      (
        await e.post(
          `/ui/tasks/${a.task.id}/accept`,
          { _submission: a.submissionId },
          { headers: forged },
        )
      ).status,
    ).toBe(303)
    const accepted = e.events(a.task.id).find((ev) => ev.type === 'task.accepted')
    expect(accepted?.actor).toBe('user')
    expect(accepted?.payload).toMatchObject({ submission_id: a.submissionId, self_confirmed: true })
    expect(
      (
        await e.post(
          `/ui/tasks/${b.task.id}/return`,
          { _submission: b.submissionId, _note: '再改改' },
          { headers: forged },
        )
      ).status,
    ).toBe(303)
    expect(e.events(b.task.id).find((ev) => ev.type === 'task.returned')?.actor).toBe('user')
    // 只有 Bearer、没有会话的写请求不被当成网页请求。
    const c = await e.verifying()
    const before = e.eventCount()
    const r = await e.post(
      `/ui/tasks/${c.task.id}/accept`,
      { _submission: c.submissionId },
      { cookie: null, headers: { Authorization: `Bearer ${testToken}` } },
    )
    expect(r.status).toBe(401)
    expect(e.eventCount()).toBe(before)
  })
})

describe('跨站提交', () => {
  /** 每个写入口一张处于可以执行它的状态的任务，以及一张合法的表单。 */
  async function targets(e: UiEnv) {
    const queued = await e.create()
    const running = await e.create()
    await e.claim(running.id)
    const runningForm = await e.submitForm(running.id)
    const verifying = await e.verifying()
    const q = await deliveryQuestion(e.e)
    const newPage = await e.get('/ui/tasks/new')
    return [
      {
        path: '/ui/tasks',
        form: { _key: e.hidden(newPage.html, '_key'), workspace: WS, goal: '跨站来的任务' },
      },
      { path: `/ui/tasks/${queued.id}/claim`, form: {} },
      {
        path: `/ui/tasks/${running.id}/submit`,
        form: {
          _claim: runningForm._claim,
          _key: runningForm._key,
          _summary: '好了',
          'field.output': '见文档',
        },
      },
      {
        path: `/ui/tasks/${q.task.id}/reply`,
        form: { _block: String(askedSeq(e.e.store.taskEvents(q.task.id))), _text: '用 A' },
      },
      {
        path: `/ui/tasks/${verifying.task.id}/accept`,
        form: { _submission: verifying.submissionId },
      },
      {
        path: `/ui/tasks/${verifying.task.id}/return`,
        form: { _submission: verifying.submissionId, _note: '不行' },
      },
      { path: `/ui/tasks/${queued.id}/cancel`, form: {} },
    ]
  }

  test('有效会话从其他源提交，每个写入口都 403 origin_denied、账本不变；没有会话的同源写请求也被拒', async () => {
    const e = await setup()
    const list = await targets(e)
    const before = e.eventCount()
    const tasksBefore = e.store.listTasks({ limit: -1 }).map((t) => [t.id, t.status])
    for (const { path, form } of list) {
      for (const headers of [
        { origin: 'http://evil.test' },
        { origin: null },
        { origin: 'http://localhost:1' },
      ]) {
        const r = await e.post(path, form, headers)
        expect(r.status).toBe(403)
        expect(r.html).toContain('origin_denied')
      }
      const sameOriginCrossSite = await e.post(path, form, {
        headers: { 'Sec-Fetch-Site': 'cross-site' },
      })
      expect(sameOriginCrossSite.status).toBe(403)
      const anonymous = await e.post(path, form, { cookie: null })
      expect(anonymous.status).toBe(401)
      expect(anonymous.html).toContain('raindown ui')
      const forgedSession = await e.post(path, form, {
        cookie: `raindown_ui_session=${'B'.repeat(43)}`,
      })
      expect(forgedSession.status).toBe(401)
    }
    expect(e.eventCount()).toBe(before)
    expect(e.store.listTasks({ limit: -1 }).map((t) => [t.id, t.status])).toEqual(tasksBefore)
  })

  test('来源检查先于读取表单：跨源的超大请求同样是 403，而不是 413', async () => {
    const e = await setup()
    const task = await e.create()
    await e.claim(task.id)
    const big = 'x'.repeat(SUBMIT_FORM_MAX_BYTES + 1024)
    const r = await e.post(
      `/ui/tasks/${task.id}/submit`,
      { _summary: big },
      {
        origin: 'http://evil.test',
      },
    )
    expect(r.status).toBe(403)
    expect(r.html).toContain('origin_denied')
  })
})

test('看板与任务页的完整往返：建 → 领 → 交，全部经网页；普通任务交齐就完成', async () => {
  const e = await setup()
  const page = await e.get('/ui/tasks/new')
  const created = await e.post('/ui/tasks', {
    _key: e.hidden(page.html, '_key'),
    workspace: WS,
    goal: '网页上走一遍',
    deliverable: 'general',
  })
  const id = created.location?.split('/').at(-1) ?? ''
  expect((await e.post(`/ui/tasks/${id}/claim`)).status).toBe(303)
  expect((await e.webSubmit(id)).status).toBe(303)
  expect(e.store.getTask(id)?.status).toBe('done')
  expect(e.store.taskSubmissions(id).map((s) => s.state)).toEqual(['auto_accepted'])
})
