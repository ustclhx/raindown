import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeResearch } from '@raindown/core'
import { stringify } from 'yaml'
import { internalHeaderOf, skillHeaderOf } from '../../core/test/helpers.ts'
import { WS } from './delivery-fixtures.ts'
import {
  brainOf,
  CURATOR,
  commitBrain,
  doc,
  FR,
  KB_ROLES,
  NORM,
  normDoc,
  proposedKb,
  put,
  readBrain,
} from './kb-diff-fixtures.ts'
import { roleSecret } from './roles-fixtures.ts'
import { currentOf } from './shell-html.ts'
import { formFields, ORIGIN, type UiEnv, uiEnv, unescapeHtml } from './ui-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/**
 * 知识页与审知识修改（add-reviewed-knowledge 第 8B 节；task-board-web 增量"知识页""审知识差异只批或驳"
 * "知识页的新建、编辑与整理入口""任务页的规范与技能"）。在与接口同一个账本、同一个建议服务上挂网页，
 * 带会话 cookie 与 Origin 发请求；brain 是临时数据目录里的真实 git 仓库。
 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

async function setup() {
  const e = await uiEnv({ roles: true, extraRoles: KB_ROLES })
  envs.push(e)
  return e
}

const checks = (list: Record<string, boolean>) =>
  expect(
    Object.entries(list)
      .filter(([, v]) => !v)
      .map(([k]) => k),
  ).toEqual([])

/** 打开一页：同时过一遍可见文字守卫。 */
async function open(e: UiEnv, path: string) {
  const r = await e.get(path)
  expect(webWordingProblems(r.html).map((p) => p.word)).toEqual([])
  return { ...r, text: visibleText(unescapeHtml(r.html)) }
}

const titleOf = (html: string) => /<title>([^<]+)<\/title>/.exec(html)?.[1] ?? ''
/** 规范：测试时钟在 2026-10 月，生效日期写在它之前。 */
const norm = (v: number, body = '正文\n') => normDoc(v, body, { effective_on: '2026-10-01' })
const NORM_FILE = `${NORM}.md`
const V1 = '结果单写明怎么核实。\n'
const V2 = '结果单写明怎么核实，附上截图。\n'

async function withNorm(e: UiEnv) {
  put(e.e, NORM_FILE, norm(1, V1))
  await commitBrain(e.e)
}

describe('不懂技术的人批一条规范（从导航逐页点进去）', () => {
  test('看板看到"知识修改：<路径>" → 打开看差异 → 批准 → 知识页看到新内容；页面上没有能改正文的框', async () => {
    const e = await setup()
    await withNorm(e)
    const id = await proposedKb(e.e, CURATOR, NORM, norm(2, V2))

    // 导航里的"看板"。
    const board = await open(e, '/ui/board')
    const href = new RegExp(`href="(/ui/suggestions/${id}[^"]*)"`).exec(board.html)?.[1] ?? ''
    checks({
      看板有卡片: board.text.includes(`知识修改：${NORM}`),
      卡片链到建议页: href.startsWith(`/ui/suggestions/${id}`),
    })
    // 知识首页也列着这份待批的修改。
    const home = await open(e, '/ui/knowledge')
    checks({
      知识首页标题: titleOf(home.html) === '知识 · Raindown',
      首页列出待批修改: home.html.includes(`/ui/suggestions/${id}`),
    })

    const page = await open(e, href.replaceAll('&amp;', '&'))
    const inputs = [...page.html.matchAll(/<(?:input|textarea|select)\b[^>]*name="([^"]+)"/g)].map(
      (m) => m[1],
    )
    checks({
      打开: page.status === 200,
      // 已有的规范：标题用知识库里现在的标题，路径留在"改哪一条"里。
      标题: titleOf(page.html) === '知识修改：报告怎么核实 · Raindown',
      写明路径: page.html.includes(`<code>${NORM}</code>`),
      导航标知识: currentOf(page.html).join() === '知识',
      有删掉的行: /data-op="del"[^>]*>[\s\S]*?结果单写明怎么核实。/.test(page.html),
      有加上的行: /data-op="add"[^>]*>[\s\S]*?附上截图/.test(page.html),
      行首记号不只靠颜色: page.html.includes('class="diff-mark" aria-hidden="true">+</span>'),
      一句话: page.text.includes('批准后立刻生效，之后相关角色都会照着这份内容做事'),
      写明设置在哪: page.text.includes('两条 --- 之间是这条知识的设置'),
      // 页面上只有指纹（隐藏）和驳回理由两项输入：没有能改正文的框。
      只有指纹与驳回理由: inputs.sort().join(',') === 'fingerprint,reason',
    })
    const fingerprint = e.hidden(page.html, 'fingerprint')
    const ok = await e.post(`/ui/suggestions/${id}/approve`, { fingerprint })
    expect([ok.status, ok.location]).toEqual([303, `/ui/suggestions/${id}`])
    const after = await open(e, `/ui/suggestions/${id}`)
    checks({
      已批准: after.html.includes('data-suggestion-state="approved"'),
      没有批准按钮: !after.html.includes('data-form="kb-approve"'),
      链到条目: after.html.includes(`href="/ui/knowledge/entry/${NORM}"`),
      写进去的就是看到的: readBrain(e.e, NORM_FILE) === norm(2, V2),
    })
    const entry = await open(e, `/ui/knowledge/entry/${NORM}`)
    checks({
      条目页: entry.status === 200,
      条目标题: titleOf(entry.html) === '报告怎么核实 · 规范 · Raindown',
      新内容: entry.html.includes('附上截图'),
    })
  })
})

