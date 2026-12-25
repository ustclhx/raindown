import { dirname, join, relative } from 'node:path'
import ts from 'typescript'

/** 网页样式的几条检查（redesign-web-ui D8 的 1–4）。每条问题一句话，写明该怎么改。 */

export interface SourceFile {
  /** 相对仓库根目录。 */
  path: string
  text: string
}

export const ROOT = join(import.meta.dir, '../../..')
export const THEME_PATH = 'packages/ui/src/styles/theme.css'

export async function readSources(pattern: string): Promise<SourceFile[]> {
  const paths = [...new Bun.Glob(pattern).scanSync({ cwd: ROOT })]
    .filter((p) => !p.includes('node_modules'))
    .sort()
  return Promise.all(
    paths.map(async (path) => ({ path, text: await Bun.file(join(ROOT, path)).text() })),
  )
}

const inside = (path: string, dir: string) => path.startsWith(`${dir}/`)
const from = (spec: string, name: string) => spec === name || spec.startsWith(`${name}/`)
const UI_ONLY = ['lucide-react', 'class-variance-authority', 'clsx', 'tailwind-merge']

/** 检查 1：谁能引用谁（D1）。 */
export function importProblems(files: SourceFile[]): string[] {
  return files.flatMap(({ path, text }) =>
    ts.preProcessFile(text).importedFiles.flatMap(({ fileName: spec }) => {
      const inUi = inside(path, 'packages/ui')
      const target = spec.startsWith('.') ? relative(ROOT, join(ROOT, dirname(path), spec)) : spec
      const say = (how: string) => [`${path} 引用了 ${spec}：${how}`]
      if (from(spec, '@base-ui/react') && !inside(path, 'packages/ui/src/components'))
        return say(
          inUi
            ? '只有 packages/ui/src/components 能用 Base UI，把部件放进那里'
            : '页面用 @raindown/ui 里的组件；缺的先补到 packages/ui/src/components',
        )
      if (!inUi && UI_ONLY.some((name) => from(spec, name)))
        return say('图标和样式变体只在 packages/ui 里用，页面用 @raindown/ui 导出的图标和组件')
      if (!inUi && (inside(target, 'packages/ui') || spec.startsWith('@raindown/ui/')))
        return say("只能写 from '@raindown/ui'；要用的没导出时加到 packages/ui/src/index.ts")
      if (
        inUi &&
        (spec.startsWith('node:') || (from(spec, '@raindown') && !from(spec, '@raindown/ui')))
      )
        return say('组件只管显示，不取数；数据由页面取好后用属性传进来')
      return []
    }),
  )
}

/** 检查 1 的另一半：包清单里也不能声明。 */
export function dependencyProblems(files: SourceFile[]): string[] {
  return files
    .filter(({ path }) => path !== 'packages/ui/package.json')
    .flatMap(({ path, text }) => {
      const pkg = JSON.parse(text) as Record<string, Record<string, string> | undefined>
      const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })
      return names
        .filter((n) => ['@base-ui/react', ...UI_ONLY].includes(n))
        .map((n) => `${path} 依赖了 ${n}：删掉，只有 packages/ui 能依赖它`)
    })
}

const COLOR =
  /#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})(?![\w-])|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color-mix)\(/i
const ARBITRARY =
  /(?:^|\s)(?:[\w-]+:)*-?[\w-]*(?:-\[[^\]\s]+\]|\[[^\]\s]+\]:|\[[\w-]+:[^\]\s]+\]|-\(--[\w-]+\))/

