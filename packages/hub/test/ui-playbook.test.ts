import { afterEach, describe, expect, test } from 'bun:test'
import { NO_REGISTERED_SECRETS, writeKnowledge } from '@raindown/core'
import { getEntry } from '../../core/src/search/index-db.ts'
import { internalHeaderOf, skillHeaderOf } from '../../core/test/helpers.ts'
import { DATASET_BODY } from '../src/ui/knowledge-form.ts'
import { normLinks } from '../src/ui/norm-links.ts'
import { PLAYBOOK_SAMPLES } from '../src/ui/playbook-samples.ts'
import { OTHER_WS, WS } from './delivery-fixtures.ts'
import {
  commitBrain,
  doc,
  KB_ROLES,
  normDoc,
  put,
  readBrain,
  research,
} from './kb-diff-fixtures.ts'
import { formFields, type UiEnv, uiEnv, unescapeHtml } from './ui-fixtures.ts'
import { visibleText as visible, webWordingProblems } from './web-wording.ts'

/** 做法页在网页上走一遍（add-playbook-pages 第 4 组）：分三组、做法页、新建任务、任务页按哪几页做。 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
async function setup() {
  const e = await uiEnv({ roles: true, extraRoles: KB_ROLES })
  envs.push(e)
  return e
}
async function open(e: UiEnv, path: string) {
  const r = await e.get(path)
  expect([path, r.status]).toEqual([path, 200])
  expect(webWordingProblems(r.html).map((p) => p.word)).toEqual([])
  const text = visible(unescapeHtml(r.html))
  // 给写程序的人看的词不上页面。
  for (const word of ['YAML', '快照', '合同', '内容编号', '校验', '照做了'])
    expect([path, word, text.includes(word)]).toEqual([path, word, false])
  return { ...r, text }
}
/** 带着某个标记的那一块。 */
const block = (html: string, mark: string, end = '</section>') => {
  const at = html.indexOf(mark)
  return at < 0
    ? ''
    : visible(unescapeHtml(html.slice(html.lastIndexOf('<', at), html.indexOf(end, at))))
}
const li = (html: string, mark: string) => block(html, mark, '</li>')
/** 表单里的一项，到下一项为止。 */
const field = (html: string, name: string) => {
  const at = html.indexOf(`data-field="${name}"`)
  const next = html.indexOf('data-field="', at + 1)
  return at < 0 ? '' : visible(unescapeHtml(html.slice(at, next < 0 ? undefined : next)))
}

const BOOK = 'skills/weekly-report'
const TERMS = 'internal/report-terms'
const book = (
  o: { type?: string; extra?: string; description?: string; workspace?: string } = {},
) =>
  doc(
    skillHeaderOf('weekly-report', {
      description: o.description ?? '每周周报',
      ...(o.workspace ? { metadata: { workspace: o.workspace } } : {}),
    }),
    `先看上周的。

\`\`\`yaml raindown-run
kind: weekly-report
gives:
  - { name: report, label: 周报正文, type: ${o.type ?? 'text'}, required: true }
  - { name: links, label: 相关链接, type: evidence }
reads: [${TERMS}]
${o.extra ?? ''}\`\`\`
`,
  )
const terms = (body = '活跃：七天内登录过\n') =>
  doc(internalHeaderOf('note', { title: '周报用词', summary: '几个词怎么算' }), body)

