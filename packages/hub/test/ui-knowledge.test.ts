import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { UNAVAILABLE_KNOWLEDGE, writeResearch } from '@raindown/core'
import { stringify } from 'yaml'
import { internalHeaderOf, skillHeaderOf } from '../../core/test/helpers.ts'
import type { EventInput } from '../src/index.ts'
import { WS } from './delivery-fixtures.ts'
import {
  BOTH,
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
import { deliveryDrafts, must } from './ledger-helpers.ts'
import { roleSecret } from './roles-fixtures.ts'
import { currentOf } from './shell-html.ts'
import {
  approveFields,
  formFields,
  ORIGIN,
  type UiEnv,
  uiEnv,
  unescapeHtml,
} from './ui-fixtures.ts'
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

/** 带着某个 `data-*` 的每一行：准确的链接和名称（没有链接时为 null）。 */
const rowsOf = (html: string, mark: string) =>
  [...html.matchAll(new RegExp(`<li[^>]* ${mark}[\\s\\S]*?</li>`, 'g'))].map(([li]) => {
    const a = /<a [^>]*?href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(li)
    const name = a?.[2] ?? /<p class="font-medium[^>]*>([\s\S]*?)<\/p>/.exec(li)?.[1] ?? ''
    return [
      a?.[1] === undefined ? null : unescapeHtml(a[1]),
      visibleText(unescapeHtml(name)).replace(/\s+/g, ' ').trim(),
    ]
  })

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
  test('看板看到"知识修改：<标题>" → 打开看差异 → 批准 → 知识页看到新内容；页面上没有能改正文的框', async () => {
    const e = await setup()
    await withNorm(e)
    const id = await proposedKb(e.e, CURATOR, NORM, norm(2, V2))

    // 导航里的"看板"。
    const board = await open(e, '/ui/board')
    const href = new RegExp(`href="(/ui/suggestions/${id}[^"]*)"`).exec(board.html)?.[1] ?? ''
    checks({
      看板写标题: board.text.includes('知识修改：报告怎么核实'),
      看板不写路径: !board.text.includes(NORM),
      看板写所有项目: board.text.includes('所有项目'),
      卡片链到建议页: href.startsWith(`/ui/suggestions/${id}`),
    })
    // 知识首页也列着这份待批的修改。
    const home = await open(e, '/ui/knowledge')
    checks({
      知识首页标题: titleOf(home.html) === '知识 · Raindown',
      不写路径: !home.text.includes(NORM),
    })
    expect(rowsOf(home.html, 'data-suggestion-id=')).toEqual([
      [`/ui/suggestions/${id}`, '报告怎么核实'],
    ])
    // 提的人写名字，不带标识；是 0 的数量不写。
    expect(home.text).toContain('整理员提的')
    expect(home.text).not.toContain('curator')
    expect(rowsOf(home.html, 'data-shelf=')).toEqual([
      ['/ui/knowledge/norms', '规范 1'],
      ['/ui/knowledge/skills#playbooks', '做法'],
      ['/ui/knowledge/internal', '内部知识'],
      ['/ui/knowledge/skills#skills', '供参考的技能'],
      ['/ui/knowledge/research', '外部调研'],
    ])

    const page = await open(e, href.replaceAll('&amp;', '&'))
    const inputs = [...page.html.matchAll(/<(?:input|textarea|select)\b[^>]*name="([^"]+)"/g)].map(
      (m) => m[1],
    )
    checks({
      打开: page.status === 200,
      // 已有的规范：标题用知识库里现在的标题，路径收在"详情"里。
      标题: titleOf(page.html) === '知识修改：报告怎么核实 · Raindown',
      写明路径: new RegExp(
        `<a [^>]*href="/ui/knowledge/entry/${NORM}"[^>]*><span[^>]*>${NORM}</span></a>`,
      ).test(page.html),
      导航标知识: currentOf(page.html).join() === '知识',
      有删掉的行: /data-op="del"[^>]*>[\s\S]*?结果单写明怎么核实。/.test(page.html),
      有加上的行: /data-op="add"[^>]*>[\s\S]*?附上截图/.test(page.html),
      行首记号不只靠颜色: /data-op="add"[^>]*><span aria-hidden="true"[^>]*>\+<\/span>/.test(
        page.html,
      ),
      一句话: page.text.includes('批准后立刻生效，之后新建的任务按这份内容做'),
      提的人只写名字: page.text.includes('整理员提的') && !page.text.includes('curator'),
      适用所有项目: page.text.includes('所有项目') && !page.text.includes('全局'),
      写明设置在哪: page.text.includes('两条横线（---）之间是标题、版本这类信息'),
      // 页面上只有指纹（隐藏）和驳回理由两项输入：没有能改正文的框。
      只有指纹与驳回理由: inputs.sort().join(',') === '_note,fingerprint',
    })
    const fingerprint = e.hidden(page.html, 'fingerprint')
    const ok = await e.post(`/ui/suggestions/${id}/approve`, { fingerprint })
    expect([ok.status, ok.location]).toEqual([303, `/ui/suggestions/${id}?done=${id}`])
    const after = await open(e, ok.location ?? '')
    checks({
      已批准: after.html.includes('data-suggestion-state="approved"'),
      写明都批完了: after.text.includes('都批完了'),
      没有批准按钮: !after.html.includes('data-form="sign-off"'),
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
      重新打开本页: new RegExp(`<a href="/ui/suggestions/${id}"[^>]*>重新打开本页</a>`).test(
        stale.html,
      ),
      不叫人刷新: !text.includes('刷新'),
      换成最新: stale.html.includes('data-review="base_changed"'),
      没有批准: !stale.html.includes(`/ui/suggestions/${id}/approve"`),
      能驳回: stale.html.includes(`action="/ui/suggestions/${id}/reject"`),
      文件没动: readBrain(e.e, NORM_FILE) === mine,
      仍待批: e.store.getSuggestion(id)?.state === 'pending',
    })
    const rej = await e.post(`/ui/suggestions/${id}/reject`, { _note: '已经改过了' })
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

  test('批准和驳回是同一张表单：没有脚本时按哪个按钮就交哪边，驳回理由记进账本', async () => {
    const e = await setup()
    await withNorm(e)
    const note = '手机上看不全，先不改。\n下周再提。'
    const send = async (id: string, button: string) => {
      const { html } = await e.get(`/ui/suggestions/${id}`)
      const form = /<form[^>]*data-form="sign-off"[\s\S]*?<\/form>/.exec(html)?.[0] ?? ''
      const press = new RegExp(`<button([^>]*)>${button}</button>`).exec(form)?.[1] ?? ''
      const to = /formaction="([^"]+)"/i.exec(press)?.[1] ?? /action="([^"]+)"/.exec(form)?.[1]
      return e.post(to ?? '', { fingerprint: e.hidden(form, 'fingerprint'), _note: note })
    }
    const a = await proposedKb(e.e, CURATOR, NORM, norm(2, V2))
    expect([(await send(a, '驳回')).status, e.store.getSuggestion(a)?.state]).toEqual([
      303,
      'rejected',
    ])
    const rejected = e.store
      .eventsAfter(0, {}, 100_000)
      .filter((v) => v.type === 'suggestion.rejected')
      .map((v) => v.payload as { id: string; reason?: string })
    expect(rejected).toEqual([{ id: a, reason: note }])
    const b = await proposedKb(e.e, CURATOR, NORM, norm(2, V2))
    expect([(await send(b, '批准')).status, readBrain(e.e, NORM_FILE)]).toEqual([303, norm(2, V2)])
  })

  test('驳回理由太长：没有驳回，写过的字一个不少还在框里；改短后能驳回', async () => {
    const e = await setup()
    await withNorm(e)
    const id = await proposedKb(e.e, CURATOR, NORM, norm(2, V2))
    const { html } = await e.get(`/ui/suggestions/${id}`)
    // 中文按网址编码会变成九倍长，带多行输入框的表单都不用缺省的编码。
    const form = /<form[^>]*data-form="sign-off"[^>]*>/.exec(html)?.[0] ?? ''
    expect(form).toMatch(/enctype="multipart\/form-data"/i)
    const fingerprint = e.hidden(html, 'fingerprint')
    const long = '先不改。'.repeat(501)
    const r = await e.post(`/ui/suggestions/${id}/reject`, { fingerprint, _note: long })
    const kept = /<textarea[^>]*name="_note"[^>]*>([\s\S]*?)<\/textarea>/.exec(r.html)?.[1]
    expect([r.status, kept, e.store.getSuggestion(id)?.state]).toEqual([400, long, 'pending'])
    expect(visibleText(unescapeHtml(r.html))).toContain('理由最多 2000 个字，请改短后再点驳回')
    const ok = await e.post(`/ui/suggestions/${id}/reject`, { fingerprint, _note: '先不改。' })
    expect([ok.status, e.store.getSuggestion(id)?.state]).toEqual([303, 'rejected'])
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
        没有批准: !page.html.includes('data-form="sign-off"'),
        // 读不到就不知道原来有没有，不能写成新建。
        不说新建: !page.text.includes('新建“') && !page.text.includes('新知识'),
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
    const r = await e.post(
      `/ui/suggestions/${id}/approve`,
      { fingerprint, after: norm(3) },
      { handmade: true },
    )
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

  test('能读外部内容的角色提的修改：写明混有外部内容、没有核实', async () => {
    const e = await setup()
    await withNorm(e)
    const id = await proposedKb(e.e, FR, NORM, norm(2, V2))
    const page = await open(e, `/ui/suggestions/${id}`)
    checks({
      标明: page.text.includes('含外部内容'),
      提醒在改动上方:
        page.html.includes('data-section="external"') &&
        page.html.indexOf('data-section="external"') < page.html.indexOf('data-op='),
      批准前提醒: page.text.includes('没有人核实过') && page.text.includes('批准就等于你确认过'),
    })
  })
})

describe('驳回可以自动生效的修改', () => {
  test('页面上选原因才能驳回；没选留在原页、写过的话还在；要你批的没有这一项', async () => {
    const e = await setup()
    const v = await e.e.verifying()
    await e.e.post(`/v1/tasks/${v.task.id}/accept`, { submission_id: v.submissionId })
    const note = (title: string, sources: string[]) =>
      doc(
        internalHeaderOf('note', { workspace: WS, title, summary: '多取一条', sources }),
        '正文\n',
      )
    const auto = await proposedKb(
      e.e,
      CURATOR,
      'internal/paging',
      note('翻页会漏一条', [`task:${v.task.id}`]),
    )
    expect(e.store.getSuggestion(auto)?.lane).toBe('auto')
    const page = await open(e, `/ui/suggestions/${auto}`)
    expect([...page.html.matchAll(/name="verdict" value="([^"]+)"/g)].map((m) => m[1])).toEqual([
      'wrong',
      'not_needed',
    ])
    expect(page.text).toContain('内容有误')
    const none = await e.post(`/ui/suggestions/${auto}/reject`, { _note: '数字写错了' })
    const said = visibleText(unescapeHtml(none.html))
    expect([
      none.status,
      said.includes('请先在下面选一个原因'),
      none.html.includes('数字写错了'),
    ]).toEqual([400, true, true])
    expect(webWordingProblems(none.html)).toEqual([])
    expect(e.store.getSuggestion(auto)?.state).toBe('pending')
    const done = await e.post(`/ui/suggestions/${auto}/reject`, {
      verdict: 'wrong',
      _note: '数字写错了',
    })
    expect([done.status, e.store.getSuggestion(auto)?.verdict]).toEqual([303, 'wrong'])

    const owner = await proposedKb(e.e, CURATOR, 'internal/other', note('没有出处', []))
    expect((await open(e, `/ui/suggestions/${owner}`)).html).not.toContain('name="verdict"')
  })
})

describe('批完一条直接到下一条', () => {
  const page = (id: string, done?: string) =>
    `/ui/suggestions/${id}${done === undefined ? '' : `?done=${done}`}`
  const local = (title: string) =>
    normDoc(1, `${title}。\n`, { title, workspace: WS, effective_on: '2026-10-01' })
  const approve = async (e: UiEnv, id: string) => {
    const { html } = await e.get(page(id))
    return e.post(`${page(id)}/approve`, { fingerprint: e.hidden(html, 'fingerprint') })
  }
  /** 最上面那条"刚处理完"的提示：是哪一条、写着什么。 */
  const banner = (html: string) => {
    const m = /<div role="status" data-done="([^"]+)">([\s\S]*?)<h1/.exec(html)
    return m
      ? {
          id: m[1],
          text: visibleText(unescapeHtml(m[2] ?? ''))
            .replace(/\s+/g, ' ')
            .trim(),
        }
      : null
  }

  test('批准、驳回后按提交时间到同项目的下一条，写明刚才的结果和还有几条；最后一条留在原页；别的项目的不跳', async () => {
    const e = await setup()
    await withNorm(e)
    const a = await proposedKb(e.e, CURATOR, 'norms/aa', local('甲规范'))
    const other = await proposedKb(e.e, CURATOR, NORM, norm(2, V2))
    const b = await proposedKb(e.e, CURATOR, 'norms/bb', local('乙规范'))
    const c = await proposedKb(e.e, CURATOR, 'norms/cc', local('丙规范'))

    // 从中间一条批起：先到后面的，后面没有了再回到最早的。
    const first = await approve(e, b)
    expect([first.status, first.location]).toEqual([303, page(c, b)])
    const atC = await open(e, first.location ?? '')
    const said = banner(atC.html)
    checks({
      写明刚才那条: said?.id === b && said.text.includes('已批准： 乙规范'),
      能点回去: atC.html.includes(`href="${page(b)}"`),
      还有几条: said?.text.includes('还有 2 条待批') === true,
      打开的是下一条: titleOf(atC.html).includes('丙规范'),
      下一条照常单独批: atC.html.includes(`action="${page(c)}/approve"`),
    })
    // 刷新只是再看一遍：下一条仍待批。
    await open(e, first.location ?? '')
    expect(e.store.getSuggestion(c)?.state).toBe('pending')

    const second = await e.post(`${page(c)}/reject`, { _note: '' })
    expect([second.status, second.location]).toEqual([303, page(a, c)])
    const atA = await open(e, second.location ?? '')
    // 驳回的新条目不在知识库里，仍写提议里的标题。
    expect(banner(atA.html)?.text).toContain('已驳回： 丙规范')
    expect(banner(atA.html)?.text).toContain('还有 1 条待批')

    // 这个项目没有了：别的项目还有一条也不跳。
    const last = await approve(e, a)
    expect([last.status, last.location]).toEqual([303, page(a, a)])
    const end = await open(e, last.location ?? '')
    checks({
      留在原页: end.html.includes('data-suggestion-state="approved"'),
      都批完了: end.text.includes('这个项目的知识修改都批完了'),
      不重复写结果: banner(end.html) === null,
      别的项目的仍待批: e.store.getSuggestion(other)?.state === 'pending',
    })
  })

  test('任务建议不变：同项目还有别的待批，驳回后仍留在它自己，批准后仍到新任务', async () => {
    const e = await setup()
    await proposedKb(e.e, CURATOR, 'norms/aa', local('甲规范'))
    const propose = async (goal: string) => {
      const r = await e.roleCall(BOTH, 'POST', '/v1/suggestions', {
        workspace: WS,
        kind: 'task',
        task: { goal },
        why: '想做这件事',
        touches: ['config'],
      })
      expect(r.status).toBe(201)
      return r.body.data.suggestion.id as string
    }
    const one = await propose('第一件事')
    const two = await propose('第二件事')
    const rejected = await e.post(`${page(one)}/reject`, { _note: '' })
    expect([rejected.status, rejected.location]).toEqual([303, page(one)])
    const fields = approveFields((await e.get(page(two))).html, two) ?? {}
    const approved = await e.post(`${page(two)}/approve`, fields)
    expect(approved.status).toBe(303)
    expect(approved.location).toStartWith('/ui/tasks/')
  })

  test('没批成留在原页，不跳也不写刚才的结果', async () => {
    const e = await setup()
    await withNorm(e)
    const a = await proposedKb(e.e, CURATOR, 'norms/aa', local('甲规范'))
    await proposedKb(e.e, CURATOR, 'norms/bb', local('乙规范'))
    const r = await e.post(`${page(a)}/approve`, { fingerprint: 'f'.repeat(64) })
    expect([r.status, r.location, banner(r.html)]).toEqual([409, null, null])
    expect(r.html).toContain('data-notice')
    expect(e.store.getSuggestion(a)?.state).toBe('pending')
  })

  test('地址里写的不是刚处理的同项目那条时，什么都不写', async () => {
    const e = await setup()
    await withNorm(e)
    const a = await proposedKb(e.e, CURATOR, 'norms/aa', local('甲规范'))
    const b = await proposedKb(e.e, CURATOR, 'norms/bb', local('乙规范'))
    const other = await proposedKb(e.e, CURATOR, NORM, norm(2, V2))
    await approve(e, other)
    for (const done of [b, other, 'sg-000000000000', '<b>'])
      expect(banner((await open(e, page(a, encodeURIComponent(done)))).html)).toBeNull()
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
      check: 'remind',
    }
    const denied = await e.post('/ui/knowledge/new', fields, cross)
    expect([denied.status, existsSync(join(brainOf(e.e), 'norms/cite-sources.md'))]).toEqual([
      403,
      false,
    ])
    await e.get('/ui/knowledge/new?tier=norm')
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
    const { tier: _t, name: _n, workspace: _w, ...editFields } = change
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
    await e.get('/ui/knowledge/new?tier=internal&type=note')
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
    expect([r.status, html.includes(NORM), html.includes('需要登录')]).toEqual([401, false, true])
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
      外框:
        /<section[^>]*data-section="external"[\s\S]*?<\/section>/
          .exec(page.html)?.[0]
          .match(/没有核实过，不能直接当真[\s\S]*价格见附表/) != null,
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

describe('任务页按哪几页做、新建任务选技能', () => {
  test('旧任务看到旧版本：规范升到 v2 后，任务页仍是 v1 并标"已有新版"', async () => {
    const e = await setup()
    await withNorm(e)
    const task = await e.create()
    const before = await open(e, `/ui/tasks/${task.id}`)
    checks({
      有一节: before.html.includes('data-section="knowledge"'),
      v1: before.text.includes('第 1 版') && before.text.includes('结果单写明怎么核实。'),
      照当时的标注: before.text.includes('只提醒，不核对'),
      没有新版标记: !before.html.includes('data-pin-now'),
    })
    put(e.e, NORM_FILE, norm(2, V2))
    await commitBrain(e.e)
    const after = await open(e, `/ui/tasks/${task.id}`)
    checks({
      仍是v1: after.text.includes('第 1 版') && !after.text.includes('附上截图'),
      已有新版: after.text.includes('已有新版，这张任务仍按建任务时的版本'),
    })
  })

  test('建任务时读不到知识库：写"建任务时读不到知识库，这张任务没带规范"', async () => {
    const e = await setup()
    await withNorm(e)
    const git = join(brainOf(e.e), '.git')
    renameSync(git, `${git}-away`)
    try {
      await expect(e.create()).rejects.toThrow('读不到知识库')
    } finally {
      renameSync(`${git}-away`, git)
    }
    // 中枢自动开的那种，照这一状态建成。
    const id = 't-20261201-abcd'
    const created = deliveryDrafts(id)['task.created']
    must(
      e.store.append(
        {
          ...created,
          payload: { ...created.payload, knowledge: UNAVAILABLE_KNOWLEDGE },
        } as EventInput,
        { actor: 'user' },
      ),
    )
    const page = await open(e, `/ui/tasks/${id}`)
    checks({
      说法: page.text.includes('建任务时读不到知识库，这张任务没带规范'),
    })
  })

  test('签收区再列一次没核过的规范', async () => {
    const e = await setup()
    await withNorm(e)
    const { task } = await e.verifying()
    const page = await open(e, `/ui/tasks/${task.id}`)
    const shown = /data-section="checks"[\s\S]*?<\/section>/.exec(page.html)?.[0] ?? ''
    checks({
      检查里有:
        shown.includes('data-norm=') &&
        shown.includes('结果单写明怎么核实。') &&
        shown.includes('只提醒，不核对'),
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
      有技能: form.html.includes('name="skills" value="weekly"') && form.text.includes('第 1 版'),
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
      new RegExp(`<label[^>]*><input[^>]*data-can="${cap}"[^>]*>[\\s\\S]*?</label>`).exec(
        html,
      )?.[0] ?? ''
    const note = '不能读外部内容的角色不能开“写外部调研”'
    checks({
      修改页提知识修改: visibleText(label(edit.html, 'kb_propose')).includes('提知识修改'),
      修改页写外部调研变灰: label(edit.html, 'kb_research').includes('disabled=""'),
      修改页写明原因: edit.text.includes(note),
      新建页写明原因: create.text.includes(note),
      新建页有写外部调研: visibleText(label(create.html, 'kb_research')).includes('写外部调研'),
    })
    // 正向对照：能读外部内容的角色（fr）修改页里"写外部调研"能选。
    const fr = await open(e, '/ui/roles/fr')
    expect(label(fr.html, 'kb_research').includes('disabled=""')).toBe(false)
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
    expect((await open(e, '/ui/knowledge')).html).toContain(
      'data-count="internal" class="text-note font-normal text-muted-foreground tabular-nums">4</span>',
    )
    for (const q of ['global', 'ws%2Fglobal']) {
      const r = await open(e, `/ui/knowledge/internal?workspace=${q}`)
      expect([
        r.text.includes('没写项目'),
        r.text.includes('写着全局') && r.text.includes('全局决策'),
        r.text.includes('别的项目'),
      ]).toEqual([true, true, false])
      const pick = /<select[^>]*name="workspace"[\s\S]*?<\/select>/.exec(r.html)?.[0] ?? ''
      expect(pick.match(/>适用所有项目的<\/option>/g)).toHaveLength(1)
      expect(pick).not.toContain('>全局<')
      expect(pick).toMatch(/<option value="global" selected="">适用所有项目的</)
    }
    const form = await open(e, '/ui/knowledge/new?tier=internal&type=note')
    expect(form.html).not.toContain('<option value="ws/global"')
    expect(form.text).toContain('所有项目')
  })
  test('项目已移除时，笔记出错回填保留标识值，只显示短标识', async () => {
    const e = await setup()
    await e.get('/ui/knowledge/new?tier=internal&type=note')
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
    expect(form.html.match(/>所有项目<\/option>/g)).toHaveLength(1)
    const skillForm = await open(e, '/ui/knowledge/new?tier=skills&kind=plain')
    expect(skillForm.html).toContain('>所有项目</option>')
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
    expect(home.html).toContain(
      'data-count="skills" class="text-note font-normal text-muted-foreground tabular-nums">3</span>',
    )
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

describe('搜索和筛选', () => {
  async function world() {
    const e = await setup()
    await withNorm(e)
    put(
      e.e,
      'internal/plan.md',
      doc(
        internalHeaderOf('note', { title: '上线安排', workspace: WS }),
        '周五 Deploy 到正式环境。\n',
      ),
    )
    put(e.e, 'internal/other.md', doc(internalHeaderOf('note', { title: '没写项目' }), '正文\n'))
    await commitBrain(e.e)
    return e
  }
  const PLAN = ['/ui/knowledge/entry/internal/plan', '上线安排']
  const OTHER = ['/ui/knowledge/entry/internal/other', '没写项目']
  const entries = (html: string) => rowsOf(html, 'data-entry=')
  const SIMILAR = '没有哪条写着你搜的词。下面这些只是意思相近'

  test('首页搜全部知识：标题和正文都找，不分大小写；对上的词多的在前；没有对上的写明只是意思相近', async () => {
    const e = await world()
    const find = async (q: string) => open(e, `/ui/knowledge?q=${encodeURIComponent(q)}`)
    const hit = await find('deploy')
    expect(entries(hit.html)[0]).toEqual(PLAN)
    expect(entries((await find('安排 周五')).html)[0]).toEqual(PLAN)
    expect(entries((await find('没写 周五')).html).slice(0, 2)).toEqual([OTHER, PLAN])
    const none = await find('会员 退款')
    checks({
      写明只是意思相近:
        none.text.includes(SIMILAR) && entries(none.html).length > 0 && !hit.text.includes(SIMILAR),
      搜的字还在框里: none.html.includes('value="会员 退款"'),
    })
  })

  test('一级的列表：搜索和按项目筛选一起用；没有符合的给"清除筛选"，不写成"还没有"', async () => {
    const e = await world()
    const list = (q: string) => open(e, `/ui/knowledge/internal?${q}`)
    const ws = encodeURIComponent(WS)
    expect(entries((await list('')).html)).toEqual([OTHER, PLAN])
    expect(entries((await list(`workspace=${ws}&q=`)).html)).toEqual([PLAN])
    const near = await list(`workspace=global&q=${encodeURIComponent('安排')}`)
    expect([entries(near.html), near.text.includes(SIMILAR)]).toEqual([[OTHER], true])
    // 这个项目里一条都没有时，才是没有符合的。
    rmSync(join(brainOf(e.e), 'internal/other.md'))
    await commitBrain(e.e)
    const none = await list(`workspace=global&q=${encodeURIComponent('安排')}`)
    checks({
      没有符合的: none.html.includes('data-empty="no-results"') && !none.text.includes('还没有'),
      清除: /<a href="\/ui\/knowledge\/internal"[^>]*>清除筛选<\/a>/.test(none.html),
    })
    const empty = await open(e, '/ui/knowledge/skills')
    checks({
      两组都写还没有:
        empty.html.includes('data-empty-shelf') &&
        empty.text.includes('还没有做法') &&
        empty.text.includes('还没有供参考的技能'),
      没有筛选: !empty.html.includes('data-form="find"'),
    })
  })
})

describe('正文套得很深、标题写在引用和列表里：保存以后条目页照样打得开', () => {
  const save = async (e: UiEnv, name: string, body: string) => {
    await e.get('/ui/knowledge/new?tier=internal&type=note')
    const r = await e.post('/ui/knowledge/new', {
      tier: 'internal',
      type: 'note',
      name,
      title: '套得很深',
      summary: '一句话',
      body,
    })
    expect([name, r.status]).toEqual([name, 303])
    return open(e, r.location ?? '')
  }

  test('列表、引用、两种混着、强调、链接：最里面的字还在，层数有上限', async () => {
    const e = await setup()
    const cases: Record<string, string> = {
      list: `${'- '.repeat(1000)}最里面`,
      ordered: `${'1. '.repeat(1000)}最里面`,
      quote: `${'> '.repeat(2000)}最里面`,
      mixed: `${'> - '.repeat(1000)}最里面`,
      steps: Array.from({ length: 24 }, (_, i) => `${'  '.repeat(i)}- 第 ${i} 层`).join('\n'),
      strong: `${'**a '.repeat(500)}最里面${' b**'.repeat(500)}`,
      emphasis: `${'*a _b '.repeat(500)}最里面${' b_ a*'.repeat(500)}`,
      link: `${'['.repeat(500)}最里面${'](https://example.test)'.repeat(500)}`,
      strike: `${'~~a '.repeat(500)}最里面${' b~~'.repeat(500)}`,
    }
    for (const [name, body] of Object.entries(cases)) {
      const page = await save(e, name, `${body}\n`)
      const shown = /data-section="body"[\s\S]*?(?=<section|<\/main>)/.exec(page.html)?.[0] ?? ''
      let depth = 0
      let deepest = 0
      for (const [, close] of shown.matchAll(/<(\/?)(?:ul|ol|blockquote)\b/g)) {
        depth += close ? -1 : 1
        deepest = Math.max(deepest, depth)
      }
      expect([
        name,
        page.status,
        page.text.includes(name === 'steps' ? '第 23 层' : '最里面'),
        deepest <= 6,
      ]).toEqual([name, 200, true, true])
    }
  }, 120_000)

  test('整页只有一个 h1，正文标题只在 h2 到 h6', async () => {
    const e = await setup()
    const cases: Record<string, [string, string[]]> = {
      'quote-low': ['> ##### 引用标题', ['h2']],
      'quote-top': ['> # 一级', ['h2']],
      'list-head': ['- ## 标题', ['h2']],
      both: ['### 外面\n\n> # 引用里\n\n- ###### 列表里', ['h4', 'h2', 'h6']],
      deep: ['> - > ## 很里面\n\n# 外面', ['h3', 'h2']],
    }
    for (const [name, [body, want]] of Object.entries(cases)) {
      const page = await save(e, `head-${name}`, `${body}\n`)
      const shown = /data-section="body"[\s\S]*?(?=<section|<\/main>)/.exec(page.html)?.[0] ?? ''
      expect([
        name,
        [...shown.matchAll(/<(h[^\s>]*)/g)].map((m) => m[1]).filter((t) => t !== 'hr'),
      ]).toEqual([name, want])
      expect(page.html.match(/<h1[\s>]/g)).toHaveLength(1)
      expect(page.html).not.toMatch(/<h(?:-|0|[7-9]|\d\d)/)
    }
  }, 60_000)
})

describe('读不到、读不出时不写成"还没有"', () => {
  test('一级里只有格式不对的：写明有几条列不出来，去"需要整理"看；修好后照常列出', async () => {
    const e = await setup()
    put(e.e, 'internal/bad.md', '没有头部\n')
    await commitBrain(e.e)
    const bad = await open(e, '/ui/knowledge/internal')
    checks({
      写明: bad.text.includes('1 条内部知识格式不对，没有算进来'),
      去处: /<a href="\/ui\/knowledge\/patrol"[^>]*>去看哪些要改<\/a>/.test(bad.html),
      不说还没有: !bad.text.includes('还没有'),
    })
    put(e.e, 'internal/bad.md', doc(internalHeaderOf('note', { title: '修好了' }), '正文\n'))
    await commitBrain(e.e)
    expect(rowsOf((await open(e, '/ui/knowledge/internal')).html, 'data-entry=')).toEqual([
      ['/ui/knowledge/entry/internal/bad', '修好了'],
    ])
  })

  test('条目页读不到知识库、技能里的文件不是文字：各写各的，都不说找不到', async () => {
    const e = await setup()
    put(e.e, 'skills/weekly/SKILL.md', doc(skillHeaderOf('weekly'), '正文\n'))
    mkdirSync(join(brainOf(e.e), 'skills/weekly/assets'), { recursive: true })
    writeFileSync(join(brainOf(e.e), 'skills/weekly/assets/logo.png'), Buffer.from([0x89, 0xff, 0]))
    await commitBrain(e.e)
    const image = await open(e, '/ui/knowledge/entry/skills/weekly/assets/logo.png')
    expect(image.status).toBe(415)
    expect(image.text).toContain('它不是文字文件')
    const git = join(brainOf(e.e), '.git')
    renameSync(git, `${git}-away`)
    try {
      for (const id of ['skills/weekly', 'skills/weekly/assets/logo.png']) {
        const r = await open(e, `/ui/knowledge/entry/${id}`)
        expect([r.status, r.text.includes('现在读不到知识库')]).toEqual([503, true])
        expect(r.text).not.toContain('找不到这条知识')
      }
    } finally {
      renameSync(`${git}-away`, git)
    }
  })

  test('一部分读不出：列表、筛选、搜索上面都写明几条没算进来，正常的照列；首页也写', async () => {
    const e = await setup()
    await withNorm(e)
    put(
      e.e,
      'internal/plan.md',
      doc(internalHeaderOf('note', { title: '上线安排', workspace: WS }), '正文\n'),
    )
    put(e.e, 'internal/bad.md', '没有头部\n')
    put(e.e, 'research/product-app/r-a1b2c3d4e5f6.md', '没有头部\n')
    await commitBrain(e.e)
    const PLAN = ['/ui/knowledge/entry/internal/plan', '上线安排']
    const NORM = ['/ui/knowledge/entry/norms/report-how-verified', '报告怎么核实']
    const go = /<a href="\/ui\/knowledge\/patrol"[^>]*>去看哪些要改<\/a>/
    for (const [path, said, rows] of [
      ['/ui/knowledge/internal', '1 条内部知识格式不对，没有算进来', [PLAN]],
      ['/ui/knowledge/internal?workspace=global&q=', '1 条内部知识格式不对，没有算进来', []],
      ['/ui/knowledge/internal?q=没有这样的', '1 条内部知识格式不对，没有算进来', [PLAN]],
      ['/ui/knowledge?q=上线', '2 条知识格式不对，没有算进来', [PLAN, NORM]],
      ['/ui/knowledge?q=没有这样的', '2 条知识格式不对，没有算进来', [NORM, PLAN]],
    ] as const) {
      const page = await open(e, encodeURI(path))
      expect([path, page.text.includes(said), go.test(page.html)]).toEqual([path, true, true])
      // 只是意思相近的谁先谁后不作数。
      expect(rowsOf(page.html, 'data-entry=').sort()).toEqual(rows.map((r) => [...r]).sort())
    }
    const home = await open(e, '/ui/knowledge')
    expect(home.text.match(/另有 1 条格式不对，没有算进来/g)).toHaveLength(2)
    // 点过去能看到是哪几条。
    const patrol = await open(e, '/ui/knowledge/patrol')
    expect(patrol.text).toContain('internal/bad')
    expect(patrol.text).toContain('research/product-app/r-a1b2c3d4e5f6')
    // 没有坏的那一级不写。
    expect((await open(e, '/ui/knowledge/norms')).html).not.toContain('data-left-out')
  })

  test('选项目时读不到项目、写成效目标时读不到数据源：写明读不到', async () => {
    const e = await setup()
    const blocked = async (name: string, path: string) => {
      const dir = join(e.e.home, 'config', name)
      const had = existsSync(dir)
      if (had) renameSync(dir, `${dir}-away`)
      writeFileSync(dir, '')
      try {
        return (await open(e, path)).text
      } finally {
        rmSync(dir)
        if (had) renameSync(`${dir}-away`, dir)
      }
    }
    const NEW = '/ui/knowledge/new?tier=internal&type=decision'
    const projects = await blocked('workspaces', NEW)
    expect(projects).toContain('现在读不到项目')
    expect(projects).not.toContain('还没有建过项目')
    const sources = await blocked('sources', `${NEW}&workspace=${encodeURIComponent(WS)}`)
    expect(sources).toContain('现在读不到数据源')
    expect(sources).not.toContain('还没有内部数据源')
  })
})
