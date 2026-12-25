import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { friendlyMessage } from '../src/ui/error-text.ts'
import { WS } from './delivery-fixtures.ts'
import { extraScripts } from './shell-html.ts'
import { LAYOUTS, type UiEnv, uiEnv } from './ui-fixtures.ts'

/**
 * 网页文字与区块顺序（第 7A 节，文案顾问意见）：错误提示说人话、等验收时先看结果单、
 * 取消要确认、新建页必填项先拦下。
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

const at = (html: string, needle: string) => {
  const i = html.indexOf(needle)
  expect(i).toBeGreaterThan(-1)
  return i
}

describe('出错提示', () => {
  test('结果单已换新：中文说明，不出现命令行用法和错误码文字', async () => {
    const e = await setup()
    const { task, submissionId } = await e.verifying()
    await e.post(`/ui/tasks/${task.id}/return`, { _submission: submissionId, _note: '再看看' })
    await e.webSubmit(task.id, { 'field.output': '第二版' })
    const r = await e.post(`/ui/tasks/${task.id}/accept`, { _submission: submissionId })
    expect(r.status).toBe(409)
    expect(r.html).toContain('data-error-code="stale_submission"')
    expect(r.html).toContain('这份结果单已经不是当前的那份了')
    expect(r.html).not.toContain('task show')
    expect(r.html).not.toContain('错误码')
  })

  test('任务状态已变化：换成中文，不出现英文状态名', async () => {
    const e = await setup()
    const { task: v } = await e.verifying()
    const cancelled = await e.post(`/ui/tasks/${v.id}/cancel`)
    expect(cancelled.status).toBe(303)
    const twice = await e.post(`/ui/tasks/${v.id}/cancel`)
    expect(twice.html).toContain('任务的状态已经变了，现在不能做这个操作')
    expect(twice.html).not.toContain('终态')
    expect(twice.html).not.toMatch(/任务状态为 \w+/)
  })

  test('找不到任务：标题和说明都是中文，保留回看板的链接', async () => {
    const e = await setup()
    const r = await e.get('/ui/tasks/t-nope')
    expect(r.status).toBe(404)
    expect(r.html).toContain('找不到这张任务')
    expect(r.html).toContain('任务编号可能有误。')
    expect(r.html).toContain('href="/ui/board"')
  })

  test('来源被拦：说明不暴露内部词', async () => {
    const e = await setup()
    const r = await e.post('/ui/tasks', {}, { origin: 'http://evil.example' })
    expect(r.status).toBe(403)
    expect(r.html).toContain('data-error-code="origin_denied"')
    expect(r.html).toContain('为了安全，这次操作没有生效')
  })

  test('新建页不填目标：先拦下，提示请填写目标，不出现英文校验信息', async () => {
    const e = await setup()
    const page = await e.get('/ui/tasks/new')
    const r = await e.post('/ui/tasks', {
      _key: e.hidden(page.html, '_key'),
      workspace: WS,
      goal: '   ',
      deliverable: 'general',
    })
    expect(r.status).toBe(400)
    expect(r.html).toContain('请填写目标')
    expect(r.html).not.toContain('Too small')
    expect(e.store.listTasks({}).length).toBe(0)
  })
})

describe('任务页的区块与文字', () => {
  test('等验收：结果单在签收、退回上方，约定和领取记录在下方；"去处理"落在最新一份结果单', async () => {
    const e = await setup()
    const { task } = await e.verifying()
    const { html } = await e.get(`/ui/tasks/${task.id}`)
    const sub = at(html, 'data-section="submissions"')
    const act = at(html, 'data-section="actions"')
    expect(sub).toBeLessThan(act)
    expect(act).toBeLessThan(at(html, 'data-section="deliverable"'))
    expect(act).toBeLessThan(at(html, 'data-section="claims"'))
    expect(html.match(/id="actions"/g)).toHaveLength(1)
    expect(at(html, 'id="actions"')).toBeLessThan(act)
    expect(html).toContain('<h2>验收</h2>')
    expect(html).not.toContain('可以做的事')
    expect(html).toContain('第 1 份结果单 · 待验收')
    expect(html).toContain('<dt>结论</dt>')
  })

  test('退回后补交：结果单（含退回原因）在交结果表单上方', async () => {
    const e = await setup()
    const { task, submissionId } = await e.verifying()
    await e.post(`/ui/tasks/${task.id}/return`, { _submission: submissionId, _note: '少了截图' })
    const { html } = await e.get(`/ui/tasks/${task.id}`)
    expect(at(html, 'data-section="submissions"')).toBeLessThan(at(html, 'data-section="actions"'))
    expect(html).toContain('少了截图')
    expect(html).toContain('<h2>交结果</h2>')
    expect(html.match(/id="actions"/g)).toHaveLength(1)
  })

  test('其他状态顺序不变：操作区在最前，结果单在最后；待领时标题是"领取"', async () => {
    const e = await setup()
    const task = await e.create()
    const { html } = await e.get(`/ui/tasks/${task.id}`)
    expect(at(html, 'data-section="actions"')).toBeLessThan(at(html, 'data-section="submissions"'))
    expect(html).toContain('<h2>领取</h2>')
    expect(html).toContain('id="actions"')
  })

  test('取消任务要多一步确认：折叠里才有"确认取消"，页面不用脚本', async () => {
    const e = await setup()
    const task = await e.create()
    const { html } = await e.get(`/ui/tasks/${task.id}`)
    const d = html.slice(at(html, '<details class="cancel-task">'))
    expect(d).toContain('<summary>取消任务</summary>')
    expect(d).toContain('取消后任务就结束了，不能恢复。')
    expect(d).toContain('确认取消')
    expect(extraScripts(html)).toEqual([])
  })

  test('基本信息里的叫法，状态只显示一个说法，签收备注一行', async () => {
    const e = await setup()
    // 约定里加一条人工确认，任务页才有"要本人确认"这一行。
    const general = join(raindownPaths(e.home).config, 'deliverables/general.yaml')
    const text = readFileSync(general, 'utf8')
    writeFileSync(general, text.replace(/^checks:$/m, 'checks:\n  - checker: human_confirm'))
    const { task } = await e.verifying()
    const { html } = await e.get(`/ui/tasks/${task.id}`)
    for (const w of ['<h2>基本信息</h2>', '<dt>类型</dt>', '<dt>创建</dt>', '要本人确认：'])
      expect(html).toContain(w)
    for (const w of ['<h2>合同</h2>', '<dt>种类</dt>', '<dt>建立</dt>', '需要人看'])
      expect(html).not.toContain(w)
    expect(html).not.toMatch(/等验收 · /)
    expect(html).toContain('placeholder="可以不写，直接签收"')
    expect(html).toMatch(/<textarea id="f-note"[^>]*rows="1"/)
  })
})

describe('看板与新建页的文字', () => {
  test.each(LAYOUTS)('%s 排列：等你的能带到操作区', async (layout) => {
    const e = await setup()
    const { task } = await e.verifying()
    const { html } = await e.get(`/ui/board?layout=${layout}`)
    // 清单在右边直接签收，不用再去任务页。
    expect(html).toContain(
      layout === 'list' ? 'data-form="sign-off"' : `href="/ui/tasks/${task.id}#actions"`,
    )
  })

  test('没有任务的提示：整个看板与按项目筛选后各一句', async () => {
    const e = await setup()
    expect((await e.get('/ui/board')).html).toContain('还没有任务')
    const filtered = await e.get(`/ui/board?workspace=${encodeURIComponent(WS)}`)
    expect(filtered.html).toContain('这个项目下还没有任务')
  })

  test('新建页：必填标记、占位提示和新的叫法', async () => {
    const e = await setup()
    const { html } = await e.get('/ui/tasks/new')
    for (const w of [
      '项目（必填）',
      '目标（必填）',
      '交付约定（必填）',
      '参考资料（一行一条，可不填）',
      '上级任务（可不填）',
      'placeholder="写清楚要做成什么"',
      'placeholder="填任务编号"',
      '创建任务',
    ])
      expect(html).toContain(w)
    expect(html).toMatch(/<textarea id="nt-goal"[^>]*required/)
    expect(html).not.toContain('>建任务<')
  })

  test('侧栏左上角是 Raindown，点它回看板', async () => {
    const e = await setup()
    for (const path of ['/ui/board', '/ui/tasks/new', '/ui/inbox']) {
      const { html } = await e.get(path)
      expect(html).toMatch(/<aside[^>]*><a href="\/ui\/board"[^>]*><img [^>]*>Raindown<\/a>/)
    }
  })
})

describe('"需要我的"页', () => {
  test('没有任何条目时不显示带 0 的小标签；分组标题没有英文', async () => {
    const e = await setup()
    const { html } = await e.get('/ui/inbox')
    for (const id of ['lvl-interrupt', 'lvl-decide', 'lvl-digest', 'waiting'])
      expect(html).not.toContain(`id="${id}"`)
    expect(html).toContain('没有提醒')
    for (const w of ['Interrupt', 'Decide', 'Digest', '带外操作']) expect(html).not.toContain(w)
  })
})

describe('角色相关错误码的说明（10B）', () => {
  /** 码 → 必须写明的"这次有没有生效"的关键词。 */
  const CASES: [string, string][] = [
    ['hub_tokens_write_failed', '重启后'],
    ['role_write_failed', '这次没有保存'],
    ['role_remove_failed', '已经全部撤销'],
    ['config_commit_failed', '这次没有保存'],
    ['unknown_workspace', '这次没有生效'],
    ['invalid_role', '这次操作没有生效'],
    ['role_kind_immutable', '这次没有保存'],
    ['credential_not_issued', '没有生效'],
    ['already_claimed', '这次没有领到'],
    ['not_handoffable', '这次没有换手'],
    ['stop_unconfirmed', '这次没有换手'],
    ['handoff_stale', '这次没有换手'],
  ]
  test('每个码都有中文说明、写明这次生效了没有，不出现内部词、路径和命令', () => {
    for (const [code, must] of CASES) {
      const text = friendlyMessage({
        code,
        message: 'raw',
        details: { problems: [1], files_not_removed: [] },
      })
      expect(text, code).not.toBeNull()
      expect(text, code).toContain(must)
      for (const bad of [
        'token',
        '登记表',
        '登记里',
        'config',
        '仓库',
        '中枢',
        '.yaml',
        'raindown ',
        '/',
      ]) {
        expect(text, `${code} 含 ${bad}`).not.toContain(bad)
      }
    }
  })

  test('签发失败：有残留文件与没有残留文件分别说', () => {
    const left = friendlyMessage({
      code: 'credential_not_issued',
      message: '',
      details: { files_not_removed: ['/x'] },
    })
    const none = friendlyMessage({
      code: 'credential_not_issued',
      message: '',
      details: { files_not_removed: [] },
    })
    expect(left).toContain('残留的凭据文件没能自动删掉')
    expect(none).toContain('也没有留下记录')
  })

  test('停手确认的说明原样引用勾选框的字', () => {
    expect(friendlyMessage({ code: 'stop_unconfirmed', message: '' })).toContain(
      '“我已确认它停下了”',
    )
  })
})
