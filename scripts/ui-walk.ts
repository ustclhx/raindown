/**
 * 网页走查（redesign-web-ui D8 的检查 6）：起一套演示环境，用 Ego Lite 把每一页在手机、平板、桌面三种宽度、
 * 深浅两套颜色里各查一遍并截图。
 *
 *   bun scripts/ui-walk.ts                       全部页面
 *   bun scripts/ui-walk.ts board task-review     只走这几页（名字见 packages/hub/test/ 里的 ui-pages.ts 和 chat-pages.tsx）
 *   bun scripts/ui-walk.ts 知识                  只走导航里某一项的页面
 *   bun scripts/ui-walk.ts --serve               只起演示环境，自己打开看；一直开着，按 Ctrl+C 或结束进程才停
 *   bun scripts/ui-walk.ts --connect             只起接入 bot 用的真后端和一个示例 bot（/walk），自己点着走；停法同上
 *   bun scripts/ui-walk.ts --typing              在对话页边打字边等新回话，看字、光标、选中的文字、展开的卡片丢不丢
 *   … --one                                    电脑正忙时用：一次只开一个窗口，三种宽度挨个走
 *   … --out <目录>                               截图放哪儿，缺省 /tmp/rd-ui-shots/walk
 *
 * 改了组件或样式先运行 `bun run ui:build`。需要本机装好 Ego Lite 并已打开；数据在临时目录里，跑完就删。
 * 有问题时逐条列出，退出码 1。
 */
import { mkdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { CHAT_FAKE } from '../packages/hub/test/chat-fake.ts'
import { CHAT_PAGES, type ChatPageStop, chatWorld } from '../packages/hub/test/chat-pages.tsx'
import { PAGES, pageWorld, type UiPage } from '../packages/hub/test/ui-pages.ts'
import { connectWorld } from './ui-walk-connect.ts'

const WIDTHS = [390, 768, 1440] as const
const SCHEMES = ['light', 'dark'] as const
/** 在 Ego Lite 里跑的那一段。 */
const BROWSER_PART = join(import.meta.dir, 'ui-walk-browser.js')
const TYPING_PART = join(import.meta.dir, 'ui-walk-typing.js')
/** 对话各种少见的样子用假服务摆，另起一套环境；真服务的在 `PAGES` 里，名字以 `real-` 开头。 */
const ALL = [...PAGES, ...CHAT_PAGES]
const isChat = (p: UiPage | ChatPageStop): p is ChatPageStop =>
  (CHAT_PAGES as readonly unknown[]).includes(p)

interface Stop {
  name: string
  url: string
}
interface Finding {
  page: string
  where: string
  problem: string
}

function usage(message: string): never {
  console.error(message)
  process.exit(2)
}

function choose(words: string[]): (UiPage | ChatPageStop)[] {
  if (words.length === 0) return ALL
  return words.flatMap((w) => {
    const hit = ALL.filter((p) => p.name === w || p.section === w)
    if (hit.length === 0)
      usage(
        `没有叫 ${w} 的页面。可以写：${ALL.map((p) => p.name).join('、')}，或导航里的一项：${[...new Set(ALL.flatMap((p) => p.section ?? []))].join('、')}`,
      )
    return hit
  })
}

const freePort = () =>
  new Promise<number>((done, fail) => {
    const s = createServer()
    s.once('error', fail)
    s.listen(0, '127.0.0.1', () => {
      const a = s.address()
      s.close(() => (a && typeof a === 'object' ? done(a.port) : fail(new Error('没有空端口'))))
    })
  })

/**
 * 监听本机端口；交表单才有的页面放在 `/ui/walk/<名字>`。
 *
 * 浏览器的登录状态按主机名存，不分端口：本机常驻的 Raindown 的会话也会带过来。所以请求里的一律换成演示环境的，
 * 回去的 `Set-Cookie` 一律去掉，不然会把使用者正在用的登录状态清掉。
 */
function serve(
  app: { fetch(req: Request): Response | Promise<Response>; cookie: string },
  port: number,
  kept: Map<string, string>,
  /** 浏览器那边要这边做一件事（比如让 bot 回一句）：请求 `/ui/walk-do/<名字>`。 */
  does: Record<string, () => Promise<unknown>> = {},
) {
  return Bun.serve({
    hostname: '127.0.0.1',
    port,
    fetch: async (req) => {
      const todo = /^\/ui\/walk-do\/([\w-]+)$/.exec(new URL(req.url).pathname)?.[1]
      if (todo !== undefined) {
        await does[todo]?.()
        return new Response('ok')
      }
      const name = /^\/ui\/walk\/([\w-]+)$/.exec(new URL(req.url).pathname)?.[1]
      const html = name === undefined ? undefined : kept.get(name)
      if (html !== undefined)
        return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      const headers = new Headers(req.headers)
      headers.set('Cookie', app.cookie)
      const res = await app.fetch(new Request(req, { headers }))
      const back = new Headers(res.headers)
      back.delete('Set-Cookie')
      return new Response(res.body, { status: res.status, headers: back })
    },
  })
}

/** 在 Ego Lite 里跑一遍浏览器那段，返回查到的问题。 */
async function walk(part: string, input: object): Promise<Finding[]> {
  const run = Bun.spawn(['ego-browser', 'nodejs'], {
    stdin: new Blob([`const input = ${JSON.stringify(input)}\n${part}`]),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [text, err] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ])
  const line = /^WALK:(.*)$/m.exec(`${text}\n${err}`)?.[1]
  if (line === undefined) throw new Error(`走查没有跑完：\n${text}${err}`)
  return JSON.parse(line) as Finding[]
}

/** 同时做，或者一件一件做。 */
async function each<T>(jobs: (() => Promise<T>)[], one: boolean): Promise<T[]> {
  if (!one) return Promise.all(jobs.map((job) => job()))
  const out: T[] = []
  for (const job of jobs) out.push(await job())
  return out
}

/** 边打字边等新回话。手机、桌面各用一套演示环境，同时走，互不影响。 */
async function typing(out: string, one: boolean) {
  const part = await Bun.file(TYPING_PART).text()
  const { chats, roles } = CHAT_FAKE
  const at = async (where: string, width: number) => {
    const port = await freePort()
    const w = await chatWorld({ port })
    const server = serve({ fetch: (r) => w.app.fetch(r), cookie: w.cookie }, port, new Map(), {
      reply: () => w.reply(roles.entry, '这是新来的一句回话。'),
    })
    try {
      const base = `http://127.0.0.1:${port}`
      return await walk(part, { base, out, chat: chats.dispatched, where, width })
    } finally {
      await server.stop(true)
    }
  }
  return (await each([() => at('手机', 390), () => at('桌面', 1440)], one)).flat()
}

async function main() {
  const args = process.argv.slice(2)
  const outAt = args.indexOf('--out')
  const out = resolve(
    outAt < 0 ? '/tmp/rd-ui-shots/walk' : (args[outAt + 1] ?? usage('--out 后面要写目录')),
  )
  if (outAt >= 0) args.splice(outAt, 2)
  if (args.includes('--typing')) {
    mkdirSync(out, { recursive: true })
    const found = await typing(out, args.includes('--one'))
    for (const f of found) console.log(`${f.page}（${f.where}）：${f.problem}`)
    console.log(`边打字边等回话，${found.length} 个问题；截图在 ${join(out, '/')}`)
    process.exitCode = found.length > 0 ? 1 : 0
    return
  }
  const connectOnly = args.includes('--connect')
  const serveOnly = connectOnly || args.includes('--serve')
  const pages = choose(args.filter((a) => !a.startsWith('--')))
  // 先接住信号再起环境：起到一半被停，也会走到清理。
  const stopped = serveOnly
    ? new Promise<void>((done) => {
        for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => done())
      })
    : null

  const port = await freePort()
  if (connectOnly) {
    const world = await connectWorld(port)
    console.log(`Raindown ${world.base}/ui/connect\n示例 bot ${world.base}/walk`)
    await stopped
    await world.stop()
    return
  }
  const chatPort = await freePort()
  const chats = pages.some(isChat) ? await chatWorld({ port: chatPort }) : null
  const world = pages.some((p) => !isChat(p)) ? await pageWorld(port) : null
  const kept = new Map<string, string>()
  const stops: Stop[] = []
  const base = `http://127.0.0.1:${port}`
  const chatBase = `http://127.0.0.1:${chatPort}`
  for (const p of pages) {
    const { html, url } = isChat(p)
      ? await p.open(chats as NonNullable<typeof chats>)
      : await p.open(world as NonNullable<typeof world>)
    if (url === null) kept.set(p.name, html)
    stops.push({
      name: p.name,
      url: `${isChat(p) ? chatBase : base}${url ?? `/ui/walk/${p.name}${isChat(p) ? '' : (p.anchor ?? '')}`}`,
    })
  }
  const servers = [
    ...(world
      ? [serve({ fetch: (r) => world.u.ui.fetch(r), cookie: world.u.session }, port, kept)]
      : []),
    ...(chats
      ? [serve({ fetch: (r) => chats.app.fetch(r), cookie: chats.cookie }, chatPort, kept)]
      : []),
  ]
  const stop = async () => {
    await Promise.all(servers.map((s) => s.stop(true)))
    await world?.cleanup()
  }
  if (stopped) {
    console.log(stops.map((s) => `${s.name.padEnd(26)}${s.url}`).join('\n'))
    await stopped
    await stop()
    return
  }
  try {
    mkdirSync(out, { recursive: true })
    // 三种宽度各开一个空间同时走。
    const part = await Bun.file(BROWSER_PART).text()
    const found = await each(
      WIDTHS.map(
        (width) => () => walk(part, { base, out, stops, widths: [width], schemes: SCHEMES }),
      ),
      args.includes('--one'),
    )
    const findings = found.flat()
    for (const f of findings) console.log(`${f.page}（宽 ${f.where}）：${f.problem}`)
    console.log(`走了 ${pages.length} 页，${findings.length} 个问题；截图在 ${join(out, '/')}`)
    process.exitCode = findings.length > 0 ? 1 : 0
  } finally {
    await stop()
  }
}

await main()
process.exit()