describe('审知识修改的状态', () => {
  test('打开后条目被本人改过：点批准得到说明、换成最新的样子，只能驳回；文件保持本人改的', async () => {
    const e = await setup()
    await withNorm(e)
    const id = await proposedKb(e.e, CURATOR, NORM, norm(2, V2))
    const page = await open(e, `/ui/suggestions/${id}`)
    const fingerprint = e.hidden(page.html, 'fingerprint')
    const mine = norm(2, '本人在中间改的。\n')
    put(e.e, NORM_FILE, mine)
    await commitBrain(e.e)
    const stale = await e.post(`/ui/suggestions/${id}/approve`, { fingerprint })
    const text = visibleText(unescapeHtml(stale.html))
    expect(webWordingProblems(stale.html)).toEqual([])
    checks({
      状态码: stale.status === 409,
      不是空白页: stale.html.includes('data-section="diff"'),
      说明: text.includes('刚才点批准没有生效，知识库没有变：这条知识在此之前已被改过'),
      重新打开本页: stale.html.includes(`<a href="/ui/suggestions/${id}">重新打开本页</a>`),
      不叫人刷新: !text.includes('刷新'),
      驳回不折叠: !/<details[^>]*data-section="reject"/.test(stale.html),
      换成最新: stale.html.includes('data-review="base_changed"'),
      没有批准: !stale.html.includes('data-form="kb-approve"'),
      能驳回: stale.html.includes('data-form="suggestion-reject"'),
      文件没动: readBrain(e.e, NORM_FILE) === mine,
      仍待批: e.store.getSuggestion(id)?.state === 'pending',
    })
    const rej = await e.post(`/ui/suggestions/${id}/reject`, { reason: '已经改过了' })
    expect([rej.status, e.store.getSuggestion(id)?.state]).toEqual([303, 'rejected'])
  })

  test('旧页面在这份被新的一份取代后点批准：写明已被取代并链到新的一份，知识库没有变', async () => {
    const e = await setup()
    await withNorm(e)
    const old = await proposedKb(e.e, CURATOR, NORM, norm(2, V2))
    const page = await open(e, `/ui/suggestions/${old}`)
    const fingerprint = e.hidden(page.html, 'fingerprint')
    const fresh = await proposedKb(e.e, CURATOR, NORM, norm(2, '换一种写法。\n'), { replaces: old })
    const r = await e.post(`/ui/suggestions/${old}/approve`, { fingerprint })
    const text = visibleText(unescapeHtml(r.html))
    checks({
      不是空白: r.status === 409 && r.html.includes('data-suggestion-state="superseded"'),
      说明: text.includes('这次没有批准'),
      链到新的一份: r.html.includes(`/ui/suggestions/${fresh}`),
      知识库没变: readBrain(e.e, NORM_FILE) === norm(1, V1),
    })
  })

  test('读不到知识库：写明读不到、给刷新，不能批准', async () => {
    const e = await setup()
    await withNorm(e)
    const id = await proposedKb(e.e, CURATOR, NORM, norm(2, V2))
    const git = join(brainOf(e.e), '.git')
    renameSync(git, `${git}-away`)
    try {
      const page = await open(e, `/ui/suggestions/${id}`)
      checks({
        状态: page.html.includes('data-review="unavailable"'),
        一句话: page.text.includes('现在读不到知识库'),
        没有批准: !page.html.includes('data-form="kb-approve"'),
        有刷新: page.text.includes('刷新'),
      })
    } finally {
      renameSync(`${git}-away`, git)
    }
  })

  test('批准表单多带一项（例如改过的正文）被拒，建议仍待批、文件没动', async () => {
    const e = await setup()
    await withNorm(e)
    const id = await proposedKb(e.e, CURATOR, NORM, norm(2, V2))
    const fingerprint = e.hidden((await e.get(`/ui/suggestions/${id}`)).html, 'fingerprint')
    const r = await e.post(`/ui/suggestions/${id}/approve`, { fingerprint, after: norm(3) })
    checks({
      被拒: r.status === 400,
      仍待批: e.store.getSuggestion(id)?.state === 'pending',
      文件没动: readBrain(e.e, NORM_FILE) === norm(1, V1),
    })
  })

  test('差异里的标签与控制字符原样显示、不执行；末尾没有换行另起一行写明', async () => {
    const e = await setup()
    // 现在的文件里有一个控制字符（本人手写进去的）：删掉的那一行把它写成 \u{7}，看得见。
    const bell = String.fromCharCode(7)
    put(e.e, NORM_FILE, norm(1, `旧的一行${bell}带响铃\n`))
    await commitBrain(e.e)
    const tail = '<script>alert(1)</script>末行没有换行'
    const id = await proposedKb(e.e, CURATOR, NORM, norm(2, `第一行\n${tail}`))
    const page = await open(e, `/ui/suggestions/${id}`)
    checks({
      不执行: !page.html.includes('<script>alert'),
      转义后可见: page.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'),
      控制字符可见: /data-op="del"[\s\S]*?旧的一行\\u\{7\}带响铃/.test(page.html),
      不原样出现: !page.html.includes(bell),
      末尾没有换行: page.html.includes('data-no-eol') && page.text.includes('末尾没有换行'),
    })
  })

  test('能读外部内容的角色提的修改：放进外框，写明来自外部、没有核实', async () => {
    const e = await setup()
    await withNorm(e)
    const id = await proposedKb(e.e, FR, NORM, norm(2, V2))
    const page = await open(e, `/ui/suggestions/${id}`)
    checks({
      外框: page.html.includes('class="external-box"'),
      未核实: page.text.includes('外部内容 · 未核实'),
      批准前提醒: page.text.includes('没有人核实过'),
    })
  })
})

