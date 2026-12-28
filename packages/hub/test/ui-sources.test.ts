import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { localDate } from '@raindown/core'
import { triageRule } from './automation-fixtures.ts'
import { browserForms, type FillOptions, type FormFields } from './browser-form.ts'
import {
  type DataHub,
  dataHome,
  handEditSource,
  sampleRows,
  startDataHub,
  WS,
} from './data-fixtures.ts'
import { type ProbeTarget, portReleased, startTarget } from './probe-target.ts'
import { E2eClock } from './roles-e2e-fixtures.ts'
import { cleanRoots, writePrincipal } from './roles-fixtures.ts'
import { crumbsOf, currentOf, navOf } from './shell-html.ts'
import { tidyHtml } from './tidy-html.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/**
 * 项目列表、项目页、数据源页（add-observations-and-triage 第 9A 节；task-board-web "顶层导航""项目页与数据源页"）。
 * 全部在真实启动的中枢上走：真实登录码换会话、真实挂载的 `/ui`、真实的数据源服务、探测服务和采样文件。
 * 断言只比较状态码、计数、布尔值和页面上固定的文字；密钥明文只比较布尔值，不交给 expect。
 */

const roots: string[] = []
const hubs: DataHub[] = []
const targets: ProbeTarget[] = []
afterEach(async () => {
  for (const h of hubs.splice(0)) await h.stop()
  for (const t of targets.splice(0)) {
    await t.close()
    expect(await portReleased(t.port)).toBe(true)
  }
  cleanRoots(roots)
})

const PROJECT = '/ui/projects/demo'

async function hubAt(home: string, clock = new E2eClock()) {
  const h = await startDataHub(home, clock)
  hubs.push(h)
  return h
}

async function target(status = 200) {
  let code = status
  const t = await startTarget((_q, res) => {
    res.statusCode = code
    res.end('ok')
  })
  targets.push(t)
  return Object.assign(t, {
    status(n: number) {
      code = n
    },
  })
}

/** 网页会话：真实登录码换 cookie；GET 页面、以 multipart 表单 POST（缺省带同源 Origin）。每页都过可见文字守卫。 */
async function browser(h: DataHub) {
  const url = h.hub.url
  const code = await h.user('/v1/ui/login-code', {})
  expect(code.status).toBe(201)
  const login = await fetch(`${url}${code.body.data.login_path}`, { redirect: 'manual' })
  const value = /raindown_ui_session=([^;]+)/.exec(login.headers.get('set-cookie') ?? '')?.[1]
  if (!value) throw new Error('没有会话 cookie')
  const cookie = `raindown_ui_session=${value}`
  const checked = (html: string) => {
    expect(webWordingProblems(html).map((p) => p.problem)).toEqual([])
    return html
  }
  const get = async (path: string) => {
    const res = await fetch(`${url}${path}`, { headers: { Cookie: cookie }, redirect: 'manual' })
    const html = checked(tidyHtml(await res.text()))
    forms.see(path, html)
    return { status: res.status, html, cache: res.headers.get('cache-control') }
  }
  const forms = browserForms(get)
  return {
    cookie,
    get,
    async post(path: string, fields: FormFields, o: FillOptions & { origin?: string } = {}) {
      const form = await forms.fill(path, fields, o)
      const res = await fetch(`${url}${path}`, {
        method: 'POST',
        headers: { ...form.headers, Cookie: cookie, Origin: o.origin ?? url },
        body: form.body,
        redirect: 'manual',
      })
      return {
        status: res.status,
        html: checked(tidyHtml(await res.text())),
        location: res.headers.get('location'),
        cache: res.headers.get('cache-control'),
      }
    },
  }
}

/** 页面里某个表单的一次性随机值（按表单的 data-form 找）。 */
const onceOf = (html: string, form: string) => {
  const at = html.indexOf(`data-form="${form}"`)
  expect(at).toBeGreaterThan(-1)
  const v = /name="_once" value="([0-9a-f]+)"/.exec(html.slice(at))?.[1]
  if (!v) throw new Error(`表单 ${form} 没有一次性随机值`)
  return v
}

/** 数据源页标题上面的状态。 */
const stateOf = (html: string) => /<span data-state="(\w+)">/.exec(html)?.[1]
/** 某一项下面的红字（`id` 是输入框的 id）；没有问题时是空的。 */
const errorUnder = (html: string, id: string) =>
  visibleText(new RegExp(`<p id="${id}-error"[^>]*>([\\s\\S]*?)</p>`).exec(html)?.[1] ?? '').trim()
/** 折起来的外部内容都拿掉以后剩下的。 */
const withoutExternal = (html: string) =>
  html.replace(/<details [^>]*data-external=""[^>]*>[\s\S]*?<\/details>/g, '')

const titleOf = (html: string) => /<title>([^<]*)<\/title>/.exec(html)?.[1] ?? ''

