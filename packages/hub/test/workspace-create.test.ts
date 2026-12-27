import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { browserForms, type FillOptions, type FormFields } from './browser-form.ts'
import { type DataHub, dataHome, ROLE_TOKENS, startDataHub } from './data-fixtures.ts'
import { cleanRoots } from './roles-fixtures.ts'
import { crumbsOf, mainOf } from './shell-html.ts'
import { tidyHtml } from './tidy-html.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/** 新建项目（add-workspace-create）：接口与网页都在真实启动的中枢上走，同一个写入口。 */

setDefaultTimeout(20_000)

const roots: string[] = []
const hubs: DataHub[] = []
afterEach(async () => {
  for (const h of hubs.splice(0)) await h.stop()
  cleanRoots(roots)
})

async function setup() {
  const home = await dataHome(roots)
  const h = await startDataHub(home)
  hubs.push(h)
  const repo = join(home, '..', `repo-${hubs.length}`)
  mkdirSync(repo, { recursive: true })
  const config = raindownPaths(home).config
  const head = () =>
    execFileSync('git', ['-C', config, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const file = (id: string) => join(config, 'workspaces', `${id}.yaml`)
  return { h, home, repo, head, file }
}

async function browser(h: DataHub) {
  const url = h.hub.url
  const code = await h.user('/v1/ui/login-code', {})
  const login = await fetch(`${url}${code.body.data.login_path}`, { redirect: 'manual' })
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string
  const read = async (res: Response) => {
    const html = tidyHtml(await res.text())
    expect(webWordingProblems(html).map((p) => p.problem)).toEqual([])
    return { status: res.status, html, location: res.headers.get('location') }
  }
  const get = async (path: string) => {
    const page = await read(
      await fetch(`${url}${path}`, { headers: { Cookie: cookie }, redirect: 'manual' }),
    )
    forms.see(path, page.html)
    return page
  }
  const forms = browserForms(get)
  return {
    get,
    post: async (
      path: string,
      fields: FormFields,
      o: FillOptions & { origin?: string; cookie?: string } = {},
    ) => {
      const form = await forms.fill(path, fields, o)
      return read(
        await fetch(`${url}${path}`, {
          method: 'POST',
          headers: { ...form.headers, Cookie: o.cookie ?? cookie, Origin: o.origin ?? url },
          body: form.body,
          redirect: 'manual',
        }),
      )
    },
  }
}

/** 某一项下面的红字。 */
const fieldProblem = (html: string, field: string) =>
  new RegExp(`<p id="p-${field}-error"[^>]*>([\\s\\S]*?)</p>`).exec(html)?.[1] ?? ''

/** 项目列表里的一行。 */
const projectRow = (html: string, id: string) =>
  new RegExp(`<li data-project="ws/${id}"[\\s\\S]*?</li>`).exec(html)?.[0] ?? ''
/** 这一行的链接：去哪、写什么。 */
const projectLink = (html: string, id: string) =>
  [...projectRow(html, id).matchAll(/<a [^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => [
    m[1],
    m[2],
  ])

describe('POST /v1/workspaces', () => {
  test('本人建好就能用；重名 409、写错 422 逐项列出', async () => {
    const { h, repo, file } = await setup()
    const body = { id: 'shop', name: '小店', description: '卖东西', repos: [repo] }
    const made = await h.user('/v1/workspaces', body)
    expect(made.status).toBe(201)
    expect(made.body.data.workspace).toMatchObject({ ref: 'ws/shop', kind: 'product' })
    expect(existsSync(file('shop'))).toBe(true)
    const role = await h.user('/v1/roles', {
      id: 'helper-x',
      name: '帮手',
      kind: 'human',
      workspaces: ['ws/shop'],
    })
    expect(role.status).toBe(201)
    const again = await h.user('/v1/workspaces', body)
    expect([again.status, again.body.error?.code]).toEqual([409, 'workspace_exists'])
    const bad = await h.user('/v1/workspaces', { ...body, id: 'global', repos: [] })
    expect([bad.status, bad.body.error?.code]).toEqual([422, 'invalid_workspace'])
    const nowhere = await h.user('/v1/roles', {
      id: 'helper-y',
      name: '帮手',
      kind: 'human',
      workspaces: ['ws/nowhere'],
    })
    expect(nowhere.body.error?.code).toBe('unknown_workspace')
    expect(nowhere.body.error?.message).toContain('raindown ws create')
  })

  test('角色和外部 bot 不能建：接口 403，网络入口没有这个工具，文件与提交都不变', async () => {
    const { h, repo, head, file } = await setup()
    const before = head()
    const body = { id: 'sneaky', name: '偷建', description: 'x', repos: [repo] }
    for (const token of [ROLE_TOKENS.aa, ROLE_TOKENS.fr]) {
      const r = await h.call('/v1/workspaces', token, { body })
      expect([r.status, r.body.error?.code]).toEqual([403, 'forbidden'])
    }
    const mcp = (method: string, params: unknown) =>
      h.call('/v1/mcp', ROLE_TOKENS.aa, {
        body: { jsonrpc: '2.0', id: 1, method, params },
        headers: { Accept: 'application/json, text/event-stream' },
      })
    const tools = await mcp('tools/list', {})
    expect(tools.status).toBe(200)
    expect(tools.text).toContain('"task_list"')
    expect(tools.text).not.toContain('ws_create')
    await mcp('tools/call', { name: 'ws_create', arguments: body })
    expect(existsSync(file('sneaky'))).toBe(false)
    expect(head()).toBe(before)
  })
})

describe('网页新建项目', () => {
  test('从项目列表进表单，建好后到该项目页并提示一次', async () => {
    const { h, repo, file } = await setup()
    const b = await browser(h)
    const list = await b.get('/ui/projects')
    expect(list.html).toContain('href="/ui/projects/new"')
    expect(list.html).not.toContain('data-empty="projects"')
    const form = await b.get('/ui/projects/new')
    expect(form.status).toBe(200)
    expect(form.html).toContain('<title>新建项目 · Raindown</title>')
    expect(form.html).toMatch(/value="product"[^>]*checked/)
    const made = await b.post('/ui/projects', {
      id: 'shop',
      name: '小店',
      description: '卖东西',
      kind: 'product',
      repos: `${repo}\r\n\r\n`,
    })
    expect(made.status).toBe(303)
    expect(made.location?.startsWith('/ui/projects/shop?result=')).toBe(true)
    expect(visibleText((await b.get(made.location as string)).html)).toContain('项目已建好')
    expect(readFileSync(file('shop'), 'utf8')).toContain(repo)
  })

  test('填错逐项说明并保留已填内容；重名写在标识下面', async () => {
    const { h, head } = await setup()
    const before = head()
    const b = await browser(h)
    const bad = await b.post('/ui/projects', {
      id: 'My Shop',
      name: '小店',
      description: '',
      kind: 'function',
      repos: 'work/shop\n/nope/nope',
    })
    expect(bad.status).toBe(422)
    for (const f of ['id', 'description', 'repos']) expect(fieldProblem(bad.html, f)).not.toBe('')
    expect(fieldProblem(bad.html, 'name')).toBe('')
    expect(fieldProblem(bad.html, 'repos')).toContain('/nope/nope')
    expect(bad.html).toContain('value="My Shop"')
    expect(bad.html).toContain('value="小店"')
    expect(bad.html).toContain('work/shop\n/nope/nope</textarea>')
    expect(bad.html).toMatch(/value="function"[^>]*checked/)
    const dup = await b.post('/ui/projects', {
      id: 'demo',
      name: '又一个',
      description: 'x',
      kind: 'function',
      repos: '',
    })
    expect(dup.status).toBe(409)
    expect(fieldProblem(dup.html, 'id')).toContain('已经用过')
    expect(head()).toBe(before)
  })

  test('没能记进历史：撤回了写没有生效；没撤干净的不能说没有建成', async () => {
    const { h } = await setup()
    const b = await browser(h)
    const config = raindownPaths(h.home).config
    const hook = join(config, '.git/hooks/pre-commit')
    const fields = { id: 'shop', name: '小店', description: '卖东西', kind: 'function', repos: '' }
    writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const undone = await b.post('/ui/projects', fields)
    expect(undone.status).toBeGreaterThanOrEqual(500)
    expect(undone.html).toContain('这次没有生效')
    expect(existsSync(join(config, 'workspaces/shop.yaml'))).toBe(false)
    writeFileSync(hook, '#!/bin/sh\necho "# 手改" >> workspaces/shop.yaml\nexit 1\n')
    const half = await b.post('/ui/projects', fields)
    expect(half.status).toBeGreaterThanOrEqual(500)
    expect(half.html).toContain('没能完整撤回')
    for (const no of ['没有建成', '没有生效']) expect(half.html).not.toContain(no)
    expect(existsSync(join(config, 'workspaces/shop.yaml'))).toBe(true)
  })

  test('跨站提交和没有会话的提交都不生效', async () => {
    const { h, head } = await setup()
    const before = head()
    const b = await browser(h)
    const fields = { id: 'evil', name: 'x', description: 'x', kind: 'function', repos: '' }
    const cross = await b.post('/ui/projects', fields, { origin: 'http://evil.example' })
    expect(cross.status).toBe(403)
    const anonymous = await b.post('/ui/projects', fields, { cookie: '' })
    expect(anonymous.status).not.toBe(303)
    expect(head()).toBe(before)
  })
})

describe('网页上用项目名称（add-project-names）', () => {
  test('建好后，项目列表、项目页、看板、任务与角色表单、任务页、数据源、日报入口都写名称；重名带标识，删掉后退回标识', async () => {
    const { h, home, repo, file } = await setup()
    const b = await browser(h)
    const create = (id: string, name: string) =>
      b.post('/ui/projects', { id, name, description: '说明', kind: 'product', repos: repo })
    // 名称里的标签要转义，不能变成网页内容。
    const NAME = '示例<b>商店</b>'
    const SHOWN = '示例&lt;b&gt;商店&lt;/b&gt;'
    expect((await create('shop', NAME)).status).toBe(303)
    const made = await b.post('/ui/tasks', {
      _key: 'web-names-1',
      workspace: 'ws/shop',
      goal: '写一份说明',
      deliverable: 'general',
    })
    expect(made.status).toBe(303)

    // 知识列表空着时不给筛选，放一条属于这个项目的。
    const internal = join(home, 'brain', 'internal')
    mkdirSync(internal, { recursive: true })
    writeFileSync(
      join(internal, 'shop-note.md'),
      '---\ntitle: 店铺笔记\nsummary: 记一笔\ntype: note\nworkspace: ws/shop\n---\n正文\n',
    )
    const brain = join(home, 'brain')
    const as = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid']
    execFileSync('git', ['-C', brain, 'add', '-A'])
    execFileSync('git', ['-C', brain, ...as, 'commit', '-qm', '放一条笔记'])

    const list = (await b.get('/ui/projects')).html
    expect(projectLink(list, 'shop')).toEqual([['/ui/projects/shop', SHOWN]])
    expect(projectLink(list, 'global')).toEqual([['/ui/projects/global', '全局']])
    // 标识不写在列表里，数量为 0 的也不写；标识在项目页的"详情"里。
    expect(visibleText(projectRow(list, 'global'))).not.toMatch(/标识|数据源/)
    expect((await b.get('/ui/projects/shop')).html).toMatch(
      /<details[^>]*data-section="details"[\s\S]*?<dt[^>]*>标识<\/dt>[\s\S]*?>shop</,
    )
    const project = (await b.get('/ui/projects/shop')).html
    expect(project).toContain(`<title>${SHOWN} · 项目 · Raindown</title>`)
    expect(project).toContain(`>${SHOWN}</h1>`)
    expect(crumbsOf(project)).toBe(`项目 › ${SHOWN}`)
    const pages = [
      '/ui/board?layout=list',
      '/ui/board?layout=projects',
      '/ui/tasks/new?workspace=ws%2Fshop',
      '/ui/roles/new/start',
      '/ui/projects/shop/sources/new',
      '/ui/knowledge/internal',
      '/ui/knowledge/new?tier=internal&type=decision',
      made.location as string,
    ]
    for (const path of pages) {
      const { status, html } = await b.get(path)
      // 侧栏本来就列着项目名，这里只看面包屑和正文。
      expect([
        path,
        status,
        (crumbsOf(html) + mainOf(html)).includes(SHOWN),
        html.includes(NAME),
      ]).toEqual([path, 200, true, false])
    }
    // 提交的值、网址仍是标识。
    expect((await b.get(pages[2] as string)).html).toMatch(/<option value="ws\/shop" selected/)

    writeFileSync(file('shop'), readFileSync(file('shop'), 'utf8').replace(NAME, '改名后'))
    const board = (await b.get('/ui/board?workspace=ws%2Fshop')).html
    expect(board).toMatch(
      /href="\/ui\/board\?workspace=ws%2Fshop" aria-current="true"[^>]*>改名后<\/a>/,
    )
    expect(board).toContain('data-workspace="ws/shop"')
    expect((await b.get('/ui/knowledge/internal')).html).toMatch(
      /<option value="ws\/shop"[^>]*>改名后<\/option>/,
    )
    expect((await b.get('/ui/tasks/new?workspace=ws%2Fshop')).html).toMatch(
      /<option value="ws\/shop" selected[^>]*>改名后<\/option>/,
    )
    writeFileSync(file('shop'), readFileSync(file('shop'), 'utf8').replace('改名后', NAME))
    expect((await create('shop-b', NAME)).status).toBe(303)
    const twice = (await b.get('/ui/projects')).html
    // 重名时列表和别处一样，名称后面带标识。
    for (const id of ['shop', 'shop-b']) {
      expect(projectLink(twice, id)).toEqual([[`/ui/projects/${id}`, `${SHOWN}（${id}）`]])
      expect((await b.get(`/ui/projects/${id}`)).html).toContain(`>${SHOWN}（${id}）</h1>`)
    }

    rmSync(file('shop-b'))
    writeFileSync(file('shop'), 'id: shop\n')
    const gone = await b.get(made.location as string)
    expect(mainOf(gone.html)).toMatch(
      /<span class="relative min-w-0[^>]*>(?:<span aria-hidden[^>]*>·<\/span>)?shop<\/span>/,
    )
  })

  test('还没有自己的项目：新建决策先选项目那一步链到新建页', async () => {
    const { h, home } = await setup()
    rmSync(join(raindownPaths(home).config, 'workspaces'), { recursive: true })
    const b = await browser(h)
    const r = await b.get('/ui/knowledge/new?tier=internal&type=decision')
    expect(visibleText(r.html)).toContain('你还没有建过项目')
    expect(r.html).toMatch(/<a [^>]*href="\/ui\/projects\/new"[^>]*>新建项目<\/a>/)
  })
})