describe('同源检查与停止时不写', () => {
  test('每个新表单：跨站提交被拒且不写；同源的正向对照写成功', async () => {
    const e = await setup()
    await withNorm(e)
    const cross = { origin: 'http://evil.example' }
    // 新建
    const fields = {
      tier: 'norm',
      name: 'cite-sources',
      title: '写明出处',
      summary: '引用要写出处',
      body: '引用别人的话要写出处。\n',
      version: '1',
      effective_on: '2026-12-01',
      workspace: '',
      check: 'human',
    }
    const denied = await e.post('/ui/knowledge/new', fields, cross)
    expect([denied.status, existsSync(join(brainOf(e.e), 'norms/cite-sources.md'))]).toEqual([
      403,
      false,
    ])
    const created = await e.post('/ui/knowledge/new', fields)
    expect([created.status, created.location]).toEqual([
      303,
      '/ui/knowledge/entry/norms/cite-sources?saved=1',
    ])
    // 编辑
    const edit = await e.get(`/ui/knowledge/entry/${NORM}/edit`)
    const base = e.hidden(edit.html, '_base')
    const change = {
      ...fields,
      name: 'report-how-verified',
      body: '改过的正文。\n',
      version: '2',
      _base: base,
    }
    const { tier: _t, ...editFields } = change
    const editDenied = await e.post(`/ui/knowledge/entry/${NORM}/edit`, editFields, cross)
    expect([editDenied.status, readBrain(e.e, NORM_FILE) === norm(1, V1)]).toEqual([403, true])
    const edited = await e.post(`/ui/knowledge/entry/${NORM}/edit`, editFields)
    expect([edited.status, readBrain(e.e, NORM_FILE).includes('改过的正文')]).toEqual([303, true])
    // 批准与驳回
    const a = await proposedKb(e.e, CURATOR, 'norms/cite-sources', norm(2, '再加一句。\n'))
    const fp = e.hidden((await e.get(`/ui/suggestions/${a}`)).html, 'fingerprint')
    const approveDenied = await e.post(`/ui/suggestions/${a}/approve`, { fingerprint: fp }, cross)
    expect([approveDenied.status, e.store.getSuggestion(a)?.state]).toEqual([403, 'pending'])
    const rejectDenied = await e.post(`/ui/suggestions/${a}/reject`, {}, cross)
    expect([rejectDenied.status, e.store.getSuggestion(a)?.state]).toEqual([403, 'pending'])
    const approved = await e.post(`/ui/suggestions/${a}/approve`, { fingerprint: fp })
    expect([approved.status, e.store.getSuggestion(a)?.state]).toEqual([303, 'approved'])
    const b = await proposedKb(e.e, CURATOR, NORM, norm(3, '第三版。\n'))
    const rejected = await e.post(`/ui/suggestions/${b}/reject`, {})
    expect([rejected.status, e.store.getSuggestion(b)?.state]).toEqual([303, 'rejected'])
  })

  test('Raindown 在停时新建不写、说明原因；恢复后同一份表单保存成功', async () => {
    const e = await setup()
    await withNorm(e)
    const fields = {
      tier: 'internal',
      type: 'note',
      name: 'meeting',
      title: '周会记录',
      summary: '周会说了什么',
      body: '周会记录。\n',
      workspace: '',
    }
    e.setStopping(true)
    const busy = await e.post('/ui/knowledge/new', fields)
    const text = visibleText(unescapeHtml(busy.html))
    checks({
      没保存: busy.status === 503 && !existsSync(join(brainOf(e.e), 'internal/meeting.md')),
      说明: text.includes('Raindown 正在停止，这次没有保存'),
      保留已填的: busy.html.includes('周会记录。'),
    })
    e.setStopping(false)
    const ok = await e.post('/ui/knowledge/new', fields)
    expect([ok.status, existsSync(join(brainOf(e.e), 'internal/meeting.md'))]).toEqual([303, true])
  })

  test('角色凭据打不开知识页：只有登录提示', async () => {
    const e = await setup()
    await withNorm(e)
    const r = await e.ui.request('/ui/knowledge', {
      headers: { Host: new URL(ORIGIN).host, Authorization: `Bearer ${roleSecret(CURATOR)}` },
    })
    const html = await r.text()
    expect([r.status, html.includes(NORM), html.includes('请运行 raindown ui 登录')]).toEqual([
      401,
      false,
      true,
    ])
    // 正向对照：网页会话能打开，列着这条规范。
    expect((await e.get('/ui/knowledge/norms')).html.includes(NORM)).toBe(true)
  })
})