/** 一个文件里写在 `className`、`class`、`cn()`、`cva()` 里的类。 */
export function classesIn({ path, text }: SourceFile): string[] {
  const out: string[] = []
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const collect = (node: ts.Node, cva: boolean): void => {
    if (ts.isBinaryExpression(node) && /^[!=]==?$/.test(node.operatorToken.getText())) return
    if (ts.isConditionalExpression(node)) {
      collect(node.whenTrue, cva)
      collect(node.whenFalse, cva)
      return
    }
    // 别的函数的参数不是类名；`cva` 里 `compoundVariants` 只有 `className` 是。
    if (ts.isCallExpression(node) && !/^(cn|cva)$/.test(node.expression.getText())) return
    if (ts.isPropertyAssignment(node)) {
      const name = node.name.getText()
      if (cva && name === 'defaultVariants') return
      if (cva && name === 'compoundVariants') {
        const only = (n: ts.Node): void => {
          if (ts.isPropertyAssignment(n)) {
            if (n.name.getText() === 'className') collect(n.initializer, false)
          } else ts.forEachChild(n, only)
        }
        only(node.initializer)
        return
      }
      collect(node.initializer, cva)
      return
    }
    if (ts.isStringLiteralLike(node)) out.push(...node.text.split(/\s+/))
    else if (ts.isTemplateExpression(node)) {
      // 拼到一半的词（紧挨着 `${}`）认不出是哪个类，跳过。
      const parts = [node.head.text, ...node.templateSpans.map((s) => s.literal.text)]
      parts.forEach((part, i) => {
        const words = part.split(/\s+/)
        if (i > 0) words.shift()
        if (i < parts.length - 1) words.pop()
        out.push(...words)
      })
      for (const s of node.templateSpans) collect(s.expression, cva)
    } else ts.forEachChild(node, (n) => collect(n, cva))
  }
  const visit = (node: ts.Node): void => {
    if (
      ts.isJsxAttribute(node) &&
      /^(className|class)$/.test(node.name.getText()) &&
      node.initializer
    ) {
      collect(node.initializer, false)
      return
    }
    if (ts.isCallExpression(node) && /^(cn|cva)$/.test(node.expression.getText())) {
      for (const arg of node.arguments) collect(arg, node.expression.getText() === 'cva')
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return [...new Set(out.filter(Boolean))]
}

/** 检查 2：颜色字面量、任意值、行内样式、浏览器自带的确认框。 */
export function styleProblems(files: SourceFile[]): string[] {
  return files.flatMap(({ path, text }) => {
    const out: string[] = []
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    const visit = (node: ts.Node): void => {
      const say = (what: string) =>
        out.push(
          `${path}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${what}`,
        )
      if (ts.isJsxAttribute(node) && node.name.getText() === 'style')
        say('写了行内样式：浏览器会拦下，改用类')
      if (
        ts.isCallExpression(node) &&
        /^(window\.|globalThis\.)?confirm$/.test(node.expression.getText())
      )
        say('用了 confirm()：危险操作改用 @raindown/ui 的 AlertDialog')
      if (
        ts.isStringLiteralLike(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddleOrTemplateTail(node)
      ) {
        const color = COLOR.exec(node.text)?.[0]
        if (color)
          say(`写了颜色 ${color}：改用 ${THEME_PATH} 里的取值，如 text-foreground、bg-card`)
        const arbitrary = ARBITRARY.exec(node.text)?.[0].trim()
        if (arbitrary)
          say(`写了任意值 ${arbitrary}：改用现有的取值；确实缺，在 ${THEME_PATH} 加一个有名字的`)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    return out
  })
}

/** 检查 2 的另一半：类都要能生成出样式。`old` 是还没换掉的旧样式表里的类。 */
export async function classProblems(
  files: SourceFile[],
  withoutStyle: (classes: string[]) => Promise<string[]>,
  old: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const used = files.map((f) => ({
    path: f.path,
    classes: classesIn(f).filter((c) => !old.has(c)),
  }))
  const missing = new Set(await withoutStyle([...new Set(used.flatMap((u) => u.classes))]))
  return used.flatMap(({ path, classes }) =>
    classes
      .filter((c) => missing.has(c))
      .map((c) => `${path} 的类 ${c} 没有样式：检查拼写，或改用 ${THEME_PATH} 里有的取值`),
  )
}

type Colors = Record<string, string>

/** 读出 `theme.css` 里深浅两套颜色；深色没写的沿用浅色。 */
export function themeColors(css: string): { light: Colors; dark: Colors } {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const split = plain.indexOf('prefers-color-scheme: dark')
  const read = (part: string): Colors =>
    Object.fromEntries(
      [...part.matchAll(/--color-([\w-]+):\s*([^;]+);/g)].map((m) => [
        m[1] as string,
        m[2] as string,
      ]),
    )
  const light = read(plain.slice(0, split))
  return { light, dark: { ...light, ...read(plain.slice(split)) } }
}

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5]
    .map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as [
    number,
    number,
    number,
  ]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
export const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}

const CONTENT = ['background', 'card', 'muted', 'selected']
const EVERYWHERE = [...CONTENT, 'sidebar', 'accent']
/** 哪种字放在哪些底上。 */
const TEXT: Record<string, string[]> = {
  foreground: EVERYWHERE,
  'muted-foreground': EVERYWHERE,
  'active-text': CONTENT,
  'waiting-text': CONTENT,
  'done-text': CONTENT,
  destructive: CONTENT,
  'primary-foreground': ['primary'],
  'destructive-foreground': ['destructive'],
  'waiting-foreground': ['waiting'],
}
/** 图标、焦点环、要填的控件的边。 */
const GRAPHIC: Record<string, string[]> = {
  icon: EVERYWHERE,
  ring: EVERYWHERE,
  active: CONTENT,
  waiting: CONTENT,
  done: CONTENT,
  input: ['background', 'card'],
}
/** 只起分隔作用、去掉也不影响看懂的线，和盖在页面上的半透明层，不要求对比度。 */
const DECORATIVE = [
  'border',
  'border-strong',
  'selected-border',
  'overlay',
  'transparent',
  'current',
]

/** 检查 3：深浅两套里每对颜色的对比度。 */
export function contrastProblems(css: string): string[] {
  const themes = themeColors(css)
  const known = new Set([
    ...DECORATIVE,
    ...[TEXT, GRAPHIC].flatMap((g) => [...Object.keys(g), ...Object.values(g).flat()]),
  ])
  const out = Object.keys(themes.light)
    .filter((name) => !known.has(name))
    .map(
      (name) =>
        `颜色 ${name} 没有登记放在哪种底上：在 packages/ui/test/checks.ts 的 TEXT 或 GRAPHIC 里加上`,
    )
  for (const [mode, colors] of [
    ['浅色', themes.light],
    ['深色', themes.dark],
  ] as const)
    for (const [group, least] of [
      [TEXT, 4.5],
      [GRAPHIC, 3],
    ] as const)
      for (const [fg, backgrounds] of Object.entries(group))
        for (const bg of backgrounds) {
          const [a, b] = [colors[fg], colors[bg]]
          if (!a || !b || !/^#[\da-f]{6}$/i.test(a) || !/^#[\da-f]{6}$/i.test(b)) {
            out.push(
              `${mode}的 ${fg} 或 ${bg} 没写，或不是六位十六进制颜色：在 ${THEME_PATH} 里写全`,
            )
            continue
          }
          const ratio = contrast(a, b)
          if (ratio < least)
            out.push(
              `${mode}的 ${fg}（${a}）放在 ${bg}（${b}）上对比度是 ${ratio.toFixed(2)}，至少要 ${least}：在 ${THEME_PATH} 里调`,
            )
        }
  return out
}

/** 检查 4：搬入的组件都登记了来源。 */
export function upstreamProblems(components: string[], markdown: string): string[] {
  const listed = [...markdown.matchAll(/^\| `([\w-]+\.tsx?)` \|/gm)].map((m) => m[1] as string)
  return [
    ...components
      .filter((name) => !listed.includes(name))
      .map(
        (name) =>
          `packages/ui/UPSTREAM.md 缺 ${name} 一行：写明来源、版本、改了什么；自己写的写“自己写的”`,
      ),
    ...listed
      .filter((name) => !components.includes(name))
      .map((name) => `packages/ui/UPSTREAM.md 还列着 ${name}，文件已经没有了：删掉那一行`),
  ]
}
