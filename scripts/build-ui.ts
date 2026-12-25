/**
 * 构建网页用的样式和脚本（design D7）。
 *
 *   bun run ui:build    构建一次；`bun install` 之后和 `raindown daemon install` 起服务前会自动跑
 *   bun run ui:dev      改了源文件就重新构建；中枢启动时读入内存，要重启中枢再刷新页面
 *
 * 写到 `packages/hub/dist/ui/`（不进仓库）：`app.css`、`app.js` 和记着内容摘要的 `manifest.json`。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, watch, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { __unstable__loadDesignSystem, compile, optimize } from '@tailwindcss/node'
import { Scanner } from '@tailwindcss/oxide'

const ROOT = resolve(import.meta.dir, '..')
const UI = join(ROOT, 'packages/ui/src')
const HUB_UI = join(ROOT, 'packages/hub/src/ui')
export const THEME_CSS = join(UI, 'styles/theme.css')
export const UI_DIST = join(ROOT, 'packages/hub/dist/ui')

/**
 * 换页期间新旧样式的隔开办法，第 3 组换完后删掉：
 * - 旧 `app.css` 放在最低一层 `legacy`，新样式总能盖过它；
 * - 新的全局样式和类只在标了 `data-ui` 的范围里生效，遇到 `data-legacy` 为止，所以没标的旧页面一点不受影响。
 */
const SCOPE = '@scope ([data-ui]) to ([data-legacy])'

/** 把生成的 `@layer base`、`@layer utilities` 里的规则包进 `SCOPE`；取值（theme）不用包。 */
export function scopeLayers(css: string): string {
  let out = ''
  let at = 0
  const head = /@layer (base|components|utilities)\s*\{/g
  for (let m = head.exec(css); m; m = head.exec(css)) {
    const start = m.index + m[0].length
    let depth = 1
    let end = start
    let quote = ''
    for (; depth > 0 && end < css.length; end++) {
      const ch = css[end] as string
      if (ch === '\\') end++
      else if (quote) quote = ch === quote ? '' : quote
      else if (ch === '"' || ch === "'") quote = ch
      else if (ch === '{') depth++
      else if (ch === '}') depth--
    }
    out += `${css.slice(at, start)}${SCOPE}{${css.slice(start, end - 1)}}}`
    at = end
    head.lastIndex = end
  }
  return out + css.slice(at)
}

/** 从源文件里用到的类生成样式。 */
export async function buildCss(): Promise<string> {
  const compiler = await compile(readFileSync(THEME_CSS, 'utf8'), {
    base: join(UI, 'styles'),
    onDependency: () => {},
  })
  const candidates = new Scanner({ sources: compiler.sources }).scan()
  const legacy = readFileSync(join(HUB_UI, 'static/app.css'), 'utf8')
  const fresh = optimize(scopeLayers(compiler.build(candidates)), { minify: true }).code
  return `@layer legacy, theme, base, components, utilities;\n${fresh}\n@layer legacy {\n${legacy}}\n`
}

/** 哪些类生成不出样式：写错了，或用了 `theme.css` 里没有的取值。检查用。 */
export async function classesWithoutStyle(classes: string[]): Promise<string[]> {
  const design = await __unstable__loadDesignSystem(readFileSync(THEME_CSS, 'utf8'), {
    base: join(UI, 'styles'),
  })
  const css = design.candidatesToCss(classes)
  // `group` 本身没有样式，只给里面的 `group-…` 认。
  return classes.filter((name, i) => css[i] === null && !/^(group|peer)(\/|$)/.test(name))
}

/** 浏览器里接管部件的脚本，后面接旧页面的脚本。 */
export async function buildJs(): Promise<string> {
  const built = await Bun.build({
    entrypoints: [join(UI, 'client.ts')],
    target: 'browser',
    format: 'iife',
    minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const code = await built.outputs[0]?.text()
  if (!built.success || !code) throw new Error(built.logs.map(String).join('\n'))
  return `${code}\n${readFileSync(join(HUB_UI, 'static/app.js'), 'utf8')}`
}

/** 构建并写出；内容没变的文件不重写。清单最后写，读到清单时文件已经齐了。 */
export async function buildUi(dist = UI_DIST): Promise<Record<string, string>> {
  const [css, js] = await Promise.all([buildCss(), buildJs()])
  const files = { 'app.css': css, 'app.js': js }
  const manifest = Object.fromEntries(
    Object.entries(files).map(([name, text]) => [
      name,
      createHash('sha256').update(text).digest('hex').slice(0, 12),
    ]),
  )
  mkdirSync(dist, { recursive: true })
  const write = (name: string, text: string) => {
    const path = join(dist, name)
    if (existsSync(path) && readFileSync(path, 'utf8') === text) return
    writeFileSync(`${path}.${process.pid}`, text)
    renameSync(`${path}.${process.pid}`, path)
  }
  for (const [name, text] of Object.entries(files)) write(name, text)
  write('manifest.json', `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

if (import.meta.main) {
  const once = async () => {
    const start = performance.now()
    await buildUi()
    console.log(`网页的样式和脚本已构建（${Math.round(performance.now() - start)} 毫秒）`)
  }
  await once()
  if (process.argv.includes('--watch')) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const later = () => {
      clearTimeout(timer)
      timer = setTimeout(() => once().catch((err) => console.error(String(err))), 100)
    }
    for (const dir of [UI, HUB_UI]) watch(dir, { recursive: true }, later)
  }
}
