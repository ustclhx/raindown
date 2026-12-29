import { afterEach, describe, expect, test } from 'bun:test'
import { internalHeaderOf, skillHeaderOf } from '../../core/test/helpers.ts'
import { WS } from './delivery-fixtures.ts'
import {
  commitBrain,
  doc,
  GLOBAL,
  KB_ROLES,
  NORM,
  normDoc,
  put,
  readBrain,
  research,
} from './kb-diff-fixtures.ts'
import { type UiEnv, uiEnv, unescapeHtml } from './ui-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/** 知识页的常见问法、取代与搜索（add-knowledge-finding，task-board-web）。 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

const note = (title: string, over: Record<string, unknown> = {}, body = '正文\n') =>
  doc(internalHeaderOf('note', { title, workspace: WS, ...over }), body)

async function setup(files: Record<string, string>) {
  const e = await uiEnv({ roles: true, extraRoles: KB_ROLES })
  envs.push(e)
  for (const [id, text] of Object.entries(files))
    put(e.e, id.startsWith('skills/') ? `${id}/SKILL.md` : `${id}.md`, text)
  await commitBrain(e.e)
  return e
}

async function open(e: UiEnv, path: string) {
  const r = await e.get(path)
  expect(webWordingProblems(r.html).map((p) => p.word)).toEqual([])
  return { ...r, text: visibleText(unescapeHtml(r.html)).replace(/\s+/g, ' ') }
}
const rows = (html: string) => [...html.matchAll(/data-entry="([^"]+)"/g)].map((m) => m[1])
/** 一行里的状态角标。 */
const badge = (html: string, id: string) =>
  new RegExp(`data-entry="${id}"[\\s\\S]*?</li>`).exec(html)?.[0].match(/data-status="(\w+)"/)?.[1]
/** 某一项下面的错误。 */
const problem = (html: string, field: string) => {
  const at = html.indexOf(`data-field="${field}"`)
  const next = html.indexOf('data-field="', at + 1)
  const part = html.slice(at, next < 0 ? undefined : next)
  return visibleText(unescapeHtml(/role="alert"[^>]*>([\s\S]*?)<\/p>/.exec(part)?.[1] ?? '')).trim()
}
const editPath = (id: string) => `/ui/knowledge/entry/${id}/edit`
/** 打开修改页，改几项再保存；其余照页面上的交。 */
async function edit(e: UiEnv, id: string, over: Record<string, string>) {
  const page = await e.get(editPath(id))
  expect(page.status).toBe(200)
  const fields = Object.fromEntries(
    [...page.html.matchAll(/<input[^>]*>/g)].flatMap(([tag]) => {
      const name = /name="([^"]+)"/.exec(tag)?.[1]
      if (!name || /type="checkbox"/.test(tag)) return []
      return [[name, unescapeHtml(/value="([^"]*)"/.exec(tag)?.[1] ?? '')]]
    }),
  )
  for (const [, name, text] of page.html.matchAll(
    /<textarea[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/textarea>/g,
  ))
    fields[name as string] = unescapeHtml((text as string).replace(/^\n/, ''))
  for (const [, name, inner] of page.html.matchAll(
    /<select[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g,
  ))
    fields[name as string] = unescapeHtml(
      /<option value="([^"]*)" selected/.exec(inner as string)?.[1] ?? '',
    )
  return e.post(editPath(id), { ...fields, ...over })
}

const RENEW = 'internal/renew-domain'
const OLD = 'internal/renew-old'
const Q = encodeURIComponent('域名快到期了要怎么续费')
const world = () =>
  setup({
    [RENEW]: note('到期前的准备', { aliases: ['域名快到期了要怎么续费'] }),
    [OLD]: note('域名快到期了要怎么续费', { superseded_by: RENEW }),
    'internal/other': note('域名快到期了要怎么续费', { workspace: GLOBAL }),
    'internal/site': doc(
      internalHeaderOf('resource', { title: '站点', workspace: WS, verified_on: null }),
    ),
    'internal/choice': doc(internalHeaderOf('decision', { title: '用哪家', workspace: WS })),
    [NORM]: normDoc(1),
  })

