import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EventInput } from '../src/ledger/store.ts'
import { WS } from './delivery-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { type UiEnv, uiEnv, unescapeHtml } from './ui-fixtures.ts'
import { visibleText } from './web-wording.ts'

/** 托管任务页的"结果"与"经过"、参考资料的名称，以及提醒卡片上的入口。 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
async function setup() {
  const e = await uiEnv()
  envs.push(e)
  return e
}

const NODE = 'node:n1'
/** 直接往账本写这张任务的事件。 */
const writer = (e: UiEnv, id: string) => (type: string, payload: object, actor: string) =>
  must(
    e.store.append({ type, task_id: id, workspace: WS, payload } as unknown as EventInput, {
      actor,
    }),
  )

/** 页面里某一节看得见的文字。 */
function section(html: string, name: string): string {
  const at = html.indexOf(`data-section="${name}"`)
  if (at < 0) return ''
  const start = html.lastIndexOf('<', at)
  const tag = /^<(\w+)/.exec(html.slice(start))?.[1] ?? 'section'
  // 同名的标签会嵌套，按层数找到自己的结尾。
  let depth = 0
  for (const m of html.slice(start).matchAll(new RegExp(`<(/?)${tag}\\b`, 'g'))) {
    depth += m[1] ? -1 : 1
    if (depth === 0) return html.slice(start, start + (m.index ?? 0))
  }
  return html.slice(start)
}
const text = (html: string) => unescapeHtml(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ')
const inOrder = (hay: string, parts: string[]) => {
  let at = -1
  for (const p of parts) {
    const next = hay.indexOf(p, at + 1)
    if (next < 0) throw new Error(`“${p}”没有出现，或者顺序不对：${hay}`)
    at = next
  }
}
const started = (attempt: number) => ({
  node_id: 'n1',
  lease_id: `l-00000000000${attempt}`,
  attempt,
})

describe('托管任务页', () => {
  test('做完：结果写说明、能点的合并请求、文件和检查；经过从新到旧写全问答、重试和理由；节点只在排查用的信息里', async () => {
    const e = await setup()
    const { task } = await e.managedLease()
    const w = writer(e, task.id)
    w(
      'task.blocked',
      {
        reason: 'awaiting_approval',
        message: '想运行 git push',
        basis: 'inferred',
        lease_held: false,
      },
      NODE,
    )
    w('task.replied', { reply_id: 'r-1', kind: 'deny', text: '先别推，补上测试' }, 'user')
    w('task.requeued_with_reply', { reply_id: 'r-1' }, 'hub')
    w('task.started', started(2), NODE)
    w(
      'task.blocked',
      { reason: 'crashed', message: '工具意外退出（退出码 137）', basis: 'inferred' },
      NODE,
    )
    w('task.attempt_ended', { attempt: 2, reason: 'blocked' }, NODE)
    w(
      'task.requeued',
      { reason: 'manual', requested_by: 'user', retry_reason: '内存加大了' },
      'user',
    )
    w('task.started', started(3), NODE)
    w('task.attempt_ended', { attempt: 3, reason: 'done' }, NODE)
    w(
      'task.done',
      {
        result: {
          summary: '登录页修好了',
          executor: 'fake',
          node_id: 'n1',
          artifacts: [
            { kind: 'pr', ref: 'https://github.com/o/r/pull/7' },
            { kind: 'file', ref: 'docs/login.md', note: '说明' },
          ],
          prs: ['https://github.com/o/r/pull/7'],
          verify: [
            { cmd: ['bun', 'test'], exit_code: 0, duration_ms: 1 },
            { cmd: ['bun', 'lint'], exit_code: 2, duration_ms: 1, output_tail: ['有一处没格式化'] },
          ],
        },
      },
      NODE,
    )
    const { html } = await e.get(`/ui/tasks/${task.id}`)
    const result = text(section(html, 'result'))
    inOrder(result, [
      '结果',
      '登录页修好了',
      '合并请求： https://github.com/o/r/pull/7',
      '文件： docs/login.md （说明）',
    ])
    inOrder(text(section(html, 'checks')), [
      '检查',
      '通过： bun test',
      '没通过： bun lint （退出码 2）',
      '有一处没格式化',
    ])
    expect(section(html, 'result').split('href="https://github.com/o/r/pull/7"')).toHaveLength(2)
    inOrder(text(section(html, 'story')), [
      '做完了',
      '第 3 次开始',
      '你重试了，重新排队',
      '内存加大了',
      '停下了：工具崩溃',
      '工具意外退出（退出码 137）',
      '第 2 次开始',
      '带着回复重新排队',
      '你驳回了',
      '先别推，补上测试',
      '停下来等你批准',
      '想运行 git push',
      '第 1 次开始',
    ])
    // 确定的事不写成推断。
    expect(html).not.toContain('不一定准')
    const details = section(html, 'run-details')
    expect(details).toContain('节点 n1')
    expect(details).toContain('执行配置与工具')
    expect(html.replace(details, '')).not.toContain('节点 n1')
    // 收起来的，点开才看。
    expect(details).toMatch(/<details(?![^>]* open)[^>]*><summary/)
    // 内部状态不进看得见的文字。
    expect(visibleText(html)).not.toMatch(/crashed|awaiting_approval|派工/)
  })

  test('批准之后、要求取消之后：写现在到哪一步，不再把原来的请求当成等你做的', async () => {
    const e = await setup()
    const { task } = await e.managedLease()
    const w = writer(e, task.id)
    w(
      'task.blocked',
      { reason: 'awaiting_approval', message: '想运行推送', basis: 'reported', lease_held: true },
      NODE,
    )
    const blocked = async () => text(section((await e.get(`/ui/tasks/${task.id}`)).html, 'blocked'))
    expect(await blocked()).toContain('等待批准')
    w('task.replied', { reply_id: 'r-1', kind: 'approve' }, 'user')
    const replied = await blocked()
    expect(replied).toContain('已经回复')
    expect(replied).not.toMatch(/等待批准|想运行推送/)
    const { html } = await e.get(`/ui/tasks/${task.id}`)
    inOrder(text(section(html, 'story')), ['你批准了', '停下来等你批准', '想运行推送'])
    w('task.cancel_requested', {}, 'user')
    const cancelling = await blocked()
    expect(cancelling).toContain('正在取消')
    expect(cancelling).not.toMatch(/等待批准|想运行推送|已经回复/)
  })

  test('回复：在等批准时写文字算没有批准；没送到和正在送达写明；回答原文照写', async () => {
    const e = await setup()
    const { task } = await e.managedLease()
    const w = writer(e, task.id)
    const ask = (reason: string) =>
      w('task.blocked', { reason, message: '等你', basis: 'reported', lease_held: true }, NODE)
    ask('awaiting_approval')
    w('task.replied', { reply_id: 'r-1', kind: 'text', text: '换个写法' }, 'user')
    w(
      'task.reply_dropped',
      { reply_id: 'r-1', reason: 'round_closed', message: '这条回复没有送达，原因：变了。' },
      NODE,
    )
    w('task.unblocked', {}, NODE)
    ask('question')
    w('task.replied', { reply_id: 'r-2', kind: 'text', text: '用新分支' }, 'user')
    const story = text(section((await e.get(`/ui/tasks/${task.id}`)).html, 'story'))
    inOrder(story, [
      '你回复了（正在送达）',
      '用新分支',
      '停下来问你',
      '自己接着做了',
      '你没有批准，并回复（没有送到）',
      '换个写法',
      '停下来等你批准',
    ])
  })

  test('没做成写原因，取消写谁取消的和理由；没有可写的就没有结果一节', async () => {
    const e = await setup()
    const failed = await e.managedLease()
    writer(e, failed.task.id)(
      'task.failed',
      {
        result: {
          summary: '做到一半',
          executor: 'fake',
          node_id: 'n1',
          reason: 'timeout',
          reported_reason: '接口一直没响应',
        },
      },
      NODE,
    )
    inOrder(text(section((await e.get(`/ui/tasks/${failed.task.id}`)).html, 'result')), [
      '为什么没做成',
      '超过了规定的时间',
      '接口一直没响应',
      '做到一半',
    ])
    const other = await setup()
    const running = await other.managedLease()
    expect((await other.get(`/ui/tasks/${running.task.id}`)).html).not.toContain(
      'data-section="result"',
    )
    const w = writer(other, running.task.id)
    w('task.cancel_requested', { reason: '不需要了' }, 'user')
    w('task.cancelled', { node_id: 'n1' }, NODE)
    const { html } = await other.get(`/ui/tasks/${running.task.id}`)
    inOrder(text(section(html, 'result')), ['为什么取消', '你取消了这张任务', '不需要了'])
    inOrder(text(section(html, 'story')), ['已取消', '你要求取消', '不需要了', '第 1 次开始'])
  })

  test('中途没做成、后来重试过的，经过里写原因；最后一次的原因只写在结果里', async () => {
    const e = await setup()
    const { task } = await e.managedLease()
    const w = writer(e, task.id)
    const fail = (reported_reason: string) =>
      w(
        'task.failed',
        {
          result: {
            summary: '做到一半',
            executor: 'fake',
            node_id: 'n1',
            reason: 'timeout',
            reported_reason,
          },
        },
        NODE,
      )
    fail('接口一直没响应')
    w('task.requeued', { reason: 'manual', requested_by: 'user' }, 'user')
    w('task.started', started(2), NODE)
    fail('磁盘满了')
    const { html } = await e.get(`/ui/tasks/${task.id}`)
    const story = text(section(html, 'story'))
    inOrder(story, [
      '没做成',
      '第 2 次开始',
      '你重试了',
      '没做成',
      '超过了规定的时间',
      '接口一直没响应',
    ])
    expect(story).not.toContain('磁盘满了')
    expect(text(section(html, 'result'))).toContain('磁盘满了')
  })

  test('经过先显示 10 条，更早的收起；很长的原话先收起，点开看全文', async () => {
    const e = await setup()
    const { task } = await e.managedLease()
    const w = writer(e, task.id)
    const long = `开头${'很长的说明'.repeat(100)}结尾`
    for (let i = 1; i <= 6; i++) {
      w(
        'task.blocked',
        { reason: 'question', message: long, basis: 'reported', lease_held: true },
        NODE,
      )
      w('task.unblocked', {}, NODE)
    }
    const story = section((await e.get(`/ui/tasks/${task.id}`)).html, 'story')
    // 1 次开始 + 6 次停下 + 6 次接着做 = 13 条。
    expect(story).toContain('更早的 3 条')
    const [shown, older] = story.split('data-story-older')
    expect(shown?.split('data-story=').length).toBe(11)
    expect(older?.split('data-story=').length).toBe(4)
    expect(shown).toContain('（点开看全文）')
    expect(shown).toContain('结尾')
  })

  test('参考资料：数据源、建议、任务的标识换成名称和链接，查不到的照旧显示标识', async () => {
    const e = await setup()
    const dir = join(e.home, 'config', 'sources')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'site.yaml'), `name: 示例站\nworkspace: ${WS}\norigin: internal\n`)
    const ref = await e.create({ goal: '先前那件事\n第二行' })
    const task = await e.create({
      context: [
        'source:site',
        `task:${ref.id}`,
        'source:nosuch',
        'suggestion:nosuch',
        '看一下首页',
      ],
    })
    const html = section((await e.get(`/ui/tasks/${task.id}`)).html, 'contract')
    expect(html).toContain('href="/ui/sources/site"')
    expect(html).toContain('>示例站</a>')
    expect(html).toContain(`href="/ui/tasks/${ref.id}"`)
    expect(html).toContain('>先前那件事</a>')
    expect(html).not.toContain('source:site')
    for (const raw of ['source:nosuch', 'suggestion:nosuch', '看一下首页'])
      expect(html).toContain(raw)
  })
})

