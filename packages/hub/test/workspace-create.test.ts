import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { type DataHub, dataHome, ROLE_TOKENS, startDataHub } from './data-fixtures.ts'
import { cleanRoots } from './roles-fixtures.ts'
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
    const html = await res.text()
    expect(webWordingProblems(html).map((p) => p.problem)).toEqual([])
    return { status: res.status, html, location: res.headers.get('location') }
  }
  return {
    get: async (path: string) =>
      read(await fetch(`${url}${path}`, { headers: { Cookie: cookie }, redirect: 'manual' })),
    post: async (
      path: string,
      fields: Record<string, string>,
      o: { origin?: string; cookie?: string } = {},
    ) => {
      const form = new FormData()
      for (const [k, v] of Object.entries(fields)) form.append(k, v)
      return read(
        await fetch(`${url}${path}`, {
          method: 'POST',
          headers: { Cookie: o.cookie ?? cookie, Origin: o.origin ?? url },
          body: form,
          redirect: 'manual',
        }),
      )
    },
  }
}

/** 某一项下面的红字。 */
const fieldProblem = (html: string, field: string) => {
  const from = html.slice(html.indexOf(`data-field="${field}"`))
  const next = from.indexOf('data-field="', 5)
  const part = next === -1 ? from : from.slice(0, next)
  return /<ul class="field-problems">([\s\S]*?)<\/ul>/.exec(part)?.[1] ?? ''
}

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