async function withBook(e: UiEnv, o: Parameters<typeof book>[0] = {}) {
  put(e.e, `${BOOK}/SKILL.md`, book(o))
  put(e.e, `${TERMS}.md`, terms())
  await commitBrain(e.e)
}
const taskId = (location: string | null) => /\/ui\/tasks\/([^/?#]+)/.exec(location ?? '')?.[1] ?? ''

describe('知识页按怎么用分三组', () => {
  test('2 条规范、1 页做法、1 个技能、3 条笔记、1 页资料库、2 条外部调研：3、5、2，搜索结果也写组名', async () => {
    const e = await setup()
    await withBook(e)
    put(
      e.e,
      'norms/one.md',
      normDoc(1, '共同甲\n', { title: '共同规范甲', effective_on: '2026-10-01' }),
    )
    put(
      e.e,
      'norms/two.md',
      normDoc(1, '共同乙\n', { title: '共同规范乙', effective_on: '2026-10-01' }),
    )
    put(
      e.e,
      'skills/hello/SKILL.md',
      doc(skillHeaderOf('hello', { description: '共同技能' }), '打招呼\n'),
    )
    for (const n of ['a', 'b'])
      put(
        e.e,
        `internal/${n}.md`,
        doc(internalHeaderOf('note', { title: `共同笔记${n}` }), '正文\n'),
      )
    put(
      e.e,
      'internal/orders-db.md',
      doc(
        internalHeaderOf('resource', {
          title: '共同订单库',
          resource_kind: 'dataset',
          updates: '每天',
          read_with: '只读账号',
        }),
        DATASET_BODY,
      ),
    )
    await commitBrain(e.e)
    await research(e.e, 'a1b2c3d4e5f6')
    await research(e.e, 'a1b2c3d4e5f7')

    const home = await open(e, '/ui/knowledge')
    const groups = [...home.html.matchAll(/data-group="(\w+)" data-count="(\d+)"/g)]
    expect(groups.map((m) => [m[1], m[2]])).toEqual([
      ['must', '3'],
      ['reference', '5'],
      ['unverified', '2'],
    ])
    for (const name of ['必须照做', '供参考', '未核实']) expect(home.text).toContain(name)

    const found = await open(e, `/ui/knowledge?q=${encodeURIComponent('共同')}`)
    const row = (id: string) => li(found.html, `data-entry="${id}"`)
    expect(row('norms/one')).toContain('必须照做')
    expect(row('internal/a')).toContain('供参考')
    expect(row('skills/hello')).toContain('供参考')
    // 做法和供参考的技能分开列；做法用描述当名字，英文名只在详情里。
    const skills = await open(e, '/ui/knowledge/skills')
    expect(skills.html.indexOf('id="playbooks"')).toBeLessThan(skills.html.indexOf(BOOK.slice(7)))
    expect(skills.html.indexOf('id="skills"')).toBeGreaterThan(skills.html.indexOf('weekly-report'))
    expect(skills.html.slice(skills.html.indexOf('id="skills"'))).toContain('skills/hello')
    expect(li(skills.html, `data-entry="${BOOK}"`)).toContain('每周周报')
    expect(skills.text).not.toContain('weekly-report')

    expect(row('internal/orders-db')).toContain('资料库')
    const db = await open(e, '/ui/knowledge/entry/internal/orders-db')
    for (const said of ['每天', '只读账号', '查询由你自己的工具执行，Raindown 没有验证过'])
      expect(db.text).toContain(said)
  })
})

test('技能页两组总是都在：没有内容的写明还没有，新建直接进那一种的表单', async () => {
  const e = await setup()
  const page = await open(e, '/ui/knowledge/skills')
  expect(page.text).toContain('还没有做法')
  expect(page.text).toContain('还没有供参考的技能')
  for (const [mark, heading] of [
    ['new-playbooks', '新建做法'],
    ['new-skills', '新建供参考的技能'],
  ]) {
    const link = new RegExp(`<a[^>]*data-action="${mark}"[^>]*>`).exec(page.html)?.[0] ?? ''
    const form = await open(e, unescapeHtml(/href="([^"]+)"/.exec(link)?.[1] ?? ''))
    expect(form.text).toContain(heading as string)
    expect(form.html).toContain('data-form="kb-new"')
  }
})

test('从资料库新建：种类不再选一次，多久更新和怎么读是必填', async () => {
  const e = await setup()
  const { html } = await open(e, '/ui/knowledge/new?tier=internal&type=resource&kind=dataset')
  expect(html).toMatch(/<input type="hidden" name="resource_kind" value="dataset"/)
  expect(html).not.toMatch(/<select[^>]*name="resource_kind"/)
  for (const name of ['updates', 'read_with'])
    expect(html).toMatch(new RegExp(`<(?:input|textarea)(?=[^>]*name="${name}")[^>]*required`))
})

test('新建资源时改选资料库：带着五个小标题回来填；改回别的，没动过的小标题去掉，写过的留着', async () => {
  const e = await setup()
  const at = '/ui/knowledge/new'
  const first = await open(e, `${at}?tier=internal&type=resource`)
  expect(first.html).toMatch(/<select[^>]*name="resource_kind"/)
  const values = {
    ...formFields(first.html),
    name: 'orders',
    title: '订单库',
    summary: '每一笔订单',
    workspace: WS,
    sources: '用户确认（2026-12-01）',
    resource_kind: 'dataset',
  }
  const back = await e.post(at, values)
  expect(back.status).toBe(400)
  // 种类还是能改的下拉框，不是写死的资料库。
  expect(back.html).toMatch(/<select[^>]*name="resource_kind"/)
  const again = formFields(back.html)
  expect(again.body).toBe(DATASET_BODY)
  const other = await e.post(at, { ...again, resource_kind: 'other' })
  expect(other.status).toBe(303)
  const saved = readBrain(e.e, 'internal/orders.md')
  expect(saved).toContain('resource_kind: other')
  expect(saved).not.toContain('## 口径')

  const wrote = await e.post(at, {
    ...again,
    name: 'other',
    body: `${again.body}写过的\n`,
    resource_kind: 'other',
  })
  expect(wrote.status).toBe(303)
  expect(readBrain(e.e, 'internal/other.md')).toContain('写过的')
})

test('用过这一页的任务：规范、做法、必读页、技能都算，没结束的在前，各自新的在前，名字相近的不算', async () => {
  const e = await setup()
  await withBook(e)
  put(e.e, 'norms/say-source.md', normDoc(1, '写出处\n', { effective_on: '2026-10-01' }))
  put(e.e, 'skills/hello/SKILL.md', doc(skillHeaderOf('hello'), '打招呼\n'))
  put(e.e, 'skills/hello-2/SKILL.md', doc(skillHeaderOf('hello-2'), '打招呼\n'))
  await commitBrain(e.e)
  const plain = await e.create()
  const done = await e.create({ skills: ['hello'] })
  const near = await e.create({ skills: ['hello-2'] })
  const cancelled = await e.post(`/ui/tasks/${done.id}/cancel`, {})
  expect(cancelled.status).toBe(303)
  const both = await e.create({ skills: ['hello'] })
  expect(e.store.tasksPinning('norms/say-source', 9)).toEqual([both.id, near.id, plain.id, done.id])
  expect(e.store.tasksPinning('norms/say-source', 2)).toEqual([both.id, near.id])
  expect(e.store.tasksPinning('skills/hello', 9)).toEqual([both.id, done.id])
  expect(e.store.tasksPinning('skills/weekly-report', 9)).toEqual([])
})

describe('做法页', () => {
  test('写明第几版、交什么、必读、怎么核、适用哪几条规范、用过它的任务；按这页新建任务', async () => {
    const e = await setup()
    await withBook(e)
    put(
      e.e,
      'norms/say-source.md',
      normDoc(1, '写出处\n', {
        title: '写明出处',
        effective_on: '2026-10-01',
        deliverables: ['weekly-report'],
        check: 'remind',
      }),
    )
    put(
      e.e,
      'norms/plain-words.md',
      normDoc(1, '写平实的话\n', {
        title: '写平实的话',
        effective_on: '2026-10-01',
        deliverables: ['weekly-report'],
        check: { reviewer: 'bot2' },
      }),
    )
    await commitBrain(e.e)
    const page = await open(e, `/ui/knowledge/entry/${BOOK}`)
    for (const said of [
      '第 1 版',
      '周报正文',
      '必填',
      '相关链接',
      '周报用词',
      '写明出处',
      '交的时候程序核对两样：角色读过这一页和必读的几页没有，必填项填齐没有',
      '按规范核一遍',
      '都没问题就自动完成',
    ])
      expect(page.text).toContain(said)
    expect(page.html).toMatch(/<h1[^>]*>每周周报</)
    const href = unescapeHtml(
      /data-action="open-task"[^>]*href="([^"]+)"|href="([^"]+)"[^>]*data-action="open-task"/
        .exec(page.html)
        ?.slice(1)
        .find(Boolean) ?? '',
    )
    expect(href).toContain('playbook=weekly-report')
    // 从这里进新建页，已经选好这一页。
    const form = await open(e, href)
    expect(form.html).toMatch(/<option value="playbook:weekly-report"[^>]* selected=""/)

    const task = await e.create({ goal: '写本周周报', playbook: 'weekly-report' })
    put(e.e, `${BOOK}/SKILL.md`, book({ extra: '# 改了\n' }))
    await commitBrain(e.e)
    const used = await open(e, `/ui/knowledge/entry/${BOOK}`)
    expect(used.text).toContain('第 2 版')
    expect(li(used.html, `data-used="${task.id}"`)).toContain('按第 1 版')
    expect((await open(e, `/ui/knowledge/entry/${TERMS}`)).html).toContain(task.id)
  })

  test('最近用过它的最多 20 张，没结束的在前', async () => {
    const e = await setup()
    await withBook(e)
    const ids: string[] = []
    for (let i = 0; i < 22; i++)
      ids.push((await e.create({ goal: `周报 ${i}`, playbook: 'weekly-report' })).id)
    e.must(
      e.store.append(
        { type: 'task.cancelled', task_id: ids[21], workspace: WS, payload: {} } as never,
        { actor: 'user' },
      ),
    )
    const { html } = await open(e, `/ui/knowledge/entry/${BOOK}`)
    const listed = [...html.matchAll(/data-used="([^"]+)"/g)].map((m) => m[1])
    expect(listed).toEqual(ids.slice(1, 21).reverse())
  })

  test('手改坏了：正文照常，写明建不了任务、哪一处、怎么改；没有“按这页新建任务”，新建页也不列它', async () => {
    const e = await setup()
    await withBook(e, { type: 'table' })
    const page = await open(e, `/ui/knowledge/entry/${BOOK}`)
    expect(page.text).toContain('先看上周的。')
    expect(page.text).toMatch(/现在不能按这页建任务/)
    expect(page.text).toMatch(/正文第 6 行/)
    expect(page.text).toContain('text')
    expect(page.html).not.toContain('data-action="open-task"')
    const form = await open(e, '/ui/tasks/new')
    expect(form.html).not.toContain('value="playbook:weekly-report"')
    expect(form.text).toMatch(/以下做法写得有问题，没有列在这里： *每周周报 *。/)
    expect(form.text).not.toContain('weekly-report')
    // 别处带来的这一页，也要重新选。
    const from = await open(e, '/ui/tasks/new?playbook=weekly-report')
    expect(from.html).not.toMatch(/<option value="general"[^>]* selected/)
  })

  test('写一页做法：先写错一处，写明第几行、可以写哪几种，内容都在；改对后存下，能直接建任务', async () => {
    const e = await setup()
    const form = await open(e, '/ui/knowledge/new?tier=skills&kind=playbook')
    const fields = formFields(form.html)
    expect(String(fields.body).replaceAll('\r\n', '\n')).toBe(PLAYBOOK_SAMPLES.one.body)
    const mine = PLAYBOOK_SAMPLES.one.body.replace('周报正文', '总结正文')
    const bad = await e.post('/ui/knowledge/new', {
      ...fields,
      name: 'my-week',
      description: '我的每周总结',
      body: mine.replace('type: doc', 'type: table'),
    })
    expect(bad.status).toBe(400)
    const said = visible(unescapeHtml(bad.html))
    expect(said).toMatch(/正文第 6 行/)
    expect(said).toContain('text')
    expect(said).not.toContain('YAML')
    expect(bad.html).toContain('总结正文')
    expect(bad.html).toContain('我的每周总结')
    const saved = await e.post('/ui/knowledge/new', {
      ...formFields(bad.html),
      name: 'my-week',
      description: '我的每周总结',
      body: mine,
    })
    expect([saved.status, saved.location]).toEqual([
      303,
      '/ui/knowledge/entry/skills/my-week?saved=1',
    ])
    const page = await open(e, '/ui/knowledge/entry/skills/my-week')
    expect(page.text).toContain('总结正文')
    expect(page.html).toContain('data-action="open-task"')
  })

  test('做法的样例原样就能存下；资料库五节没写完的，说明缺哪一节，写完能存', async () => {
    const e = await setup()
    const playbook = formFields((await open(e, '/ui/knowledge/new?tier=skills&kind=playbook')).html)
    const a = await e.post('/ui/knowledge/new', {
      ...playbook,
      name: 'sample',
      description: '样例',
    })
    expect(a.status).toBe(303)
    const dataset = formFields(
      (await open(e, '/ui/knowledge/new?tier=internal&type=resource&kind=dataset')).html,
    )
    const filled = {
      ...dataset,
      name: 'orders',
      title: '订单库',
      summary: '每一笔订单',
      workspace: WS,
      sources: '用户确认（2026-12-01）',
      updates: '每天',
      read_with: '只读账号',
    }
    const empty = await e.post('/ui/knowledge/new?kind=dataset', filled)
    expect(empty.status).toBe(400)
    expect(visible(empty.html)).toContain('“口径”还没写')
    const body = String(dataset.body).replace(/^## .*$/gm, '$&\n\n写在这里。')
    const b = await e.post('/ui/knowledge/new?kind=dataset', { ...filled, body })
    expect(b.status).toBe(303)
    const file = readBrain(e.e, 'internal/orders.md')
    for (const line of ['resource_kind: dataset', 'updates: 每天', 'read_with: 只读账号'])
      expect(file).toContain(line)
  })
})

describe('规范怎么核', () => {
  test('三种写法存下的就是那种；新建时没有替本人选好；没选的不存', async () => {
    const e = await setup()
    const form = await open(e, '/ui/knowledge/new?tier=norm')
    const fields = formFields(form.html)
    expect(fields.check ?? '').toBe('')
    const base = { ...fields, title: '写明出处', summary: '写出处', body: '写出处。\n' }
    const none = await e.post(
      '/ui/knowledge/new',
      { ...base, name: 'none', check: '' },
      { handmade: true },
    )
    expect(none.status).toBe(400)
    expect(field(none.html, 'check')).toContain('请选一种核法。')
    // 由程序核却没勾哪类活：在“适用哪几类活”下面说。
    const noKind = await e.post(
      '/ui/knowledge/new',
      { ...base, name: 'none', check: 'fields', check_fields: 'summary' },
      { handmade: true },
    )
    expect(noKind.status).toBe(400)
    expect(field(noKind.html, 'deliverables')).toContain('请先勾它适用哪几类活。')
    // 勾了那类活不要求必填的项：说是哪类活、怎么办，不写文件里的叫法。
    const loose = await e.post(
      '/ui/knowledge/new',
      { ...base, name: 'none', deliverables: 'general', check: 'fields', check_fields: 'nothing' },
      { handmade: true },
    )
    expect(loose.status).toBe(400)
    expect(visible(loose.html)).toContain('“general”这类活没要求必填“nothing”，核不了')
    // 缺哪样就在哪一项下面说哪样。
    const noField = await e.post(
      '/ui/knowledge/new',
      { ...base, name: 'none', check: 'fields' },
      { handmade: true },
    )
    expect(field(noField.html, 'check_fields')).toContain('选了“由程序核”，请至少勾一项。')
    const noRole = await e.post(
      '/ui/knowledge/new',
      { ...base, name: 'none', check: 'reviewer', check_role: '' },
      { handmade: true },
    )
    expect(field(noRole.html, 'check_role')).toContain('选了“由角色核”，请选择一个角色。')
    for (const [name, over, line] of [
      ['remind', { check: 'remind' }, 'check: remind'],
      ['role', { check: 'reviewer', check_role: 'bot' }, 'reviewer: bot'],
    ] as const) {
      const r = await e.post('/ui/knowledge/new', { ...base, name, ...over })
      expect([name, r.status]).toEqual([name, 303])
      expect(readBrain(e.e, `norms/${name}.md`)).toContain(line)
    }
  })
})

test('有规范要先改好：逐条写标题和怎么改，点标题过去；格式坏了读不出标题的写标识', async () => {
  const e = await setup()
  put(e.e, 'norms/say-source.md', normDoc(1, '写出处\n', { title: '写明出处' }))
  await commitBrain(e.e)
  const { links } = await normLinks(
    { home: e.e.home, today: '2026-12-01', hide: (text) => text },
    {
      code: 'norms_unclear',
      details: {
        norms: [
          { id: 'norms/say-source', problem: '这一条放不下' },
          { id: 'norms/bad', problem: '写坏了' },
        ],
      },
    },
  )
  expect(links).toEqual([
    { href: '/ui/knowledge/entry/norms/say-source', title: '写明出处', text: '这一条放不下' },
    { href: '/ui/knowledge/entry/norms/bad', title: 'norms/bad', text: '写坏了' },
  ])
})

test('由哪个角色核：写明能进哪些项目，进不了这条规范所属项目的不能选', async () => {
  const e = await setup()
  const { html } = await open(e, '/ui/knowledge/new?tier=norm')
  const at = html.indexOf('name="check_role"')
  const select = html.slice(at, html.indexOf('</select>', at))
  const inProject = (ws: string) => {
    const group = new RegExp(`<optgroup[^>]*data-when="${ws}"[^>]*>([\\s\\S]*?)</optgroup>`).exec(
      select,
    )
    return /<option[^>]*value="narrow"[^>]*>([^<]*)</.exec(group?.[1] ?? '') ?? []
  }
  const [own, label] = inProject(WS)
  expect(label).toMatch(/ · 能进/)
  expect(own).not.toContain('disabled')
  expect(inProject(OTHER_WS)[0]).toContain('disabled')
  expect(inProject('')[0]).not.toContain('disabled')
})

test('角色进不了规范所属的项目：没有脚本也存不进去，写明原因，填的都在；没动过的旧设置照旧能存', async () => {
  const e = await setup()
  const form = await open(e, '/ui/knowledge/new?tier=norm')
  const filled = {
    ...formFields(form.html),
    title: '写明出处',
    summary: '写出处',
    body: '写出处。\n',
    name: 'cross',
    check: 'reviewer',
    check_role: 'narrow',
  }
  const why = '“只管一个项目”进不了这条规范所属的项目，请换一个角色。'
  const no = await e.post(
    '/ui/knowledge/new',
    { ...filled, workspace: OTHER_WS },
    { handmade: true },
  )
  expect(no.status).toBe(400)
  expect(field(no.html, 'check_role')).toContain(why)
  expect(no.html).toContain('写出处。')
  expect(formFields(no.html).workspace).toBe(OTHER_WS)
  expect(() => readBrain(e.e, 'norms/cross.md')).toThrow()
  const gone = await e.post(
    '/ui/knowledge/new',
    { ...filled, check_role: 'nobody' },
    { handmade: true },
  )
  expect(field(gone.html, 'check_role')).toContain('找不到这个角色了，请重新选。')
  expect((await e.post('/ui/knowledge/new', { ...filled, workspace: WS })).status).toBe(303)

  // 早就写成这样的：只改别的照旧能存；换成另一个也进不了的不行。
  put(
    e.e,
    'norms/old.md',
    normDoc(1, '写出处\n', { workspace: OTHER_WS, check: { reviewer: 'narrow' } }),
  )
  put(e.e, 'norms/plain.md', normDoc(1, '写出处\n', { workspace: OTHER_WS, check: 'remind' }))
  await commitBrain(e.e)
  const old = '/ui/knowledge/entry/norms/old/edit'
  const kept = { ...formFields((await open(e, old)).html), summary: '换个说法' }
  expect((await e.post(old, kept)).status).toBe(303)
  expect(readBrain(e.e, 'norms/old.md')).toContain('reviewer: narrow')
  const plain = '/ui/knowledge/entry/norms/plain/edit'
  const newly = await e.post(
    plain,
    {
      ...formFields((await open(e, plain)).html),
      check: 'reviewer',
      check_role: 'narrow',
      summary: '换个说法',
    },
    { handmade: true },
  )
  expect(newly.status).toBe(400)
  expect(field(newly.html, 'check_role')).toContain(why)
  expect(newly.html).toContain('换个说法')
})

test('没生效的规范：做法页写哪天起要守，列表和条目页写哪天起生效', async () => {
  const e = await setup()
  await withBook(e)
  put(
    e.e,
    'norms/later.md',
    normDoc(1, '写出处\n', { title: '以后要写出处', effective_on: '2099-03-05' }),
  )
  await commitBrain(e.e)
  for (const [at, says] of [
    ['/ui/knowledge/norms', /2099-03-05 起生效/],
    ['/ui/knowledge/entry/norms/later', /2099-03-05 起生效/],
    [`/ui/knowledge/entry/${BOOK}`, /3 月 5 日起要守/],
  ] as const) {
    const { text } = await open(e, at)
    expect([at, says.test(text)]).toEqual([at, true])
  }
})

describe('写坏的规范', () => {
  const lines = (over: Record<string, string>) => {
    const all: Record<string, string> = {
      title: '写明出处',
      summary: '写出处',
      version: '3',
      effective_on: '2026-10-01',
      owner: 'user',
      check: 'remind',
      ...over,
    }
    return `---\n${Object.entries(all)
      .map(([k, v]) => `${k}: ${v}\n`)
      .join('')}---\n写出处\n`
  }
  const href = '/ui/knowledge/entry/norms/bad'
  const broken = async (text: string) => {
    const e = await setup()
    put(e.e, 'norms/bad.md', text)
    await commitBrain(e.e)
    return e
  }

  // 哪一项写坏、详情页说哪一项、修改页要不要重填、存下来是什么。
  const cases: {
    name: string
    over: Record<string, string>
    says: string
    raw: string
    at?: string
    fix?: Record<string, string>
    saved: string
  }[] = [
    {
      name: '由程序核却没写核哪几项',
      over: { check: '{ checker: required_fields }' },
      says: '怎么核',
      raw: 'checker: required_fields',
      at: 'check',
      fix: { check: 'remind' },
      saved: 'check: remind',
    },
    {
      name: '不认识的核法',
      over: { check: 'strict' },
      says: '怎么核',
      raw: 'strict',
      at: 'check',
      fix: { check: 'reviewer', check_role: 'bot' },
      saved: 'reviewer: bot',
    },
    {
      name: '项目写成别的',
      over: { workspace: 'website' },
      says: '项目',
      raw: 'website',
      at: 'workspace',
      fix: { workspace: WS },
      saved: `workspace: ${WS}`,
    },
    {
      name: '哪类活没写成列表',
      over: { deliverables: 'weekly-report' },
      says: '适用哪几类活',
      raw: 'weekly-report',
      at: 'deliverables',
      saved: '- weekly-report',
    },
    {
      name: '生效日期写错',
      over: { effective_on: '明天' },
      says: '生效日期',
      raw: '明天',
      saved: 'effective_on: 20',
    },
    {
      name: '版本写成文字',
      over: { version: '"3"' },
      says: '版本',
      raw: '3',
      saved: 'version: 4\n',
    },
    {
      name: '标题写成一组',
      over: { title: '{ a: b }' },
      says: '标题',
      raw: 'a: b',
      at: 'title',
      fix: { title: '重写标题' },
      saved: 'title: 重写标题',
    },
    {
      name: '常见问法里夹了别的',
      over: { aliases: '[{ a: b }, 出处怎么写]' },
      says: '常见问法',
      raw: 'a: b',
      at: 'aliases',
      saved: '出处怎么写',
    },
  ]
  for (const t of cases)
    test(`${t.name}：详情页写明哪里坏了，修改页打得开、能改好`, async () => {
      const e = await broken(lines(t.over))
      const page = await open(e, href)
      expect(page.text).toContain('这条规范现在用不了')
      const said = block(page.html, 'data-broken=""', '</section>')
      expect(said).toContain(t.says)
      expect(page.text).toContain(t.raw)
      expect(page.html).toContain(`href="${href}/edit"`)

      const form = await open(e, `${href}/edit`)
      const values = formFields(form.html)
      if (t.over.check !== undefined) {
        // 认不出的核法不能当成只提醒。
        expect(values.check ?? '').toBe('')
        expect(field(form.html, 'check')).toContain('请选一种核法。')
      }
      if (t.at) expect(field(form.html, t.at)).toContain(`原来写的是：`)
      if (t.over.workspace) {
        expect(values.workspace).toBe('invalid')
        expect(field(form.html, 'workspace')).toContain('原来写的项目不对，请重新选')
      }
      const r = await e.post(`${href}/edit`, { ...values, ...t.fix })
      expect([t.name, r.status]).toEqual([t.name, 303])
      expect(readBrain(e.e, 'norms/bad.md')).toContain(t.saved)
      expect((await open(e, href)).text).not.toContain('现在用不了')
    })

  // 每种写坏的项目 × 每一级：没重选就存不进、填过的还在；重选了才存。
  const wrong: [string, string][] = [
    ['空白', '"  "'],
    ['留空', ''],
    ['写法不对', 'website'],
    ['头尾带空格', `" ${WS} "`],
    ['一组', `[${WS}]`],
  ]
  const others = {
    'internal/bad': (ws: string) =>
      `---\ntype: note\ntitle: 甲\nsummary: 乙\nworkspace: ${ws}\n---\n正文\n`,
    'skills/bad': (ws: string) =>
      `---\nname: bad\ndescription: 甲\nmetadata:\n  workspace: ${ws}\n---\n正文\n`,
    'norms/bad': (ws: string) => lines({ workspace: ws }),
  }
  for (const [name, ws] of wrong)
    for (const [id, text] of Object.entries(others))
      test(`项目${name}（${id}）：只改别的存不进，文件不变、填的还在；明确选了才存`, async () => {
        const file = id.startsWith('skills/') ? `${id}/SKILL.md` : `${id}.md`
        const at = `/ui/knowledge/entry/${id}/edit`
        const word = id.startsWith('skills/') ? 'description' : 'summary'
        const e = await setup()
        put(e.e, file, text(ws))
        await commitBrain(e.e)
        // 页面引了文件里原来写的项目，不查用词。
        const form = await e.get(at)
        const values = formFields(form.html)
        expect(field(form.html, 'workspace')).toContain('原来写的项目不对，请重新选')
        const { workspace: _, ...without } = values
        for (const sent of [values, without]) {
          const kept = await e.post(at, { ...sent, [word]: '换个说法' }, { handmade: true })
          expect(kept.status).toBe(400)
          expect(field(kept.html, 'workspace')).toContain('原来写的项目不对，请重新选')
          expect(formFields(kept.html)[word]).toBe('换个说法')
          expect(readBrain(e.e, file)).toBe(text(ws))
        }
        const all = await e.post(at, { ...values, workspace: '' })
        expect(all.status).toBe(303)
        expect(readBrain(e.e, file)).not.toContain('workspace')
      })

  for (const metadata of ['坏了', `[{ workspace: ${WS} }]`, ''])
    test(`技能的附加信息整块写坏（${metadata || '空着'}）：修改页不打开，写明到知识库文件夹里改；直接交上来文件也不变`, async () => {
      const at = '/ui/knowledge/entry/skills/bad/edit'
      const text = `---\nname: bad\ndescription: 甲\nmetadata: ${metadata}\n---\n正文\n`
      const e = await setup()
      const fine = text.replace(/metadata:.*\n/, '')
      put(e.e, 'skills/bad/SKILL.md', fine)
      await commitBrain(e.e)
      const values = formFields((await e.get(at)).html)
      put(e.e, 'skills/bad/SKILL.md', text)
      await commitBrain(e.e)
      const edit = await e.get(at)
      expect([metadata, edit.status]).toEqual([metadata, 409])
      expect(visible(edit.html)).toContain('附加信息写坏了')
      expect(visible(edit.html)).toContain('skills/bad/SKILL.md')
      const sent = await e.post(
        at,
        { ...values, aliases: '怎么打招呼', workspace: WS },
        { handmade: true },
      )
      expect([metadata, sent.status]).toEqual([metadata, 409])
      expect(readBrain(e.e, 'skills/bad/SKILL.md')).toBe(text)
    })

  const big = Number.MAX_SAFE_INTEGER
  for (const version of ['.inf', '.nan', '-3', '1.5', '"1.5"', 'abc', `${big}`, `${big + 1}`])
    test(`版本号写坏了（${version}）：不预填，写明到知识库文件夹里改；直接交上来也存不进`, async () => {
      const e = await broken(lines({ version }))
      const text = readBrain(e.e, 'norms/bad.md')
      const edit = await e.get(`${href}/edit`)
      if (version === `${big}`) {
        expect([version, edit.status]).toEqual([version, 409])
        expect(visible(edit.html)).toContain('版本号写坏了')
        expect(visible(edit.html)).toContain('知识库文件夹')
      } else {
        expect([version, edit.status]).toEqual([version, 303])
        const page = await open(e, href)
        expect(page.html).not.toContain(`href="${href}/edit"`)
        expect(page.text).toContain('版本')
        expect(page.text).toContain('知识库文件夹里改')
      }
      const r = await writeKnowledge(
        e.e.home,
        { id: 'norms/bad', content: lines({ version: '4' }) },
        { actor: 'user', registeredSecrets: NO_REGISTERED_SECRETS },
      )
      expect(JSON.stringify(r)).toContain('原来的 version 写坏了')
      expect(readBrain(e.e, 'norms/bad.md')).toBe(text)
    })

  test('网页上改不了的：写明去知识库文件夹里改哪个文件，修改页跳回来', async () => {
    for (const [text, says] of [
      ['---\ntitle: [没有收尾\n---\n正文\n', '第 2 行'],
      ['没有开头那一段\n', '---'],
      [lines({ colour: 'red' }), 'colour'],
    ] as const) {
      const e = await broken(text)
      const page = await open(e, href)
      expect(page.text).toContain('这条规范现在用不了')
      expect(page.text).toContain(says)
      expect(page.html).toContain('norms/bad.md')
      expect(page.html).not.toContain(`href="${href}/edit"`)
      const edit = await e.get(`${href}/edit`)
      expect([edit.status, edit.res.headers.get('location')]).toEqual([303, href])
    }
  })

  test('需要整理里点得进去', async () => {
    const e = await broken(lines({ check: 'strict' }))
    const { html } = await open(e, '/ui/knowledge/patrol')
    expect(html).toContain(`href="${href}"`)
  })
})

test('外部调研和技能里的文件也写第几版；改了没提交的写明', async () => {
  const e = await setup()
  const found = await research(e.e, 'a1b2c3d4e5f6')
  put(e.e, 'skills/hello/SKILL.md', doc(skillHeaderOf('hello'), '打招呼\n'))
  put(e.e, 'skills/hello/list.md', '清单\n')
  await commitBrain(e.e)
  put(e.e, 'skills/hello/SKILL.md', doc(skillHeaderOf('hello'), '打招呼，再道别\n'))
  await commitBrain(e.e)
  for (const id of [found, 'skills/hello/list.md', 'skills/hello']) {
    // 和 bot 读到的是同一个数。
    const read = await getEntry(e.e.home, id, { kind: 'user' })
    const version = read.ok ? read.data.version : null
    expect([id, version]).toEqual([id, id === found ? 1 : 2])
    expect((await open(e, `/ui/knowledge/entry/${id}`)).text).toContain(`第 ${version} 版`)
  }
  put(e.e, 'skills/hello/SKILL.md', '改了没提交\n')
  expect((await open(e, '/ui/knowledge/entry/skills/hello/list.md')).text).toContain(
    '有改动还没提交',
  )
})

describe('新建任务时选按什么做', () => {
  test('按项目列出能用的做法；选中的写明交什么、必读、谁核、要不要你看；没有脚本选错项目：不建，写明原因，内容还在', async () => {
    const e = await setup()
    await withBook(e, { workspace: WS, extra: 'acts: [publish]\n' })
    put(
      e.e,
      'norms/editor.md',
      normDoc(1, '写出处\n', {
        title: '写明出处',
        effective_on: '2026-10-01',
        deliverables: ['weekly-report'],
        check: { reviewer: 'bot' },
      }),
    )
    await commitBrain(e.e)
    const { html } = await open(
      e,
      `/ui/tasks/new?workspace=${encodeURIComponent(WS)}&playbook=weekly-report`,
    )
    const select = html.slice(
      html.indexOf('name="deliverable"'),
      html.indexOf('</select>', html.indexOf('name="deliverable"')),
    )
    expect(select).toContain('data-depends-on="workspace"')
    const groups = [...select.matchAll(/<optgroup([^>]*)>([\s\S]*?)<\/optgroup>/g)]
    // 只在能用的项目那一组里；交付约定在后面，哪个项目都列。
    expect(
      groups.map((g) => [
        /data-when="([^"]*)"/.exec(g[1] ?? '')?.[1] ?? null,
        (g[2] ?? '').includes('playbook:'),
      ]),
    ).toEqual([
      [WS, true],
      [null, false],
    ])
    const note = html.slice(html.indexOf('data-chosen-value="playbook:weekly-report"') - 200)
    expect(note).toMatch(/data-chosen-value="playbook:weekly-report"[^>]* data-on=""/)
    const said = block(html, 'data-playbook-note="weekly-report"', '</form>')
    for (const part of [
      '周报正文（必填）',
      '相关链接',
      '必读：周报用词',
      '按规范核一遍',
      '不勾下面的“我要亲自看”，都没问题就自动完成，有问题再找你。',
      '会做重要的事：',
    ])
      expect(said).toContain(part)

    // 先看一眼这页做法，不丢已经填的。
    expect(html).toMatch(
      /<a[^>]*href="\/ui\/knowledge\/entry\/skills\/weekly-report"[^>]*target="_blank"/,
    )
    // 做法不当参考技能再列一遍。
    expect(html).not.toMatch(/name="skills"[^>]*value="weekly-report"/)

    const before = e.eventCount()
    const wrong = await e.post('/ui/tasks', {
      ...formFields(html),
      workspace: OTHER_WS,
      goal: '写本周周报',
      deliverable: 'playbook:weekly-report',
    })
    expect([wrong.status, e.eventCount()]).toEqual([400, before])
    expect(visible(unescapeHtml(wrong.html))).toContain('选的做法在这个项目里用不了')
    expect(wrong.html).toContain('写本周周报')
    expect(wrong.html).toContain('data-unavailable="deliverable"')

    const made = await e.post('/ui/tasks', {
      ...formFields(html),
      goal: '写本周周报',
      deliverable: 'playbook:weekly-report',
    })
    expect(made.status).toBe(303)
    const task = e.store.getTask(taskId(made.location))
    expect([
      task?.contract.kind === 'delivery' && task.contract.playbook,
      task?.deliverable?.name,
    ]).toEqual(['weekly-report', 'weekly-report'])
  })

  test('做法和交付约定叫得一样时带上名字', async () => {
    const e = await setup()
    await withBook(e, { description: '通用交付' })
    const { html } = await open(e, '/ui/tasks/new')
    const labels = [
      ...html.matchAll(/<option value="(?:general|playbook:weekly-report)"[^>]*>([^<]*)</g),
    ].map((m) => m[1])
    expect(new Set(labels).size).toBe(2)
  })

  test('指给读不到那几页的角色：写明是哪一页、在哪个项目', async () => {
    const e = await setup()
    await withBook(e)
    const form = await open(e, '/ui/tasks/new?playbook=weekly-report')
    // bot 只能进这个项目，做法是所有项目共用的。
    const r = await e.post('/ui/tasks', {
      ...formFields(form.html),
      workspace: WS,
      goal: '写本周周报',
      deliverable: 'playbook:weekly-report',
      assignee: 'bot',
    })
    expect(r.status).toBe(403)
    expect(visible(unescapeHtml(r.html))).toContain(
      '读不到“每周周报”（全局）、“周报用词”（全局）。请换一个角色，或给它加上对应的项目（或全局）。',
    )
    expect(r.html).toMatch(/<a[^>]*href="\/ui\/roles"[^>]*>bot 和角色</)
  })
})

describe('任务页按哪几页做', () => {
  test('没人领写还没人领，读了写时间，没读写还没读；换人领取都变回还没读；页面后来改过，标已有新版', async () => {
    const e = await setup()
    await withBook(e, { workspace: WS })
    put(
      e.e,
      `${TERMS}.md`,
      doc(internalHeaderOf('note', { title: '周报用词', workspace: WS }), '活跃\n'),
    )
    await commitBrain(e.e)
    const { id } = await e.create({
      goal: '写本周周报',
      playbook: 'weekly-report',
      assignee: 'bot',
    })
    const page = async () => (await open(e, `/ui/tasks/${id}`)).html
    expect(li(await page(), `data-page="${BOOK}"`)).toContain('还没人领')
    await e.roleCall(2, 'POST', `/v1/tasks/${id}/claim`, {})
    expect(li(await page(), `data-page="${BOOK}"`)).toContain('还没读')
    const read = await e.roleCall(2, 'POST', '/v1/kb/get', { id: BOOK, task: id })
    expect(read.status).toBe(200)
    const first = await page()
    expect(first).toContain('按哪几页做')
    expect(li(first, `data-page="${BOOK}"`)).toMatch(/做法： *每周周报 *· 第 1 版.*已读/s)
    expect(li(first, `data-page="${BOOK}"`)).not.toContain('还没读')
    expect(li(first, `data-page="${TERMS}"`)).toMatch(/必读： *周报用词 *· 第 \d+ 版.*还没读/s)

    // 改了又改回来，内容没变就不算新版。
    put(e.e, `${TERMS}.md`, terms('改过\n'))
    await commitBrain(e.e)
    expect(li(await page(), `data-page="${TERMS}"`)).toContain(
      '已有新版，这张任务仍按建任务时的版本',
    )
    put(
      e.e,
      `${TERMS}.md`,
      doc(internalHeaderOf('note', { title: '周报用词', workspace: WS }), '活跃\n'),
    )
    await commitBrain(e.e)
    expect(li(await page(), `data-page="${TERMS}"`)).not.toContain('已有新版')

    const claim = e.store.activeClaim(id)?.claim_id
    const moved = await e.call('POST', `/v1/tasks/${id}/handoff`, {
      mode: 'takeover',
      seen_claim_id: claim,
      stop_confirmed: true,
    })
    expect(moved.status).toBe(200)
    expect(li(await page(), `data-page="${BOOK}"`)).toContain('你本人做的，不核对是否已读')
    const own = e.store.activeClaim(id)?.claim_id
    const back = await e.call('POST', `/v1/tasks/${id}/handoff`, {
      mode: 'reassign',
      to: 'bot',
      seen_claim_id: own,
    })
    expect(back.status).toBe(200)
    await e.roleCall(2, 'POST', `/v1/tasks/${id}/claim`, {})
    for (const p of [BOOK, TERMS]) expect(li(await page(), `data-page="${p}"`)).toContain('还没读')
  })
})