/** 页面上显示的绝对时间（与页面同一个写法：本地年月日时分）。 */
const shownTime = (ms: number) => {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

async function probeSource(h: DataHub, t: ProbeTarget, id = 'demo-site', name = '官网健康检查') {
  await h.addSource(id, {
    name,
    workspace: WS,
    origin: 'internal',
    probe: { url: t.url('/healthz'), every_minutes: 5 },
    max_samples: 1000,
  })
}

async function pushSource(h: DataHub, id = 'feed', origin: 'internal' | 'external' = 'internal') {
  await h.addSource(id, { name: `推送 ${id}`, workspace: WS, origin })
}

describe('顶层导航', () => {
  test('每页导航都一样：看板、对话、项目（下面列出各项目）、知识、日报、bot 和角色', async () => {
    const h = await hubAt(await dataHome(roots))
    const b = await browser(h)
    const expected = [
      ['/ui/board', '看板'],
      ['/ui/inbox', '看板'],
      ['/ui/roles', 'bot 和角色'],
      ['/ui/knowledge', '知识'],
      ['/ui/projects', '项目'],
      ['/ui/tasks/new', '看板'],
      [PROJECT, 'demo'],
    ] as const
    for (const [path, current] of expected) {
      const page = await b.get(path)
      expect(page.status).toBe(200)
      const nav = navOf(page.html)
      expect(nav.map((n) => `${n.label} ${n.href}`)).toEqual([
        '看板 /ui/board',
        '对话 /ui/chats',
        '项目 /ui/projects',
        `demo ${PROJECT}`,
        'demo-other /ui/projects/demo-other',
        '知识 /ui/knowledge',
        '日报 /ui/reports',
        'bot 和角色 /ui/roles',
      ])
      expect(nav.filter((n) => n.current).map((n) => n.label)).toEqual([current])
      // 导航里不再有"新建任务"。
      expect(nav.some((n) => n.label === '新建任务')).toBe(false)
    }
    // 看板的顶部条与项目页各有一个"新建任务"按钮；项目页的按钮打开的表单已选好这个项目。
    const board = await b.get('/ui/board')
    expect(board.html).toMatch(/<a href="\/ui\/tasks\/new"[^>]*>新建任务<\/a>/)
    const project = await b.get(PROJECT)
    const href = /href="([^"]+)" data-action="new-task"/.exec(project.html)?.[1]
    expect(href).toBe(`/ui/tasks/new?workspace=${encodeURIComponent(WS)}`)
    const form = await b.get((href as string).replaceAll('&amp;', '&'))
    expect(form.status).toBe(200)
    expect(form.html).toMatch(new RegExp(`<option value="${WS}" selected="">`))
  })

  test('从导航进到数据源：项目 → 演示项目 → demo-site，地址、标题、面包屑与选中的导航项', async () => {
    const h = await hubAt(await dataHome(roots))
    const t = await target()
    await probeSource(h, t)
    const file = join(h.home, 'config', 'workspaces', 'demo.yaml')
    writeFileSync(file, readFileSync(file, 'utf8').replace('name: demo', 'name: 演示项目'))
    const b = await browser(h)
    const board = await b.get('/ui/board')
    const projects = navOf(board.html).find((n) => n.label === '项目')?.href as string
    expect(projects).toBe('/ui/projects')
    const list = await b.get(projects)
    const projectHref = /<li data-project="ws\/demo"[\s\S]*?<a href="([^"]+)"/.exec(list.html)?.[1]
    expect(projectHref).toBe(PROJECT)
    const project = await b.get(projectHref as string)
    expect(crumbsOf(project.html)).toBe('项目 › 演示项目')
    const sourceHref = /<li data-source="demo-site"[\s\S]*?<a href="([^"]+)"/.exec(
      project.html,
    )?.[1]
    expect(sourceHref).toBe('/ui/sources/demo-site')
    const source = await b.get(sourceHref as string)
    expect(source.status).toBe(200)
    expect(titleOf(source.html)).toContain('官网健康检查')
    expect(crumbsOf(source.html)).toBe('项目 › 演示项目 › demo-site')
    expect(currentOf(source.html)).toEqual(['项目'])
  })
})