describe('外部调研与整理成内部知识', () => {
  async function researchEntry(e: UiEnv, body: string, title = '竞品定价调研') {
    const w = await writeResearch(
      e.home,
      { workspace: WS, title, summary: '三家竞品的定价', body, sources: ['https://example.com/p'] },
      { writer: { kind: 'user' }, random: () => 'a1b2c3d4e5f6' },
    )
    if (!w.ok) throw new Error(w.error.code)
    return w.data.id
  }

  test('外部调研条目页：经出口、转义、外框，写明未核实；标签与控制字符不执行', async () => {
    const e = await setup()
    const bell = String.fromCharCode(7)
    const id = await researchEntry(e, `<script>alert(1)</script>${bell}价格见附表\n`, '<b>定价</b>')
    const list = await open(e, '/ui/knowledge/research')
    checks({ 列表里有: list.html.includes(id), 列表标未核实: list.text.includes('未核实') })
    const page = await open(e, `/ui/knowledge/entry/${id}`)
    checks({
      打开: page.status === 200,
      外框: page.html.includes('class="external-box"'),
      未核实: page.text.includes('未核实'),
      不执行: !page.html.includes('<script>alert') && !page.html.includes('<b>定价'),
      转义: page.html.includes('&lt;script&gt;'),
      控制字符不原样出现: !page.html.includes(bell),
      有整理入口: page.text.includes('整理成内部知识'),
    })
  })

  test('"整理成内部知识"只预填项目与出处，不搬正文；只有外部调研出处时保存被拒并说明', async () => {
    const e = await setup()
    const id = await researchEntry(e, '竞品甲每月 99 元。\n')
    const page = await e.get(`/ui/knowledge/entry/${id}`)
    const link = unescapeHtml(
      /href="([^"]*\/ui\/knowledge\/new\?[^"]*)"/.exec(page.html)?.[1] ?? '',
    )
    const url = new URL(link, ORIGIN)
    expect([...url.searchParams.keys()].sort()).toEqual(['source', 'tier', 'workspace'])
    const chooser = await open(e, link)
    // 先选种类（带着项目与出处）。
    const typed = unescapeHtml(/href="([^"]*type=resource[^"]*)"/.exec(chooser.html)?.[1] ?? '')
    const form = await open(e, typed)
    checks({
      预填项目: new RegExp(`<option value="${WS}" selected`).test(form.html),
      预填出处: form.html.includes(id),
      不搬正文: !form.html.includes('竞品甲每月 99 元') && !form.html.includes('竞品定价调研'),
    })
    const r = await e.post('/ui/knowledge/new', {
      tier: 'internal',
      type: 'resource',
      resource_kind: 'other',
      name: 'pricing',
      title: '竞品定价',
      summary: '竞品的定价',
      body: '竞品甲每月 99 元。\n',
      workspace: WS,
      sources: id,
      verified_on: '2026-12-01',
    })
    const text = visibleText(unescapeHtml(r.html))
    checks({
      被拒: r.status === 400 && !existsSync(join(brainOf(e.e), 'internal/pricing.md')),
      说明: text.includes('出处里还要有一条不是外部调研的'),
      保留已填: r.html.includes('竞品甲每月 99 元。'),
    })
  })
})