test('驳回之后工具接着动，经过写"收到了驳回"，不写"接着做了"', async () => {
  const e = await setup()
  const { task } = await e.managedLease()
  const w = writer(e, task.id)
  w(
    'task.blocked',
    { reason: 'awaiting_approval', message: '想运行 git push', lease_held: true },
    NODE,
  )
  w('task.replied', { reply_id: 'r-1', kind: 'deny' }, 'user')
  w('task.unblocked', { reply_id: 'r-1' }, NODE)
  const story = text(section((await e.get(`/ui/tasks/${task.id}`)).html, 'story'))
  expect(story).toContain('工具收到了驳回')
  expect(story).not.toContain('接着做了')
})

describe('提醒卡片的入口', () => {
  const card = (html: string, id: string) => {
    const at = html.indexOf(`data-id="${id}"`)
    if (at < 0) throw new Error(`没有提醒 ${id}`)
    return html.slice(at, html.indexOf('</article>', at))
  }

  test('崩溃能去任务页处理，重试提醒能去任务页看；提问没有这个按钮', async () => {
    const e = await setup()
    const { task } = await e.managedLease()
    const w = writer(e, task.id)
    const q = w(
      'task.blocked',
      { reason: 'question', message: '用哪个？', basis: 'reported', lease_held: true },
      NODE,
    )
    await e.reactor?.idle()
    expect(card((await e.get('/ui/inbox')).html, `blk.${q.seq}`)).not.toContain('data-task-link')
    const crash = w(
      'task.blocked',
      { reason: 'crashed', message: '工具意外退出（退出码 1）' },
      NODE,
    )
    await e.reactor?.idle()
    const crashed = card((await e.get('/ui/inbox')).html, `blk.${crash.seq}`)
    expect(crashed).toContain(`href="/ui/tasks/${task.id}#actions"`)
    expect(crashed).toContain('去任务页处理')
    expect(crashed).not.toContain('不一定准')
    // 工具已经不在了：任务页先给重试，回复排在后面。
    const actions = section((await e.get(`/ui/tasks/${task.id}`)).html, 'actions')
    expect(actions.indexOf('data-form="retry"')).toBeGreaterThan(0)
    expect(actions.indexOf('data-form="retry"')).toBeLessThan(actions.indexOf('data-form="reply"'))
    const retry = w('task.requeued', { reason: 'manual', requested_by: 'user' }, 'user')
    await e.reactor?.idle()
    const retried = card((await e.get('/ui/inbox')).html, `retry.${retry.seq}`)
    expect(retried).toContain('已重试：托管任务')
    expect(retried).toContain('去任务页看')
    expect(retried).not.toContain('写的理由')
  })

  test('自动化提醒：正文末尾的角色页地址换成按钮', async () => {
    const e = await setup()
    must(
      e.store.append(
        {
          type: 'inbox.item_created',
          workspace: WS,
          payload: {
            item_id: 'auto.bot.site-down.2026-12-23',
            source: 'automation',
            source_ref: 'bot/site-down',
            level: 'decide',
            title: '自动评审的自动化规则 site-down：今天开的任务到上限了',
            body: '到上限了。\n\n角色页：/ui/roles/bot#automation',
          },
        } as EventInput,
        { actor: 'hub' },
      ),
    )
    const c = card((await e.get('/ui/inbox')).html, 'auto.bot.site-down.2026-12-23')
    expect(c).toContain('href="/ui/roles/bot#automation"')
    expect(c).toContain('去角色页看这条规则')
    expect(c).not.toContain('角色页：/ui')
  })
})