describe('项目页与数据源页', () => {
  test('监测中断的显示：停机 1 小时后启动、下一次探测之前，写"自 <最后一条的时间> 起没收到新数据"和"现在不知道好坏"，不写失败中；项目列表中断数是 1', async () => {
    const home = await dataHome(roots)
    const first = await hubAt(home)
    const t = await target()
    await probeSource(first, t)
    const probed = await first.user('/v1/sources/demo-site/probe', {})
    expect(probed.status).toBe(200)
    const lastAt = first.clock.now()
    await first.stop()
    hubs.splice(hubs.indexOf(first), 1)
    // 停机 1 小时：新中枢的时钟起步就晚 1 小时（推进时还没有任何定时器）。
    const clock = new E2eClock()
    await clock.advance(60 * 60_000)
    const h = await hubAt(home, clock)
    const requestsBefore = t.requests.length
    const b = await browser(h)
    const page = await b.get('/ui/sources/demo-site')
    expect(page.status).toBe(200)
    const text = visibleText(page.html).replace(/\s+/g, ' ')
    expect(stateOf(page.html)).toBe('interrupted')
    expect(text).toContain('监测中断')
    expect(text.replace(/\s+/g, '')).toContain(
      `自${shownTime(lastAt)}起没收到新数据`.replace(/\s+/g, ''),
    )
    expect(text).toContain('现在不知道好坏：不代表对方坏了，也不能当成正常。')
    expect(text).not.toContain('失败中')
    // 不推测原因：没有本机原因的句子，也不说 Raindown 停过。
    expect(page.html).not.toContain('data-local-reason')
    expect(text).not.toContain('停机')
    const list = await b.get('/ui/projects')
    expect(
      /<li data-project="ws\/demo"[\s\S]*?data-count="interrupted">(\d+)</.exec(list.html)?.[1],
    ).toBe('1')
    // 正向对照：确实还没到下一次探测，靶子没有被再访问。
    expect(t.requests.length).toBe(requestsBefore)
  })

  test('没读到数据源不写成没有：目录坏了时，列表、项目页、详情、上传和签发都写没读到，不引导新建；还没建目录照常写没有', async () => {
    const h = await hubAt(await dataHome(roots))
    const b = await browser(h)
    const dir = join(h.home, 'config', 'sources')
    rmSync(dir, { recursive: true, force: true })
    expect((await b.get(PROJECT)).html).toContain('data-empty="sources"')
    expect((await b.get('/ui/projects')).html).not.toContain('data-unread')
    await pushSource(h)
    const old = (await b.get('/ui/sources/feed')).html
    renameSync(dir, `${dir}-kept`)
    writeFileSync(dir, '不是文件夹')
    const list = await b.get('/ui/projects')
    expect(list.status).toBe(200)
    expect(list.html).toContain('data-unread="sources"')
    expect(list.html).toContain('data-project="ws/demo"')
    expect(list.html).not.toContain('data-count="sources"')
    const project = await b.get(PROJECT)
    expect(project.status).toBe(200)
    expect(visibleText(project.html)).toContain('这次没读到数据源')
    expect(project.html).toContain('data-section="waiting"')
    expect(project.html).not.toContain('data-empty="sources"')
    expect(project.html).not.toContain('data-action="new-source"')
    const answers = [
      await b.get('/ui/sources/feed'),
      await b.post('/ui/sources/feed/upload', {
        _once: onceOf(old, 'upload'),
        lines: '{"status":"ok"}',
      }),
      await b.post('/ui/sources/feed/keys', { _once: onceOf(old, 'issue-key') }),
      await b.post('/ui/sources/feed/remove', {}),
    ]
    for (const r of answers) {
      expect(r.status).toBe(503)
      expect(r.html).toContain('data-error-code="sources_unreadable"')
      expect(visibleText(r.html)).not.toContain('没有这个数据源')
    }
    // 修好后照常。
    rmSync(dir)
    renameSync(`${dir}-kept`, dir)
    expect((await b.get('/ui/sources/feed')).status).toBe(200)
    // 只有一份设置写错：项目页列出它，不说还没有数据源。
    writeFileSync(join(dir, 'feed.yaml'), 'name: 1\n')
    const broken = await b.get(PROJECT)
    expect(broken.html).toContain('data-broken-sources')
    expect(broken.html).not.toContain('data-empty="sources"')
  })

  test('三种状态分清：对方出错写失败中、我们这边没测成写本机原因、很久没数据只写事实', async () => {
    const h = await hubAt(await dataHome(roots))
    const t = await target(500)
    await probeSource(h, t)
    // 对方回 500：失败中。
    expect((await h.user('/v1/sources/demo-site/probe', {})).status).toBe(200)
    const b = await browser(h)
    const failing = await b.get('/ui/sources/demo-site')
    expect(stateOf(failing.html)).toBe('failing')
    expect(visibleText(failing.html)).toContain('对方回了 500')
    // 改成要密钥但密钥库里没有：没测成，写本机原因，并说明不代表对方出了问题。
    await h.user('/v1/sources/demo-site', {
      name: '官网健康检查',
      workspace: WS,
      origin: 'internal',
      max_samples: 1000,
      probe: {
        url: `http://127.0.0.1:${t.port}/healthz`,
        every_minutes: 5,
        authorization: 'secret://ops/none',
      },
    })
    expect((await h.user('/v1/sources/demo-site/probe', {})).status).toBe(200)
    const local = await b.get('/ui/sources/demo-site')
    expect(stateOf(local.html)).toBe('interrupted')
    expect(local.html).toContain('data-local-reason="secret_missing"')
    const text = visibleText(local.html)
    expect(text).toContain('取不到登记的密钥')
    expect(text).toContain('不代表对方出了问题')
    expect(text).not.toContain('失败中')
  })

  test('被引用的数据源不能删：写明被哪个角色的规则用着，数据源还在；去掉规则后能删，写明已存数据满保留天数后清掉', async () => {
    const home = await dataHome(roots)
    const h = await hubAt(home)
    await pushSource(h, 'demo-site')
    writePrincipal(home, 'triage-bot', {
      kind: 'automated',
      can: ['task_create'],
      automation: [triageRule({ when: { on: 'data', source: 'demo-site' } })],
    })
    const b = await browser(h)
    const page = await b.get('/ui/sources/demo-site')
    expect(page.html).toMatch(
      /data-section="used-by"[\s\S]*?<a href="\/ui\/roles\/triage-bot"[\s\S]*?规则 site-down/,
    )
    const refused = await b.post('/ui/sources/demo-site/remove', {})
    expect(refused.status).toBe(409)
    expect(refused.html).toContain('data-error-code="source_in_use"')
    expect(visibleText(refused.html)).toContain(
      '这次没有删除：角色 triage-bot 的自动化规则还在用这个数据源。请先到该角色页去掉相关规则，再回来删除。',
    )
    expect((await h.user('/v1/sources/demo-site')).status).toBe(200)
    // 去掉规则（正向对照）：删除成功，回到项目页说明保留期。
    writePrincipal(home, 'triage-bot', { kind: 'automated', can: ['task_create'] })
    const removed = await b.post('/ui/sources/demo-site/remove', {})
    expect(removed.status).toBe(303)
    expect(removed.location?.startsWith(`${PROJECT}?result=`)).toBe(true)
    const back = await b.get(removed.location as string)
    expect(visibleText(back.html)).toContain('数据源 demo-site 已删除')
    expect(visibleText(back.html)).toContain('每条在收到满 7 天后自动清掉')
    expect((await h.user('/v1/sources/demo-site')).status).toBe(404)
  })

  test('空状态都有下一步：没有数据源、没有数据、没有待批建议、没有日报', async () => {
    const h = await hubAt(await dataHome(roots))
    const b = await browser(h)
    const empty = await b.get('/ui/projects/demo-other')
    expect(empty.html).toContain('data-empty="sources"')
    expect(empty.html).toContain('data-action="new-source"')
    expect(empty.html).toContain('data-empty="waiting"')
    await pushSource(h)
    const source = await b.get('/ui/sources/feed')
    expect(source.html).toContain('data-empty="data"')
    expect(visibleText(source.html)).toContain('可以在下面上传一批')
    expect((await b.get('/ui/projects/nope')).status).toBe(404)
    expect((await b.get('/ui/sources/nope')).status).toBe(404)
  })

  test('新建数据源：从项目页进表单，被拒时保留已填内容并在字段旁说明，改好后建成并跳到数据源页', async () => {
    const h = await hubAt(await dataHome(roots))
    const b = await browser(h)
    const form = await b.get(`${PROJECT}/sources/new`)
    expect(form.status).toBe(200)
    expect(crumbsOf(form.html)).toBe('项目 › demo › 新建数据源')
    const fields = {
      id: 'site',
      name: '官网',
      origin: 'internal',
      kind: 'probe',
      url: 'https://example.com/healthz',
      every_minutes: '5',
      retention_days: '1',
      max_samples: '10000',
      authorization: '',
      expect_status: '',
      expect_text: '',
      expect_every_minutes: '',
    }
    const bad = await b.post(`${PROJECT}/sources`, fields)
    expect(bad.status).toBe(422)
    expect(bad.html).toContain('value="官网"')
    expect(errorUnder(bad.html, 's-days')).not.toBe('')
    expect(errorUnder(bad.html, 's-max')).toBe('')
    expect((await h.user('/v1/sources/site')).status).toBe(404)
    const good = await b.post(`${PROJECT}/sources`, { ...fields, retention_days: '7' })
    expect(good.status).toBe(303)
    expect(good.location?.startsWith('/ui/sources/site?result=')).toBe(true)
    const shown = await h.user('/v1/sources/site')
    expect(shown.body.data.source.workspace).toBe(WS)
    expect(shown.body.data.source.probe.every_minutes).toBe(5)
  })

  test('修改：项目和来源只读，整份覆盖、后写的为准；保存按钮上方写明别处的改动会被覆盖', async () => {
    const h = await hubAt(await dataHome(roots))
    await pushSource(h)
    const b = await browser(h)
    const page = await b.get('/ui/sources/feed')
    const editForm = page.html.slice(page.html.indexOf('data-form="source-edit"'))
    expect(editForm).not.toContain('name="workspace"')
    expect(editForm).not.toContain('name="origin"')
    expect(page.html).toMatch(
      /data-overwrite-note[^>]*>[\s\S]*?那些改动会被覆盖[\s\S]*?保存设置\s*<\/button>/,
    )
    // 别处（接口）先改了保留天数。
    await h.user('/v1/sources/feed', {
      name: '推送 feed',
      workspace: WS,
      origin: 'internal',
      retention_days: 30,
    })
    const saved = await b.post('/ui/sources/feed', {
      name: '新名字',
      kind: 'push',
      retention_days: '7',
      max_samples: '10000',
      expect_every_minutes: '',
      url: '',
      every_minutes: '5',
      authorization: '',
      expect_status: '',
      expect_text: '',
    })
    expect(saved.status).toBe(303)
    const now = await h.user('/v1/sources/feed')
    expect(now.body.data.source.name).toBe('新名字')
    expect(now.body.data.source.retention_days).toBe(7)
    expect(now.body.data.source.origin).toBe('internal')
  })
})