describe('编辑', () => {
  test('编辑一条已有度量的决策：度量与判定日原样留着', async () => {
    const e = await setup()
    mkdirSync(join(e.home, 'config', 'sources'), { recursive: true })
    writeFileSync(
      join(e.home, 'config', 'sources', 'good-site.yaml'),
      stringify({ name: '本项目站点', workspace: WS, origin: 'internal' }),
    )
    const measure = {
      metric: 'fail_rate',
      source: 'good-site',
      baseline: 5,
      target: 2,
      observe_days: 1,
      min_samples: 100,
    }
    const path = 'internal/decisions/retry-budget.md'
    put(
      e.e,
      path,
      doc(
        internalHeaderOf('decision', {
          workspace: WS,
          sources: ['用户确认（2026-12-01）'],
          decided_on: '2026-12-20',
          judge_on: '2026-12-23',
          measure,
        }),
        '重试上限定为 3 次。\n',
      ),
    )
    await commitBrain(e.e)
    const edit = await open(e, '/ui/knowledge/entry/internal/decisions/retry-budget/edit')
    expect(edit.status).toBe(200)
    const fields = formFields(edit.html)
    const r = await e.post('/ui/knowledge/entry/internal/decisions/retry-budget/edit', {
      ...fields,
      body: '重试上限定为 5 次。\n',
    })
    expect(r.status).toBe(303)
    const saved = readBrain(e.e, path)
    checks({
      正文改了: saved.includes('重试上限定为 5 次'),
      度量还在: saved.includes('metric: fail_rate') && saved.includes('source: good-site'),
      判定日还在: saved.includes('judge_on: 2026-12-23'),
    })
  })
})

