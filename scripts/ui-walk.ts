/**
 * 网页走查（redesign-web-ui D8 的检查 6）：起一套演示环境，用 Ego Lite 把每一页在手机、平板、桌面三种宽度、
 * 深浅两套颜色里各查一遍并截图。
 *
 *   bun scripts/ui-walk.ts                       全部页面
 *   bun scripts/ui-walk.ts board task-review     只走这几页（名字见 packages/hub/test/ui-pages.ts）
 *   bun scripts/ui-walk.ts 知识                  只走导航里某一项的页面
 *   bun scripts/ui-walk.ts --serve               只起演示环境，自己打开看；一直开着，按 Ctrl+C 或结束进程才停
 *   bun scripts/ui-walk.ts --connect             只起接入 bot 用的真后端和一个示例 bot（/walk），自己点着走；停法同上
 *   … --out <目录>                               截图放哪儿，缺省 /tmp/rd-ui-shots/walk
 *
 * 改了组件或样式先运行 `bun run ui:build`。需要本机装好 Ego Lite 并已打开；数据在临时目录里，跑完就删。
 * 有问题时逐条列出，退出码 1。
 */
import { mkdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { PAGES, type PageWorld, pageWorld, type UiPage } from '../packages/hub/test/ui-pages.ts'
import { connectWorld } from './ui-walk-connect.ts'

const WIDTHS = [390, 768, 1440] as const
const SCHEMES = ['light', 'dark'] as const
/** 在 Ego Lite 里跑的那一段。 */
const BROWSER_PART = join(import.meta.dir, 'ui-walk-browser.js')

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

function choose(words: string[]): UiPage[] {
  if (words.length === 0) return PAGES
  return words.flatMap((w) => {
    const hit = PAGES.filter((p) => p.name === w || p.section === w)
    if (hit.length === 0)
      usage(
        `没有叫 ${w} 的页面。可以写：${PAGES.map((p) => p.name).join('、')}，或导航里的一项：${[...new Set(PAGES.flatMap((p) => p.section ?? []))].join('、')}`,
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
function serve(world: PageWorld, port: number, kept: Map<string, string>) {
  return Bun.serve({
    hostname: '127.0.0.1',
    port,
    fetch: async (req) => {
      const name = /^\/ui\/walk\/([\w-]+)$/.exec(new URL(req.url).pathname)?.[1]
      const html = name === undefined ? undefined : kept.get(name)
      if (html !== undefined)
        return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      const headers = new Headers(req.headers)
      headers.set('Cookie', world.u.session)
      const res = await world.u.ui.fetch(new Request(req, { headers }))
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

async function main() {
  const args = process.argv.slice(2)
  const outAt = args.indexOf('--out')
  const out = resolve(
    outAt < 0 ? '/tmp/rd-ui-shots/walk' : (args[outAt + 1] ?? usage('--out 后面要写目录')),
  )
  if (outAt >= 0) args.splice(outAt, 2)
  const connectOnly = args.includes('--connect')
  const serveOnly = connectOnly || args.includes('--serve')
  const pages = choose(args.filter((a) => a !== '--serve' && a !== '--connect'))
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
  const world = await pageWorld(port)
  const kept = new Map<string, string>()
  const stops: Stop[] = []
  for (const p of pages) {
    const { html, url } = await p.open(world)
    if (url === null) kept.set(p.name, html)
    stops.push({ name: p.name, url: url ?? `/ui/walk/${p.name}` })
  }
  const server = serve(world, port, kept)
  const base = `http://127.0.0.1:${port}`
  const stop = async () => {
    await server.stop(true)
    await world.cleanup()
  }
  if (stopped) {
    console.log(stops.map((s) => `${s.name.padEnd(22)}${base}${s.url}`).join('\n'))
    await stopped
    await stop()
    return
  }
  try {
    mkdirSync(out, { recursive: true })
    // 三种宽度各开一个空间同时走。
    const part = await Bun.file(BROWSER_PART).text()
    const found = await Promise.all(
      WIDTHS.map((width) => walk(part, { base, out, stops, widths: [width], schemes: SCHEMES })),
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