describe('数据源页的写入口', () => {
  test('接入密钥：明文只在签发后那一页出现一次、不缓存；同一张表单再交不再签发；刷新数据源页不再显示', async () => {
    const h = await hubAt(await dataHome(roots))
    await pushSource(h)
    const b = await browser(h)
    const page = await b.get('/ui/sources/feed')
    const once = onceOf(page.html, 'issue-key')
    const issued = await b.post('/ui/sources/feed/keys', { _once: once, note: '给日志系统' })
    expect(issued.status).toBe(200)
    expect(issued.cache).toBe('no-store')
    const secret = /<details [^>]*data-secret=""[^>]*>[\s\S]*?<pre [^>]*>([^<]+)<\/pre>/.exec(
      issued.html,
    )?.[1]
    expect(secret?.startsWith('fhk_')).toBe(true)
    const keys = (await h.user('/v1/sources/feed')).body.data.keys
    expect(keys.length).toBe(1)
    // 签发页写明的密钥编号就是刚签发的那把（再交的那页也一样）。
    expect(issued.location).toBeNull()
    expect(h.logs.some((l) => l.includes(secret as string))).toBe(false)
    expect(issued.html.includes(`data-issued-key="${keys[0].id}"`)).toBe(true)
    expect(issued.html).toMatch(new RegExp(`密钥编号</dt><dd[^>]*><code[^>]*>${keys[0].id}</code>`))
    // 同一个随机值再交（刷新、后退重发）：不再签发，也不再显示明文。
    const again = await b.post('/ui/sources/feed/keys', { _once: once, note: '给日志系统' })
    expect(again.status).toBe(200)
    expect(again.html.includes(secret as string)).toBe(false)
    expect(again.html).not.toContain('data-secret')
    expect(again.html).toContain(`data-issued-key="${keys[0].id}"`)
    expect((await h.user('/v1/sources/feed')).body.data.keys.length).toBe(1)
    const refreshed = await b.get('/ui/sources/feed')
    expect(refreshed.html.includes(secret as string)).toBe(false)
    expect(refreshed.html).toContain(`data-key="${keys[0].id}" data-state="active"`)
    // 表单过期（随机值不认识）：409，不签发。
    const stale = await b.post('/ui/sources/feed/keys', { _once: 'ab'.repeat(16) })
    expect(stale.status).toBe(409)
    expect((await h.user('/v1/sources/feed')).body.data.keys.length).toBe(1)
  })

  test('撤销接入密钥：删掉了文件时只说已撤销；文件没能删掉时列出文件请他自己删', async () => {
    const h = await hubAt(await dataHome(roots))
    await pushSource(h)
    const first = await h.issueKey('feed')
    const second = await h.issueKey('feed')
    const b = await browser(h)
    const ok = await b.post(`/ui/sources/feed/keys/${first.id}/revoke`, {})
    expect(ok.status).toBe(303)
    const okPage = await b.get(ok.location as string)
    expect(visibleText(okPage.html)).toContain(`接入密钥 ${first.id} 已撤销`)
    expect(okPage.html).not.toContain('data-files-left')
    expect(existsSync(first.file)).toBe(false)
    // 让凭据目录不能删文件：撤销照样生效，页面列出没删掉的文件。
    const dir = dirname(second.file)
    chmodSync(dir, 0o500)
    try {
      const left = await b.post(`/ui/sources/feed/keys/${second.id}/revoke`, {})
      expect(left.status).toBe(303)
      const leftPage = await b.get(left.location as string)
      expect(leftPage.html).toContain('data-files-left')
      expect(leftPage.html).toContain(second.file)
      expect(visibleText(leftPage.html)).toContain('请你自己把文件删掉')
    } finally {
      chmodSync(dir, 0o700)
    }
    const keys = (await h.user('/v1/sources/feed')).body.data.keys as {
      revoked_at: string | null
    }[]
    expect(keys.every((k) => k.revoked_at !== null)).toBe(true)
    expect(keys.length).toBe(2)
    expect(
      (await h.call('/v1/data/feed', second.secret, { body: { samples: [{ status: 'ok' }] } }))
        .status,
    ).toBe(401)
    // 别的数据源的密钥编号：不属于这个数据源，404。
    expect(
      (await b.post('/ui/sources/feed/keys/tok_000000000000/revoke', {}, { handmade: true }))
        .status,
    ).toBe(404)
  })

  test('上传：每行一条，整批收下；同一张表单再交不重复收；有一行不对整批不收、保留内容并写明第几行', async () => {
    const h = await hubAt(await dataHome(roots))
    await pushSource(h)
    const b = await browser(h)
    const page = await b.get('/ui/sources/feed')
    const once = onceOf(page.html, 'upload')
    const lines = [
      '{"subject":"home","status":"ok","value":120}',
      '',
      '{"status":"fail","text":"慢"}',
    ].join('\n')
    const before = await sampleRows(h.home)
    const sent = await b.post('/ui/sources/feed/upload', { _once: once, lines })
    expect(sent.status).toBe(303)
    const shown = await b.get(sent.location as string)
    expect(visibleText(shown.html)).toContain('已收下 2 条数据')
    expect(await sampleRows(h.home)).toBe(before + 2)
    const again = await b.post('/ui/sources/feed/upload', { _once: once, lines })
    expect(again.status).toBe(303)
    expect(visibleText((await b.get(again.location as string)).html)).toContain(
      '刚才已经上传过了，这次没有重复操作',
    )
    expect(await sampleRows(h.home)).toBe(before + 2)
    // 第二行不是 JSON、第三条状态不对：整批不收，写行号与条号，不回显内容。
    const fresh = onceOf((await b.get('/ui/sources/feed')).html, 'upload')
    const broken = await b.post('/ui/sources/feed/upload', {
      _once: fresh,
      lines: '{"status":"ok"}\n{not json\n',
    })
    expect(broken.status).toBe(422)
    expect(visibleText(broken.html)).toContain('第 2 行不是一条完整的 JSON')
    expect(broken.html.includes('{not json')).toBe(true)
    const wrong = await b.post('/ui/sources/feed/upload', {
      _once: fresh,
      lines: '{"status":"ok"}\n{"status":"bad"}',
    })
    expect(wrong.status).toBe(422)
    expect(visibleText(wrong.html)).toContain('第 2 条：状态只能是 ok 或 fail')
    expect(await sampleRows(h.home)).toBe(before + 2)
    // 改好后用同一张表单再交：收下一次。
    const fixed = await b.post('/ui/sources/feed/upload', {
      _once: fresh,
      lines: '{"status":"ok"}',
    })
    expect(fixed.status).toBe(303)
    expect(await sampleRows(h.home)).toBe(before + 3)
  })

  test('再探一次：探一次写一条手动采样；同一张表单再交不再探；正在探时另一张表单不另探；推送的数据源不能探', async () => {
    const h = await hubAt(await dataHome(roots))
    const t = await target()
    await probeSource(h, t)
    await pushSource(h)
    const b = await browser(h)
    const page = await b.get('/ui/sources/demo-site')
    const once = onceOf(page.html, 'probe')
    const done = await b.post('/ui/sources/demo-site/probe', { _once: once })
    expect(done.status).toBe(303)
    expect(t.requests.length).toBe(1)
    const result = await b.get(done.location as string)
    expect(visibleText(result.html)).toContain('探了一次，正常')
    expect(result.html).toContain('手动再探')
    const again = await b.post('/ui/sources/demo-site/probe', { _once: once })
    expect(again.status).toBe(303)
    expect(t.requests.length).toBe(1)
    // 正在探：靶子挂起；同一张表单 202，另一张表单 409，都不另探。
    t.hold()
    const a = onceOf((await b.get('/ui/sources/demo-site')).html, 'probe')
    const other = onceOf((await b.get('/ui/sources/demo-site')).html, 'probe')
    const running = b.post('/ui/sources/demo-site/probe', { _once: a })
    await t.waitRequests(2)
    const same = await b.post('/ui/sources/demo-site/probe', { _once: a })
    expect(same.status).toBe(202)
    const second = await b.post('/ui/sources/demo-site/probe', { _once: other })
    expect(second.status).toBe(409)
    expect(visibleText(second.html)).toContain('正在探测，这次没有重复探测')
    t.release()
    expect((await running).status).toBe(303)
    expect(t.requests.length).toBe(2)
    // 推送的数据源：没有按钮，硬交也只说明没法探。
    const push = await b.get('/ui/sources/feed')
    expect(push.html).not.toContain('data-form="probe"')
    const pushOnce = onceOf(push.html, 'upload')
    const refused = await b.post('/ui/sources/feed/probe', { _once: pushOnce }, { handmade: true })
    expect(refused.status).toBe(409)
  })

  test('对象名只在有效采样里显示；外部数据源的原文折叠并标"外部内容"', async () => {
    const home = await dataHome(roots)
    const h = await hubAt(home)
    await pushSource(h, 'news', 'external')
    const mark = ['obj', 'mark', 'x1'].join('-')
    const put = await h.user('/v1/data/news', {
      samples: [{ subject: mark, status: 'fail', text: '外部写的话' }],
    })
    expect(put.status).toBe(200)
    const b = await browser(h)
    const page = await b.get('/ui/sources/news')
    expect(stateOf(page.html)).toBe('failing')
    // 对象名只出现在标了"外部内容"的折叠区里。
    const outside = withoutExternal(page.html)
    expect(page.html.includes(mark)).toBe(true)
    expect(outside.includes(mark)).toBe(false)
    expect(page.html).toMatch(/外部内容：对象名<\/summary>/)
    expect(page.html).toMatch(/外部内容：原文<\/summary>/)
    // 手改来源：旧采样不再算数，对象名不再显示。
    handEditSource(home, 'news', { name: '推送 news', workspace: WS, origin: 'internal' })
    const after = await b.get('/ui/sources/news')
    expect(after.html.includes(mark)).toBe(false)
    expect(after.html.includes('data-empty="data"')).toBe(true)
    handEditSource(home, 'news', { name: '推送 news', workspace: WS, origin: 'external' })
    await h.clock.advance(7 * 86400000)
    const expired = await (await browser(h)).get('/ui/sources/news')
    expect(expired.html.includes(mark)).toBe(false)
    expect(stateOf(expired.html)).toBe('no_data')
  })

  test('每个新表单的跨站提交都被拒，什么也没变；同源的正向对照成功', async () => {
    const home = await dataHome(roots)
    const h = await hubAt(home)
    const t = await target()
    await probeSource(h, t)
    await pushSource(h)
    const key = await h.issueKey('feed')
    const b = await browser(h)
    const evil = 'http://evil.example'
    const probeOnce = onceOf((await b.get('/ui/sources/demo-site')).html, 'probe')
    const feedPage = (await b.get('/ui/sources/feed')).html
    const uploadOnce = onceOf(feedPage, 'upload')
    const issueOnce = onceOf(feedPage, 'issue-key')
    const newSource = {
      id: 'made',
      name: '跨站',
      origin: 'internal',
      kind: 'push',
      retention_days: '7',
      max_samples: '10000',
    }
    const edit = { name: '跨站改名', kind: 'push', retention_days: '7', max_samples: '10000' }
    const forms: [string, Record<string, string>][] = [
      [`${PROJECT}/sources`, newSource],
      ['/ui/sources/feed', edit],
      ['/ui/sources/demo-site/probe', { _once: probeOnce }],
      ['/ui/sources/feed/upload', { _once: uploadOnce, lines: '{"status":"ok"}' }],
      ['/ui/sources/feed/keys', { _once: issueOnce }],
      [`/ui/sources/feed/keys/${key.id}/revoke`, {}],
      ['/ui/sources/demo-site/remove', {}],
    ]
    const snapshot = async () =>
      JSON.stringify({
        rows: await sampleRows(h.home),
        probes: t.requests.length,
        feed: (await h.user('/v1/sources/feed')).body.data,
        site: (await h.user('/v1/sources/demo-site')).status,
        made: (await h.user('/v1/sources/made')).status,
      })
    const before = await snapshot()
    for (const [path, fields] of forms) {
      const r = await b.post(path, fields, { origin: evil })
      expect([path, r.status]).toEqual([path, 403])
      expect(r.html).toContain('data-error-code="origin_denied"')
    }
    expect((await snapshot()) === before).toBe(true)
    // 正向对照：同样的表单同源提交，都生效（删除放最后）。
    const okStatus = new Map<string, number>()
    for (const [path, fields] of forms) okStatus.set(path, (await b.post(path, fields)).status)
    expect([...okStatus.values()]).toEqual([303, 303, 303, 303, 200, 303, 303])
    expect((await h.user('/v1/sources/made')).status).toBe(200)
    expect((await h.user('/v1/sources/demo-site')).status).toBe(404)
    expect(t.requests.length).toBe(1)
  })
})