describe('任务页的规范与技能、新建任务选技能', () => {
  test('旧任务看到旧版本：规范升到 v2 后，任务页仍是 v1 并标"已有新版"', async () => {
    const e = await setup()
    await withNorm(e)
    const task = await e.create()
    const before = await open(e, `/ui/tasks/${task.id}`)
    checks({
      有一节: before.html.includes('data-section="knowledge"'),
      v1: before.text.includes('第 1 版') && before.text.includes('结果单写明怎么核实。'),
      需要人核对: before.text.includes('需要人核对'),
      没有新版标记: !before.html.includes('data-pin-now'),
    })
    put(e.e, NORM_FILE, norm(2, V2))
    await commitBrain(e.e)
    const after = await open(e, `/ui/tasks/${task.id}`)
    checks({
      仍是v1: after.text.includes('第 1 版') && !after.text.includes('附上截图'),
      已有新版: after.text.includes('已有新版，这张任务仍按建立时的版本'),
    })
  })

  test('建任务时读不到知识库：写"建任务时读不到知识库，这张任务没带规范"', async () => {
    const e = await setup()
    await withNorm(e)
    const git = join(brainOf(e.e), '.git')
    renameSync(git, `${git}-away`)
    let id = ''
    try {
      id = (await e.create()).id
    } finally {
      renameSync(`${git}-away`, git)
    }
    const page = await open(e, `/ui/tasks/${id}`)
    checks({
      说法: page.text.includes('建任务时读不到知识库，这张任务没带规范'),
      不写成没有: !page.text.includes('建任务时没有适用于它的规范'),
    })
  })

  test('签收区列出"需要人核对"的规范', async () => {
    const e = await setup()
    await withNorm(e)
    const { task } = await e.verifying()
    const page = await open(e, `/ui/tasks/${task.id}`)
    const accept = /data-form="accept"[\s\S]*?<\/form>/.exec(page.html)?.[0] ?? ''
    checks({
      签收区有: accept.includes('data-human-checks') && accept.includes('结果单写明怎么核实。'),
    })
  })

  test('新建任务选技能：列出知识库里的技能，选了建出的任务带它；技能删掉后任务页不再链到它', async () => {
    const e = await setup()
    put(
      e.e,
      'skills/weekly/SKILL.md',
      doc(skillHeaderOf('weekly', { metadata: { version: '3' } }), '先汇总再写结论。\n'),
    )
    await commitBrain(e.e)
    const form = await open(e, '/ui/tasks/new')
    checks({
      有技能: form.html.includes('name="skills" value="weekly"') && form.text.includes('版本 3'),
    })
    const r = await e.post('/ui/tasks', {
      _key: e.hidden(form.html, '_key'),
      workspace: WS,
      goal: '写周报',
      deliverable: 'general',
      skills: ['weekly'],
    })
    expect(r.status).toBe(303)
    const id = /\/ui\/tasks\/([^/?#]+)/.exec(r.location ?? '')?.[1] ?? ''
    const page = await open(e, `/ui/tasks/${id}`)
    checks({
      带着技能: page.html.includes('data-skill="skills/weekly"'),
      链到技能: page.html.includes('href="/ui/knowledge/entry/skills/weekly"'),
    })
    // 选四个：被拒并说明，不建任务。
    const before = e.store.listTasks({}).length
    const many = await e.post('/ui/tasks', {
      _key: e.hidden(form.html, '_key'),
      workspace: WS,
      goal: '写周报',
      deliverable: 'general',
      skills: ['a', 'b', 'c', 'd'],
    })
    expect([many.status, e.store.listTasks({}).length]).toEqual([400, before])
    // 技能删掉：不再链到当前版。
    const { rmSync } = await import('node:fs')
    rmSync(join(brainOf(e.e), 'skills/weekly'), { recursive: true })
    await commitBrain(e.e)
    const gone = await open(e, `/ui/tasks/${id}`)
    checks({
      还列着: gone.html.includes('data-skill="skills/weekly"'),
      不链: !gone.html.includes('href="/ui/knowledge/entry/skills/weekly"'),
      写明已不在: gone.html.includes('data-pin-now="gone"'),
    })
  })
})

describe('角色页：经验与两项能力', () => {
  test('角色页的经验与它领下一张任务时任务说明里的经验相同', async () => {
    const e = await setup()
    const done = await e.create({ goal: '整理上周的反馈' })
    const c = await e.roleCall(CURATOR, 'POST', `/v1/tasks/${done.id}/claim`, {})
    expect(c.status).toBe(200)
    const s = await e.roleCall(CURATOR, 'POST', `/v1/tasks/${done.id}/report`, {
      claim_id: c.body.data.claim.claim_id,
      status: 'ready',
      summary: '整理好了，见第三节',
      fields: { output: '见共享文档第三节' },
    })
    expect(s.status).toBe(200)
    const a = await e.call('POST', `/v1/tasks/${done.id}/accept`, {
      submission_id: s.body.data.submission.submission_id,
    })
    expect(a.status).toBe(200)

    const page = await open(e, '/ui/roles/curator')
    const group = new RegExp(`data-workspace="${WS}"[\\s\\S]*?</div>`).exec(page.html)?.[0] ?? ''
    const shown = [...group.matchAll(/data-experience-task="([^"]+)"/g)].map((m) => m[1])
    checks({
      有经验一栏: page.html.includes('data-section="experience"'),
      链到任务: group.includes(`href="/ui/tasks/${done.id}"`),
      目标与结论:
        visibleText(group).includes('整理上周的反馈') &&
        visibleText(group).includes('整理好了，见第三节'),
    })
    // 用它的凭据领下一张同项目的任务：任务说明里的经验条目与角色页相同。
    const next = await e.create({ goal: '下一张' })
    const claimed = await e.roleCall(CURATOR, 'POST', `/v1/tasks/${next.id}/claim`, {})
    const brief = claimed.body.data.brief.experience.items as { task: string }[]
    expect(shown.length).toBeGreaterThan(0)
    expect(shown).toEqual(brief.map((i) => i.task))
  })

  test('能力里有"提知识修改""写外部调研"；不能读外部内容的角色"写外部调研"变灰并写明原因（新建与修改两页）', async () => {
    const e = await setup()
    const edit = await open(e, '/ui/roles/curator')
    const create = await open(e, '/ui/roles/new/start')
    const label = (html: string, cap: string) =>
      new RegExp(`<label[^>]*data-can="${cap}"[^>]*>[\\s\\S]*?</label>`).exec(html)?.[0] ?? ''
    const note = '不能读外部内容的角色不能开“写外部调研”'
    checks({
      修改页提知识修改: visibleText(label(edit.html, 'kb_propose')).includes('提知识修改'),
      修改页写外部调研变灰:
        label(edit.html, 'kb_research').includes('class="muted"') &&
        label(edit.html, 'kb_research').includes('disabled'),
      修改页写明原因: edit.text.includes(note),
      新建页写明原因: create.text.includes(note),
      新建页有写外部调研: visibleText(label(create.html, 'kb_research')).includes('写外部调研'),
    })
    // 正向对照：能读外部内容的角色（fr）修改页里"写外部调研"能选。
    const fr = await open(e, '/ui/roles/fr')
    expect(label(fr.html, 'kb_research').includes('disabled')).toBe(false)
  })
})

describe('知识页的"全局"只有一个（add-project-names）', () => {
  test('内部知识：不写项目的和写着 ws/global 的都在"全局"里；笔记表单不并列同名的两项', async () => {
    const e = await setup()
    put(e.e, 'internal/a.md', doc(internalHeaderOf('note', { title: '没写项目' }), '正文\n'))
    put(
      e.e,
      'internal/b.md',
      doc(internalHeaderOf('note', { title: '写着全局', workspace: 'ws/global' }), '正文\n'),
    )
    put(
      e.e,
      'internal/c.md',
      doc(internalHeaderOf('note', { title: '别的项目', workspace: WS }), '正文\n'),
    )
    put(
      e.e,
      'internal/d.md',
      doc(internalHeaderOf('decision', { workspace: 'ws/global', title: '全局决策' }), '正文\n'),
    )
    await commitBrain(e.e)
    expect((await open(e, '/ui/knowledge')).html).toContain('data-count="internal">4</b>')
    for (const q of ['global', 'ws%2Fglobal']) {
      const r = await open(e, `/ui/knowledge/internal?workspace=${q}`)
      expect([
        r.text.includes('没写项目'),
        r.text.includes('写着全局') && r.text.includes('全局决策'),
        r.text.includes('别的项目'),
      ]).toEqual([true, true, false])
      const nav = /<nav class="board-filter"[\s\S]*?<\/nav>/.exec(r.html)?.[0] ?? ''
      expect(nav.match(/>全局<\/a>/g)).toHaveLength(1)
      expect(nav).toMatch(/aria-current="true">全局</)
    }
    const form = await open(e, '/ui/knowledge/new?tier=internal&type=note')
    expect(form.html).not.toContain('<option value="ws/global"')
    expect(form.text).toContain('全局（不属于某个项目）')
  })
  test('项目已移除时，笔记出错回填保留标识值，只显示短标识', async () => {
    const e = await setup()
    const r = await e.post('/ui/knowledge/new', {
      tier: 'internal',
      type: 'note',
      name: 'gone',
      title: '',
      summary: '摘要',
      body: '内容',
      workspace: 'ws/gone',
    })
    expect(r.status).toBe(400)
    expect(r.html).toContain('<option value="ws/gone" selected="">gone（现在的设置）</option>')
    expect(webWordingProblems(r.html)).toEqual([])
  })

  test('笔记预选全局时不重复，技能保留两种任务适用范围', async () => {
    const e = await setup()
    const form = await open(e, '/ui/knowledge/new?tier=internal&type=note&workspace=ws%2Fglobal')
    expect(form.html).toContain('<option value="ws/global" selected')
    expect(form.html).not.toContain('全局（不属于某个项目）')
    const skillForm = await open(e, '/ui/knowledge/new?tier=skills')
    expect(skillForm.html).toContain('全局（各项目的任务都能用）')
    expect(skillForm.html).toContain('全局（仅限全局项目的任务）')
  })

  test('技能的全局筛选兼容旧链接，编辑不改任务适用范围', async () => {
    const e = await setup()
    for (const [name, workspace] of [
      ['wide', ''],
      ['limited', 'ws/global'],
      ['other', WS],
    ] as const) {
      put(
        e.e,
        `skills/${name}/SKILL.md`,
        doc(
          skillHeaderOf(name, { metadata: { version: '1', ...(workspace ? { workspace } : {}) } }),
          '正文\n',
        ),
      )
    }
    await commitBrain(e.e)
    const home = await open(e, '/ui/knowledge')
    expect(home.html).toContain('data-count="skills">3</b>')
    for (const q of ['global', 'ws%2Fglobal']) {
      const list = await open(e, `/ui/knowledge/skills?workspace=${q}`)
      expect([...list.html.matchAll(/data-entry="([^"]+)"/g)].map((m) => m[1]).sort()).toEqual([
        'skills/limited',
        'skills/wide',
      ])
    }
    for (const name of ['wide', 'limited']) {
      const path = `/ui/knowledge/entry/skills/${name}/edit`
      const edit = await open(e, path)
      const r = await e.post(path, { ...formFields(edit.html), body: '更改正文\n' })
      expect(r.status).toBe(303)
      expect(readBrain(e.e, `skills/${name}/SKILL.md`).includes('workspace: ws/global')).toBe(
        name === 'limited',
      )
      const task = await e.post('/ui/tasks', {
        _key: `skill-${name}`,
        workspace: WS,
        goal: '写周报',
        deliverable: 'general',
        skills: [name],
      })
      expect(task.status).toBe(name === 'wide' ? 303 : 400)
    }
  })
})