test('页面开头并排的几个按钮（新建项目、日报等）之间留出间距', () => {
  const css = readFileSync(join(import.meta.dir, '../src/ui/static/app.css'), 'utf8')
  const rule = /^\.lead-actions \{([^}]*)\}/m.exec(css)?.[1] ?? ''
  expect(rule).toMatch(/display:\s*flex/)
  expect(rule).toMatch(/gap:\s*[1-9]\d*px/)
})

test('两次执行：首轮交付物不串到第二次，非网页地址无链接，重复网址只列一次', async () => {
  const e = await setup()
  const { task, lease } = await e.managedLease()
  const w = writer(e, task.id)
  w(
    'task.reported',
    {
      attempt: 1,
      lease_id: lease.lease_id,
      status: 'ready',
      summary: '已有结果',
      deliverables: ['https://github.com/example/shop/pull/9'],
    },
    NODE,
  )
  w('task.failed', { message: '检查失败' }, NODE)
  w('task.requeued', { reason: 'manual', requested_by: 'user' }, 'user')
  w('task.started', { ...started(2), unisolated: '未隔离' }, NODE)
  const pr = 'https://github.com/example/shop/pull/10'
  w(
    'task.done',
    {
      result: {
        summary: '通过',
        executor: 'fake',
        node_id: 'n1',
        artifacts: [
          { kind: 'url', ref: 'ftp://example.org' },
          { kind: 'pr', ref: pr },
        ],
        prs: [pr],
      },
    },
    NODE,
  )
  const page = await e.get(`/ui/tasks/${task.id}`)
  const body = section(page.html, 'result')
  expect(body).not.toContain('pull/9')
  expect(body).not.toContain('href="ftp:')
  expect(body.split(pr)).toHaveLength(3)
  expect(section(page.html, 'story')).toContain('第 2 次开始（没有限制读写范围，或没能确认）')
})

test('Codex 终端的文件夹信任提示没有请求编号，网页和推送仍标为推断', async () => {
  const e = await setup()
  const { task } = await e.managedLease('codex-orca')
  const ask = writer(e, task.id)(
    'task.blocked',
    { message: '文件夹信任提示', reason: 'awaiting_approval', basis: 'inferred', lease_held: true },
    NODE,
  )
  await e.reactor?.idle()
  const item = e.store.getInboxItem(`blk.${ask.seq}`)
  if (!item) throw new Error('没有提醒')
  expect((await e.get('/ui/inbox')).html).toContain('不一定准')
  expect((await e.get(`/ui/tasks/${task.id}`)).html).toContain('不一定准')
  const { toOutbound } = await import('../src/channels/render.ts')
  expect(toOutbound(item, { ledger: e.store, snippetMax: 1500 }).text).toContain('不一定准')
})