describe('可见文字守卫', () => {
  test('含禁用词的页面会被守卫拦下，并写明怎么改', () => {
    for (const word of [
      'origin',
      'subject',
      'provenance',
      'readonly',
      'automation',
      'fingerprint',
    ]) {
      const problems = webWordingProblems(`<p>这里写了 ${word} 这个词</p>`)
      expect([word, problems.length]).toEqual([word, 1])
    }
    // 代码块与属性里的不算（数据源页的结果码在属性上）。
    expect(webWordingProblems('<p data-x="origin">来源</p><pre>origin</pre>')).toEqual([])
  })
})

describe('日报页（task-board-web "日报页与建议页"）', () => {
  /** 本地日期（与日报同一个写法）。 */
  const dayOf = (ms: number) => {
    const d = new Date(ms)
    const p = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  }
  const shift = (date: string, days: number) => {
    const [y, m, d] = date.split('-').map(Number) as [number, number, number]
    return dayOf(new Date(y, m - 1, d + days).getTime())
  }
  /**
   * 推到第二天 08:31，并等前一天的日报入账：08:30 的定时器只是开始算（异步），推进时钟返回时还不一定写完，
   * 所以等"那一天的日报已入账"这件事本身，而不是等一段时间。
   */
  const nextMorning = async (h: DataHub) => {
    const now = h.clock.now()
    const d = new Date(now)
    const target = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 8, 31).getTime()
    await h.clock.advance(target - now)
    const date = dayOf(now)
    const deadline = Date.now() + 10_000
    for (;;) {
      const r = await h.user(`/v1/reports/daily?date=${date}`)
      if (r.status === 200 && r.body.data?.stored === true) return
      if (Date.now() > deadline) throw new Error(`等 ${date} 的日报入账超时`)
      await Bun.sleep(5)
    }
  }

  test('从项目列表的"日报"进到前一天的日报：按项目分节、有前一天后一天、全部正常写规格那句话；项目页有最近 7 天', async () => {
    const h = await hubAt(await dataHome(roots))
    await pushSource(h)
    // 装好那天的采样文件建于当天零点之后，那一天资料不足；看第二天（整天都有采样文件）。
    await nextMorning(h)
    const put = await h.user('/v1/data/feed', {
      samples: [
        { status: 'ok', value: 1 },
        { status: 'ok', value: 2 },
      ],
    })
    expect(put.status).toBe(200)
    const day = dayOf(h.clock.now())
    const b = await browser(h)

    // 已有装好那天的一份（资料不足）；今天的日报页现算到此刻。
    // 导航里的"日报"打开最近的一份。
    const latest = await fetch(`${h.hub.url}/ui/reports`, {
      headers: { Cookie: b.cookie },
      redirect: 'manual',
    })
    expect(latest.headers.get('location')).toBe(`/ui/reports/${shift(day, -1)}`)
    const live = await b.get(`/ui/reports/${day}`)
    expect(live.status).toBe(200)
    expect(visibleText(live.html)).toContain(`${day} 日报（今天到现在）`)
    expect(live.html).not.toContain('data-day="next"')

    await nextMorning(h)
    const list = await b.get('/ui/projects')
    // 从列表上的入口真的点进去：新的一份入账后，打开的就是新的那天。
    const entry = /<a href="([^"]+)"[^>]*aria-label="日报"/.exec(list.html)?.[1]
    expect(entry).toBe('/ui/reports')
    const opened = await fetch(`${h.hub.url}${entry}`, {
      headers: { Cookie: b.cookie },
      redirect: 'manual',
    })
    const newest = opened.headers.get('location')
    expect(newest).toBe(`/ui/reports/${day}`)
    const report = await b.get(newest as string)
    expect(report.status).toBe(200)
    expect(titleOf(report.html)).toBe(`${day} 日报 · Raindown`)
    expect(crumbsOf(report.html)).toBe(`日报 › ${day}`)
    expect(currentOf(report.html)).toEqual(['日报'])
    expect(report.html).toContain(`href="/ui/reports/${shift(day, -1)}" data-day="prev"`)
    expect(report.html).toContain(`href="/ui/reports/${shift(day, 1)}" data-day="next"`)
    expect(report.html).toContain('data-all-clear="true"')
    expect(visibleText(report.html).replace(/\s+/g, ' ')).toContain(
      `${day} 日报 一切正常：监测了 1 个数据源共 2 次，都正常；自动化没有开任务；没有在等你的事。`,
    )
    // 按项目分节：ws/demo 一节，锚点给项目页用；数据源行链接到数据源页。
    expect(report.html).toMatch(/<section id="project-demo"[^>]* data-project="ws\/demo">/)
    expect(report.html).toMatch(/<a href="\/ui\/sources\/feed"[^>]*>推送 feed<\/a>/)
    expect(visibleText(report.html)).toContain('收到 2 条')
    // 项目页：最近 7 天日报里有这一天，链到这一节。
    expect((await b.get(PROJECT)).html).toContain(`href="/ui/reports/${day}#project-demo"`)
    // 装好之前的一天没有日报：写明并给出最近一份。
    const none = await b.get(`/ui/reports/${shift(day, -2)}`)
    expect(none.status).toBe(200)
    expect(none.html).toContain('data-empty="report"')
    expect(none.html).toContain(`href="/ui/reports/${day}"`)
    // 日期写错或不存在：404，写明怎么写。
    expect((await b.get('/ui/reports/2026-02-30')).status).toBe(404)
    expect((await b.get('/ui/reports/yesterday')).status).toBe(404)
    expect((await b.get('/ui/reports/1000-01-01')).html).toContain('/ui/reports/0999-12-31')
    const earliest = await b.get('/ui/reports/0000-01-01')
    expect(earliest.status).toBe(200)
    expect(earliest.html).not.toContain('data-day="prev"')
  })

  test('数据源写现在的名字、后面小字带标识；已删的只写标识；有失败次数的一行用失败颜色', async () => {
    const h = await hubAt(await dataHome(roots))
    await pushSource(h)
    await pushSource(h, 'gone')
    await nextMorning(h)
    const put = (id: string, statuses: string[]) =>
      h.user(`/v1/data/${id}`, { samples: statuses.map((status) => ({ status })) })
    expect((await put('feed', ['ok', 'fail'])).status).toBe(200)
    expect((await put('gone', ['ok'])).status).toBe(200)
    const day = dayOf(h.clock.now())
    const b = await browser(h)
    // 日报入账之后再改名、删除：页面上跟着写新名字；删掉的 gone 那一行只写标识。
    await nextMorning(h)
    expect(
      (
        await b.post('/ui/sources/feed', {
          name: '下单日志',
          kind: 'push',
          retention_days: '7',
          max_samples: '10000',
        })
      ).status,
    ).toBe(303)
    expect((await b.post('/ui/sources/gone/remove', {})).status).toBe(303)
    const report = await b.get(`/ui/reports/${day}`)
    expect(report.status).toBe(200)
    const row = (id: string) =>
      new RegExp(`<li data-source="${id}"[\\s\\S]*?</li>`).exec(report.html)?.[0] ?? ''
    const feed = row('feed')
    expect(feed).toMatch(/<a href="\/ui\/sources\/feed"[^>]*>下单日志<\/a>/)
    expect(visibleText(feed)).not.toContain('标识')
    expect(feed).toContain('data-state="failing"')
    expect(feed).toMatch(/text-destructive[^>]*>收到 2 条，其中 1 条是失败/)
    const gone = row('gone')
    expect(gone).toMatch(/<a href="\/ui\/sources\/gone"[^>]*>gone<\/a>/)
    expect(visibleText(gone).includes('标识')).toBe(false)
    expect(gone.includes('data-state="failing"')).toBe(false)
  })

  test('还没有日报：日报页写明还没有，项目页最近 7 天写明还没有', async () => {
    const h = await hubAt(await dataHome(roots))
    const b = await browser(h)
    const none = visibleText((await b.get('/ui/reports')).html)
    expect(none).toContain('还没有日报')
    expect(none).toContain('每天 08:30 生成前一天的日报。')
    expect((await b.get(PROJECT)).html).toContain('data-empty="reports"')
  })

  test('设置读不出来的数据源单列在各项目之外，写"没法知道这一天监测得怎样"；不是全部正常时列出要看一眼的事', async () => {
    const home = await dataHome(roots)
    const file = join(home, 'config', 'workspaces', 'demo.yaml')
    writeFileSync(file, readFileSync(file, 'utf8').replace('name: demo', 'name: 演示项目'))
    const h = await hubAt(home)
    await pushSource(h)
    await pushSource(h, 'broken')
    handEditSource(h.home, 'broken', { name: '坏了', workspace: WS, origin: 'internal', bogus: 1 })
    const day = dayOf(h.clock.now())
    await nextMorning(h)
    const b = await browser(h)
    const report = await b.get(`/ui/reports/${day}`)
    expect(report.status).toBe(200)
    expect(report.html).not.toContain('data-all-clear')
    // 全部提醒里这份日报的条目：开头的命令和地址换成按钮，其余正文不动。
    const inbox = await b.get('/ui/inbox')
    expect(inbox.html).toMatch(
      new RegExp(`<a [^>]*href="/ui/reports/${day}"[^>]*data-report-link="true"[^>]*>打开日报</a>`),
    )
    expect(inbox.html.includes('raindown report show')).toBe(false)
    expect(inbox.html).toContain(`>${day} 这一天有`)
    // 数据源后面写项目名称；推送和接口用的正文照旧写标识。
    expect(inbox.html).toContain('- feed（演示项目）：')
    const api = await h.user('/v1/inbox')
    expect(JSON.stringify(api.body)).toContain(`- feed（${WS}）：`)
    expect(report.html).toContain('data-reasons')
    const invalid = /<section [^>]*data-section="invalid-sources"[^>]*>([\s\S]*?)<\/section>/.exec(
      report.html,
    )
    expect(invalid).not.toBeNull()
    expect(visibleText(invalid?.[1] ?? '').replace(/\s+/g, '')).toContain(
      'broken设置有问题，读不出来，没法知道这一天监测得怎样；请先改好设置',
    )
    // 读不出来的不归任何项目。
    const project = /<section id="project-demo"[\s\S]*?<\/section>/.exec(report.html)?.[0] ?? ''
    expect(project.includes('broken')).toBe(false)
  })
})