describe('搜索', () => {
  test('用一句话搜并筛选项目：讲续费的在最前，没有别的项目的、没有被取代的', async () => {
    const e = await world()
    const page = await open(e, `/ui/knowledge/internal?workspace=${encodeURIComponent(WS)}&q=${Q}`)
    expect(rows(page.html)[0]).toBe(RENEW)
    expect(rows(page.html)).not.toContain('internal/other')
    expect(rows(page.html)).not.toContain(OLD)
  })

  test('先筛再排：别的项目多了内容，筛选后的结果和次序不变', async () => {
    const files = {
      'internal/a': note('甲', {}, '续费 续费 域名\n'),
      'internal/b': note('乙', {}, '域名 域名 续费\n'),
    }
    const path = `/ui/knowledge/internal?workspace=${encodeURIComponent(WS)}&q=${encodeURIComponent('续费 域名')}`
    const alone = rows((await open(await setup(files), path)).html)
    const crowd = Object.fromEntries(
      Array.from({ length: 8 }, (_, i) => [
        `internal/x${i}`,
        note('域名', { workspace: GLOBAL }, '域名\n'),
      ]),
    )
    expect(alone).toHaveLength(2)
    expect(rows((await open(await setup({ ...files, ...crowd }), path)).html)).toEqual(alone)
  })

  test('按标识搜得到；日志不混进来；外部调研单独一块', async () => {
    const e = await world()
    put(e.e, '../journal/2026-10-01.md', '# 续费\n')
    const id = await research(e.e, 'a1b2c3d4e5f6')
    expect(rows((await open(e, '/ui/knowledge?q=renew-dom')).html)[0]).toBe(RENEW)
    const both = await open(e, `/ui/knowledge?q=${encodeURIComponent('竞品')}`)
    expect(rows(both.html).filter((r) => r?.startsWith('research/'))).toEqual([id])
    expect(both.html).toContain('data-section="found-research"')
    // 已确认的知识里没有写着这个词的：列出来的几条写明只是意思相近。
    expect(both.html).toContain('data-similar=""')
    const all = await open(e, `/ui/knowledge?q=${Q}`)
    expect(rows(all.html).every((r) => /^(internal|norms|skills|research)\//.test(r ?? ''))).toBe(
      true,
    )
  })

  test('换个说法、没有共用的字也找得到，写明只是意思相近；按词对上的不写这句；最多补几条', async () => {
    const e = await setup({
      'internal/leave': note('员工离职当天停用账号'),
      'internal/elsewhere': note('离职的人要交还电脑', { workspace: GLOBAL }),
      ...Object.fromEntries(
        Array.from({ length: 8 }, (_, i) => [`internal/tea${i}`, note(`第 ${i} 款茶杯的尺寸`)]),
      ),
    })
    const q = encodeURIComponent('有人不干了，权限怎么收回')
    const scoped = `/ui/knowledge/internal?workspace=${encodeURIComponent(WS)}&q=`
    for (const path of [`/ui/knowledge?q=${q}`, `${scoped}${q}`]) {
      const page = await open(e, path)
      expect(rows(page.html)).toContain('internal/leave')
      expect(rows(page.html)).toHaveLength(5)
      expect(page.text).toContain('下面这些只是意思相近')
      expect(page.html).not.toContain('data-more')
    }
    expect(rows((await open(e, `${scoped}${q}`)).html)).not.toContain('internal/elsewhere')
    const exact = await open(e, `/ui/knowledge?q=${encodeURIComponent('停用账号')}`)
    expect(rows(exact.html)[0]).toBe('internal/leave')
    expect(exact.html).not.toContain('data-similar')
    // 对得上标识也算找到了。
    expect((await open(e, '/ui/knowledge?q=tea3')).html).not.toContain('data-similar')
  })

  test('只列最相关的 20 条，写明还有几条', async () => {
    const e = await setup(
      Object.fromEntries(
        Array.from({ length: 23 }, (_, i) => [`internal/n${i}`, note(`续费说明 ${i}`)]),
      ),
    )
    const page = await open(e, `/ui/knowledge/internal?q=${encodeURIComponent('续费')}`)
    expect(rows(page.html)).toHaveLength(20)
    expect(page.html).toContain('data-more="3"')
    expect(rows((await open(e, '/ui/knowledge/internal')).html)).toHaveLength(23)
  })
})

describe('按标识搜外部调研', () => {
  test('完整标识、编号、片段都搜得到，写全了的在最前；和标题命中的不重复', async () => {
    const e = await setup({ 'internal/product': note('产品') })
    const [one, two] = [
      await research(e.e, 'a1b2c3d4e5f6'),
      await research(e.e, 'a1b2c3000000'),
    ] as [string, string]
    const at = async (page: string, q: string) =>
      rows((await open(e, `${page}?q=${encodeURIComponent(q)}`)).html).filter((id) =>
        id?.startsWith('research/'),
      )
    for (const page of ['/ui/knowledge', '/ui/knowledge/research']) {
      for (const id of [one, two]) {
        expect((await at(page, id))[0]).toBe(id)
        expect((await at(page, id.split('/').at(-1) as string))[0]).toBe(id)
      }
      expect((await at(page, 'r-a1b2c3')).sort()).toEqual([one, two].sort())
      expect((await at(page, 'a1b2c3d4')).sort()).toEqual([one])
    }
  }, 30_000)
})

describe('列表与条目页', () => {
  test('找一条旧的：列表里还在、标着已被取代，点进去写着被哪一条取代；过期与决策状态也标', async () => {
    const e = await world()
    const list = await open(e, '/ui/knowledge/internal')
    expect(
      [OLD, 'internal/site', 'internal/choice', RENEW].map((id) => badge(list.html, id)),
    ).toEqual(['superseded', 'stale', 'approved', undefined])
    const page = await open(e, `/ui/knowledge/entry/${OLD}`)
    expect(page.text).toContain('已被“到期前的准备”取代')
    expect(page.html).toMatch(new RegExp(`href="/ui/knowledge/entry/${RENEW}"[^>]*>`))
    expect(page.html).toContain('data-status="superseded"')
    expect((await open(e, `/ui/knowledge/entry/${RENEW}`)).text).toContain(
      '常见问法 域名快到期了要怎么续费',
    )
  })

  test('取代它的那一条不在了、格式不对：照实写，不给链接', async () => {
    const e = await setup({
      'internal/lost': note('甲', { superseded_by: 'internal/none' }),
      'internal/bad-target': note('乙', { superseded_by: 'internal/bad' }),
      'internal/bad': '没有头部\n',
    })
    const lost = await open(e, '/ui/knowledge/entry/internal/lost')
    expect(lost.text).toContain('找不到了')
    expect(lost.html).not.toContain('href="/ui/knowledge/entry/internal/none"')
    expect((await open(e, '/ui/knowledge/entry/internal/bad-target')).text).toContain('格式不对')
  })
})

test('按标识搜可信的知识：写全了名字的排在只含这一段的前面', async () => {
  const e = await setup({ 'internal/a-pay-x': note('甲'), 'internal/pay-x': note('乙') })
  expect(rows((await open(e, '/ui/knowledge?q=pay-x')).html)).toEqual([
    'internal/pay-x',
    'internal/a-pay-x',
  ])
}, 30_000)

describe('取代它的那条没了，照提示恢复', () => {
  test('决策：提示写明还要改状态；两处都改了才重新搜得到', async () => {
    const e = await setup({
      'internal/lost': doc(
        internalHeaderOf('decision', {
          title: '缓存放哪里',
          workspace: WS,
          status: 'superseded',
          superseded_by: 'internal/none',
        }),
      ),
      'internal/note': note('甲', { superseded_by: 'internal/none' }),
    })
    const find = async () =>
      rows((await open(e, `/ui/knowledge?q=${encodeURIComponent('缓存')}`)).html)
    expect((await open(e, '/ui/knowledge/entry/internal/lost')).text).toContain('决策的状态')
    expect((await open(e, '/ui/knowledge/entry/internal/note')).text).not.toContain('决策的状态')
    expect((await edit(e, 'internal/lost', { superseded_by: '' })).status).toBe(303)
    expect(await find()).not.toContain('internal/lost')
    expect((await edit(e, 'internal/lost', { status: 'approved' })).status).toBe(303)
    expect((await find())[0]).toBe('internal/lost')
  }, 30_000)
})

describe('表单', () => {
  test('常见问法一行一个写进文件；技能写进附加信息；清空就去掉', async () => {
    const e = await setup({
      'internal/a': note('甲'),
      'skills/demo': doc(skillHeaderOf('demo', { metadata: { custom: '留下' } })),
      [NORM]: normDoc(1, '正文\n', { check: 'remind' }),
    })
    for (const id of ['internal/a', NORM, 'skills/demo'])
      expect((await edit(e, id, { aliases: ' 怎么续费 \n\n续域名\n' })).status).toBe(303)
    expect(readBrain(e.e, 'internal/a.md')).toContain('aliases:\n  - 怎么续费\n  - 续域名\n')
    expect(readBrain(e.e, `${NORM}.md`)).toContain('aliases:\n  - 怎么续费\n  - 续域名\n')
    const skill = readBrain(e.e, 'skills/demo/SKILL.md')
    expect(skill).toContain('aliases: 怎么续费、续域名')
    expect(skill).toContain('custom: 留下')
    expect((await edit(e, 'skills/demo', { aliases: '' })).status).toBe(303)
    expect(readBrain(e.e, 'skills/demo/SKILL.md')).not.toContain('aliases')
  })

  test('没改的原样保留：手写的空格、技能里用空格隔开的问法、取代关系', async () => {
    const e = await setup({
      [RENEW]: note('新'),
      [OLD]: `---\ntype: note\ntitle: 旧\nsummary: 摘要\nworkspace: ${WS}\naliases: [" 前后有空格 ", 乙] # 留着\nsuperseded_by: ${RENEW}\n---\n正文\n`,
      'skills/demo':
        '---\nname: demo\ndescription: 示例\nmetadata:\n  aliases: 上线 deploy # 留着\n---\n正文\n',
    })
    for (const [id, file] of [
      [OLD, `${OLD}.md`],
      ['skills/demo', 'skills/demo/SKILL.md'],
    ] as const) {
      const before = readBrain(e.e, file)
      expect((await edit(e, id, { body: '新正文\n' })).status).toBe(303)
      expect(readBrain(e.e, file)).toBe(before.replace(/正文\n$/, '新正文\n'))
    }
  })

  test('只改问法、只改取代关系：标题的空格、空着的核实日期、技能别的附加信息和注释都不动', async () => {
    const old = `---\ntype: note\ntitle: " 甲 " # 标题\nsummary: 摘要\nworkspace: ${WS}\nverified_on: null\n---\n正文\n`
    const skill =
      '---\nname: demo\ndescription: 示例\nmetadata:\n  custom: 保留 # 负责人填写\n  version: "3"\n---\n正文\n'
    const e = await setup({ [RENEW]: note('新'), [OLD]: old, 'skills/demo': skill })
    expect((await edit(e, OLD, { aliases: '乙' })).status).toBe(303)
    const added = old.replace('null\n---', 'null\naliases:\n  - 乙\n---')
    expect(readBrain(e.e, `${OLD}.md`)).toBe(added)
    expect((await edit(e, OLD, { superseded_by: RENEW })).status).toBe(303)
    expect(readBrain(e.e, `${OLD}.md`)).toBe(
      added.replace('乙\n---', `乙\nsuperseded_by: ${RENEW}\n---`),
    )
    expect((await edit(e, 'skills/demo', { aliases: '乙' })).status).toBe(303)
    expect(readBrain(e.e, 'skills/demo/SKILL.md')).toBe(
      skill.replace('"3"\n', '"3"\n  aliases: 乙\n'),
    )
  }, 30_000)

  test('被哪一条取代：只列同项目、还在用的；选好保存后写进文件', async () => {
    const e = await world()
    const page = await open(e, editPath('internal/site'))
    const select = /<select[^>]*name="superseded_by"[\s\S]*?<\/select>/.exec(page.html)?.[0] ?? ''
    expect([...select.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1])).toEqual([
      '',
      'internal/choice',
      RENEW,
    ])
    expect(
      (await edit(e, 'internal/choice', { superseded_by: RENEW, status: 'superseded' })).status,
    ).toBe(303)
    expect(readBrain(e.e, 'internal/choice.md')).toContain(`superseded_by: ${RENEW}`)
    const fresh = await open(e, '/ui/knowledge/new?tier=internal&type=note')
    const groups = /<select[^>]*name="superseded_by"[\s\S]*?<\/select>/.exec(fresh.html)?.[0] ?? ''
    expect(groups).toContain('data-depends-on="workspace"')
    expect([...groups.matchAll(/data-when="([^"]*)"/g)].map((m) => m[1]).sort()).toEqual(['', WS])
  })

  async function bad(e: UiEnv, id: string, field: string, over: Record<string, string>) {
    const r = await edit(e, id, over)
    expect([id, field, r.status]).toEqual([id, field, 400])
    expect(webWordingProblems(r.html).map((p) => p.word)).toEqual([])
    return { html: r.html, said: problem(r.html, field) }
  }

  test('常见问法填得不对：写在那一项下面，填过的还在', async () => {
    const e = await setup({ [RENEW]: note('甲'), 'skills/demo': doc(skillHeaderOf('demo')) })
    const many = Array.from({ length: 13 }, (_, i) => `问法${i}`).join('\n')
    const over = await bad(e, RENEW, 'aliases', { aliases: many })
    expect(over.said).toBe('常见问法最多 12 项')
    expect(over.html).toContain(many)
    expect((await bad(e, RENEW, 'aliases', { aliases: '重复\n重复' })).said).toContain('不能重复')
    const long = await bad(e, 'skills/demo', 'aliases', { aliases: '长'.repeat(201) })
    expect(long.said).toContain('200 字')
  })

  test('取代它的那一条选得不对：各说各的原因', async () => {
    const e = await world()
    const by = async (id: string) =>
      (await bad(e, RENEW, 'superseded_by', { superseded_by: id })).said
    expect(await by(RENEW)).toContain('当前这条')
    expect(await by('internal/none')).toContain('找不到了')
    expect(await by('internal/other')).toContain('不属于同一个项目')
    expect(await by(OLD)).toContain('绕一圈')
  })

  test('决策选了被哪一条取代，状态没跟着改：在状态下面说明', async () => {
    const e = await world()
    const r = await bad(e, 'internal/choice', 'status', { superseded_by: RENEW })
    expect(r.said).toContain('已被新决定取代')
  })
})