describe('网页与服务的边界', () => {
  test('未选来源不能建，另一组填错不影响推送，外部不能探测', async () => {
    const h = await hubAt(await dataHome(roots))
    const b = await browser(h)
    const fields = {
      id: 'feed',
      name: '推送',
      kind: 'push',
      every_minutes: '错',
      expect_status: '错',
    }
    const path = `${PROJECT}/sources`
    expect((await b.post(path, fields)).status).toBe(422)
    expect(
      (
        await b.post(path, {
          ...fields,
          origin: 'external',
          kind: 'probe',
          url: 'https://example.org',
          every_minutes: '5',
          expect_status: '',
        })
      ).status,
    ).toBe(422)
    expect((await b.post(path, { ...fields, origin: 'external' })).status).toBe(303)
    expect((await h.user('/v1/sources/feed')).body.data.source.origin).toBe('external')
  })

  test('新建、修改被拒都不回显误填的密钥，设置摘要仍是已保存的值', async () => {
    const h = await hubAt(await dataHome(roots))
    const b = await browser(h)
    await pushSource(h)
    const mark = ['mistaken', 'private', 'value'].join('-')
    const fields = {
      name: '检查',
      kind: 'probe',
      url: 'https://example.org',
      every_minutes: '5',
      authorization: mark,
      retention_days: '30',
    }
    const add = await b.post(`${PROJECT}/sources`, { ...fields, id: 'site', origin: 'internal' })
    const edit = await b.post('/ui/sources/feed', fields)
    expect([add.status, edit.status]).toEqual([422, 422])
    expect([add, edit].some((r) => r.html.includes(mark))).toBe(false)
    expect(visibleText(edit.html).replace(/\s+/g, ' ')).toContain('保留 7 天')
    const valid = {
      ...fields,
      authorization: 'secret://ops/key',
      expect_text: '  ',
      expect_every_minutes: '错',
      writers: 'fr',
    }
    expect((await b.post('/ui/sources/feed', valid)).status).toBe(303)
    expect((await h.user('/v1/sources/feed')).body.data.source.probe.expect_text === '  ').toBe(
      true,
    )
  })

  test('上传按收数据口限制总字节、条数和每条原文，超限整批拒绝', async () => {
    const h = await hubAt(await dataHome(roots))
    await pushSource(h)
    const b = await browser(h)
    const path = '/ui/sources/feed'
    const once = onceOf((await b.get(path)).html, 'upload')
    const send = (lines: string) => b.post(`${path}/upload`, { _once: once, lines })
    const row = JSON.stringify({ text: 'x'.repeat(4096) })
    const unknown = await send('{"unexpected":1}')
    expect(unknown.status).toBe(422)
    expect(visibleText(unknown.html).includes('unexpected')).toBe(false)
    expect((await send(Array(101).fill('{"value":1}').join('\n'))).status).toBe(422)
    expect((await send(JSON.stringify({ text: 'x'.repeat(4097) }))).status).toBe(422)
    expect((await send(Array(64).fill(row).join('\n'))).status).toBe(413)
    expect(await sampleRows(h.home)).toBe(0)
    expect((await send([row, ...Array(99).fill('{"value":1}')].join('\n'))).status).toBe(303)
    expect(await sampleRows(h.home)).toBe(100)
  })

  test('接入密钥登记失败不留下可用密钥，提示对应的按钮', async () => {
    const h = await hubAt(await dataHome(roots))
    await pushSource(h)
    const b = await browser(h)
    const path = '/ui/sources/feed'
    const once = onceOf((await b.get(path)).html, 'issue-key')
    const dir = dirname((await h.issueKey('feed')).file)
    chmodSync(dirname(dir), 0o500)
    try {
      const res = await b.post(`${path}/keys`, { _once: once })
      expect(res.status).toBeGreaterThanOrEqual(400)
      expect(res.html.includes('fhk_')).toBe(false)
      expect((await h.user('/v1/sources/feed')).body.data.keys.length).toBe(1)
      expect(visibleText(res.html).includes('签发一份凭据')).toBe(false)
    } finally {
      chmodSync(dirname(dir), 0o700)
    }
  })

  test('外部原文、附加项转义并去掉控制符，上传出错的原文也保持折叠', async () => {
    const h = await hubAt(await dataHome(roots))
    await pushSource(h, 'news', 'external')
    const b = await browser(h)
    const path = '/ui/sources/news'
    const mark = ['news', 'sample'].join('-')
    await h.user('/v1/data/news', {
      samples: [{ text: `${mark}\u202e<tag>`, fields: { item: `${mark}\u202e` }, status: 'ok' }],
    })
    const page = (await b.get(path)).html
    expect(stateOf(page)).toBe('ok')
    expect(page.includes(`${mark}&lt;tag&gt;`) && !page.includes('\u202e')).toBe(true)
    const bad = await b.post(`${path}/upload`, { _once: onceOf(page, 'upload'), lines: mark })
    expect(bad.status).toBe(422)
    expect(withoutExternal(bad.html).includes(mark)).toBe(false)
  })
})

test('来源换了以后旧页不能把外部数据上传为内部，也不能给另一个来源签发密钥', async () => {
  const h = await hubAt(await dataHome(roots))
  await pushSource(h, 'news', 'external')
  const b = await browser(h)
  const path = '/ui/sources/news'
  const old = (await b.get(path)).html
  handEditSource(h.home, 'news', { name: '内部', workspace: WS, origin: 'internal' })
  expect(
    (await b.post(`${path}/upload`, { _once: onceOf(old, 'upload'), lines: '{"status":"ok"}' }))
      .status,
  ).toBe(409)
  expect((await b.post(`${path}/keys`, { _once: onceOf(old, 'issue-key') })).status).toBe(409)
  expect(await sampleRows(h.home)).toBe(0)
  expect((await h.user('/v1/sources/news')).body.data.keys.length).toBe(0)
})

test('设置损坏时删除数据源，仍要提示没删掉的密钥文件', async () => {
  const h = await hubAt(await dataHome(roots))
  await pushSource(h)
  const b = await browser(h)
  const key = await h.issueKey('feed')
  handEditSource(h.home, 'feed', { name: '坏了' })
  const dir = dirname(key.file)
  chmodSync(dir, 0o500)
  try {
    const r = await b.post('/ui/sources/feed/remove', {})
    expect(r.status).toBe(303)
    const html = (await b.get(r.location as string)).html
    expect(html.includes('data-files-left') && html.includes(key.file)).toBe(true)
    expect(
      (await h.call('/v1/data/feed', key.secret, { body: { samples: [{ status: 'ok' }] } })).status,
    ).toBe(401)
  } finally {
    chmodSync(dir, 0o700)
  }
})

test('同一张表单在两个标签页同时提交，签发和上传都只生效一次', async () => {
  const h = await hubAt(await dataHome(roots))
  await pushSource(h)
  const b = await browser(h)
  const path = '/ui/sources/feed'
  const page = (await b.get(path)).html
  const issue = () => b.post(`${path}/keys`, { _once: onceOf(page, 'issue-key') })
  const upload = () =>
    b.post(`${path}/upload`, { _once: onceOf(page, 'upload'), lines: '{"value":1}' })
  expect(
    (await b.post(`${path}/keys`, { _once: onceOf(page, 'issue-key'), note: 'x'.repeat(201) }))
      .status,
  ).toBe(422)
  const results = await Promise.all([issue(), issue(), upload(), upload()])
  expect(results.filter((r) => r.html.includes('data-secret')).length).toBe(1)
  expect(results.every((r) => [200, 202, 303].includes(r.status))).toBe(true)
  expect((await h.user('/v1/sources/feed')).body.data.keys.length).toBe(1)
  expect(await sampleRows(h.home)).toBe(1)
  expect((await b.post(`${path}/upload`, { _once: '', lines: '{"value":1}' })).status).toBe(409)
  expect(await sampleRows(h.home)).toBe(1)
})

test('今天同一个源先探测再推送只计一个，没有应有次数不猜，目录读不出单独说明', async () => {
  const h = await hubAt(await dataHome(roots))
  const t = await target()
  await probeSource(h, t)
  expect((await h.user('/v1/sources/demo-site/probe', {})).status).toBe(200)
  expect(
    (await h.user('/v1/sources/demo-site', { name: '改推送', origin: 'internal', workspace: WS }))
      .status,
  ).toBe(200)
  expect((await h.user('/v1/data/demo-site', { samples: [{ status: 'ok' }] })).status).toBe(200)
  const b = await browser(h)
  const path = `/ui/reports/${localDate(new Date(h.clock.now()))}`
  const html = (await b.get(path)).html
  expect(html.match(/data-source="demo-site"/g)?.length).toBe(2)
  expect(html.includes('1 个数据源') && !html.includes('按间隔应有')).toBe(true)
  const dir = join(h.home, 'config', 'sources')
  chmodSync(dir, 0o000)
  try {
    const unavailable = (await b.get(path)).html
    expect(unavailable.includes('无法读取数据源目录') && !unavailable.includes('一切正常')).toBe(
      true,
    )
  } finally {
    chmodSync(dir, 0o700)
  }
})
