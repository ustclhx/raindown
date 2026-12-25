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
    ts.preProcessFile(text, true, true).importedFiles.flatMap(({ fileName: spec }) => {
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
      const all = Object.entries({
        ...pkg.dependencies,
        ...pkg.devDependencies,
        ...pkg.optionalDependencies,
        ...pkg.peerDependencies,
      })
      // `"base": "npm:@base-ui/react@1.10.0"` 换了名字，实际还是它。
      return all
        .map(([name, version]) => /^npm:(@?[^@]+)/.exec(version)?.[1] ?? name)
        .filter((n) => ['@base-ui/react', ...UI_ONLY].includes(n))
        .map((n) => `${path} 依赖了 ${n}：删掉，只有 packages/ui 能依赖它`)
    })
}

const COLOR =
  /(?<![\w/?&=.-])#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})(?![\w-])|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color-mix)\(/i
const ARBITRARY =
  /(?:^|\s)(?:[\w-]+:)*-?[\w-]*(?:-\[[^\]\s]+\]|\[[^\]\s]+\]:|\[[\w-]+:[^\]\s]+\]|-\(--[\w-]+\))/

const parse = ({ path, text }: SourceFile) =>
  ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const words = (text: string) => text.split(/\s+/).filter(Boolean)
const nameOf = (node: ts.PropertyName) =>
  ts.isIdentifier(node) || ts.isStringLiteralLike(node) ? node.text : ''

/** 同一个文件里 `const 名字 = …` 的值。跨文件的不追。 */
function constants(source: ts.SourceFile): Map<string, ts.Expression> {
  const out = new Map<string, ts.Expression>()
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
      out.set(node.name.text, node.initializer)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return out
}

const unwrap = (node: ts.Expression): ts.Expression =>
  ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)
    ? unwrap(node.expression)
    : node

/** `cn`、`cva` 在这个文件里的名字，包括改名导入和 `const cx = cn`。 */
function classHelpers(source: ts.SourceFile, known: Map<string, ts.Expression>) {
  const out = new Map([
    ['cn', 'cn'],
    ['clsx', 'cn'],
    ['cva', 'cva'],
  ])
  for (const s of source.statements)
    if (ts.isImportDeclaration(s) && s.importClause?.namedBindings)
      ts.forEachChild(s.importClause.namedBindings, (n) => {
        const kind = ts.isImportSpecifier(n) ? out.get(n.propertyName?.text ?? '') : undefined
        if (kind && ts.isImportSpecifier(n)) out.set(n.name.text, kind)
      })
  for (const [name, value] of known) {
    const kind = ts.isIdentifier(value) ? out.get(value.text) : undefined
    if (kind) out.set(name, kind)
  }
  return out
}

export interface ClassUse {
  /** 写在一起的一段完整类名。 */
  segments: string[]
  /** 拼了一半的类名，如 `w-${n}` 里的 `w-`。 */
  halves: string[]
}

/** 一个文件里写在 `className`、`class`、`cn()`、`cva()` 里的类；用到的同文件常量也算。 */
export function classUse(file: SourceFile): ClassUse {
  const source = parse(file)
  const known = constants(source)
  const helpers = classHelpers(source, known)
  const helperOf = (node: ts.CallExpression) => helpers.get(node.expression.getText())
  const segments: string[] = []
  const halves: string[] = []
  const seen = new Set<ts.Node>()

  /** 字符串和表达式交替的一串：紧挨着表达式的半个词不是完整的类。 */
  const joined = (parts: (string | ts.Expression)[]) => {
    parts.forEach((part, i) => {
      if (typeof part !== 'string') {
        collect(part)
        return
      }
      const list = words(part)
      if (i > 0 && /^\S/.test(part)) halves.push(list.shift() as string)
      if (i < parts.length - 1 && /\S$/.test(part) && list.length > 0)
        halves.push(list.pop() as string)
      if (list.length > 0) segments.push(list.join(' '))
    })
  }

  /** `LOOK[x].icon` 这类：找出常量对象里叫这个名字的值，不确定是哪个时全算。 */
  const members = (node: ts.Expression, path: (string | null)[]): void => {
    const value = unwrap(node)
    if (ts.isIdentifier(value)) {
      const target = known.get(value.text)
      if (target) members(target, path)
    } else if (ts.isPropertyAccessExpression(value))
      members(value.expression, [value.name.text, ...path])
    else if (ts.isElementAccessExpression(value)) {
      const key = value.argumentExpression
      members(value.expression, [ts.isStringLiteralLike(key) ? key.text : null, ...path])
    } else if (path.length === 0) collect(value)
    else if (ts.isObjectLiteralExpression(value))
      for (const p of value.properties)
        if (ts.isPropertyAssignment(p) && (path[0] === null || nameOf(p.name) === path[0]))
          members(p.initializer, path.slice(1))
  }

  const collect = (input: ts.Expression): void => {
    const node = unwrap(input)
    if (ts.isStringLiteralLike(node)) {
      if (node.text.trim()) segments.push(node.text.trim())
    } else if (ts.isTemplateExpression(node))
      joined([node.head.text, ...node.templateSpans.flatMap((s) => [s.expression, s.literal.text])])
    else if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind
      if (op === ts.SyntaxKind.PlusToken) {
        const flat = (n: ts.Expression): (string | ts.Expression)[] => {
          const e = unwrap(n)
          if (ts.isStringLiteralLike(e)) return [e.text]
          return ts.isBinaryExpression(e) && e.operatorToken.kind === op
            ? [...flat(e.left), ...flat(e.right)]
            : [e]
        }
        joined(flat(node))
      } else if (op === ts.SyntaxKind.AmpersandAmpersandToken) collect(node.right)
      else if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
        collect(node.left)
        collect(node.right)
      }
    } else if (ts.isConditionalExpression(node)) {
      collect(node.whenTrue)
      collect(node.whenFalse)
    } else if (ts.isArrayLiteralExpression(node)) node.elements.forEach(collect)
    else if (ts.isObjectLiteralExpression(node)) {
      // `cn({ 'p-4': on })`：类名在键上。
      for (const p of node.properties) if (p.name && nameOf(p.name)) segments.push(nameOf(p.name))
    } else if (ts.isCallExpression(node)) {
      if (helperOf(node)) call(node)
      // `[…].join(' ')`、`.filter(Boolean)`：看它作用在什么上。
      else if (
        ts.isPropertyAccessExpression(node.expression) &&
        /^(join|filter|concat|trim)$/.test(node.expression.name.text)
      )
        collect(node.expression.expression)
    } else if (
      ts.isIdentifier(node) ||
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node)
    ) {
      if (seen.has(node)) return
      seen.add(node)
      members(node, [])
    }
  }

  const call = (node: ts.CallExpression): void => {
    if (seen.has(node)) return
    seen.add(node)
    if (helperOf(node) === 'cn') {
      node.arguments.forEach(collect)
      return
    }
    const [base, config] = node.arguments
    if (base) collect(base)
    const variants = (value: ts.Expression): void => {
      const inner = unwrap(value)
      if (!ts.isObjectLiteralExpression(inner)) {
        collect(inner)
        return
      }
      for (const p of inner.properties) if (ts.isPropertyAssignment(p)) variants(p.initializer)
    }
    if (!config || !ts.isObjectLiteralExpression(config)) return
    for (const p of config.properties) {
      if (!ts.isPropertyAssignment(p)) continue
      if (nameOf(p.name) === 'variants') variants(p.initializer)
      // 这里只有 `className` 是类名，其余是条件。
      if (nameOf(p.name) === 'compoundVariants') ts.forEachChild(p.initializer, classProperty)
    }
  }
  const classProperty = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && /^(className|class)$/.test(nameOf(node.name)))
      collect(node.initializer)
    else ts.forEachChild(node, classProperty)
  }

  const visit = (node: ts.Node): void => {
    if (ts.isJsxAttribute(node) && /^(className|class)$/.test(node.name.getText())) {
      const value = node.initializer
      if (value && ts.isStringLiteral(value)) collect(value)
      else if (value && ts.isJsxExpression(value) && value.expression) collect(value.expression)
    } else if (ts.isJsxSpreadAttribute(node)) {
      const value = unwrap(node.expression)
      classProperty(ts.isIdentifier(value) ? (known.get(value.text) ?? value) : value)
    } else if (ts.isCallExpression(node) && helperOf(node)) call(node)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return { segments: [...new Set(segments)], halves: [...new Set(halves)] }
}

export const classesIn = (file: SourceFile) => [
  ...new Set(classUse(file).segments.flatMap((s) => words(s))),
]

/** 检查 2：颜色字面量、任意值、行内样式、浏览器自带的确认框。 */
export function styleProblems(files: SourceFile[]): string[] {
  return files.flatMap(({ path, text }) => {
    const out: string[] = []
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    const known = constants(source)
    /** 展开进来的对象里有没有 `style`。 */
    const spreadsStyle = (input: ts.Node, seen = new Set<ts.Node>()): boolean => {
      const node = ts.isIdentifier(input) ? (known.get(input.text) ?? input) : input
      // 名字按文件记，里外同名时会绕回自己，看过的不再看。
      if (seen.has(node)) return false
      seen.add(node)
      if (
        ts.isObjectLiteralExpression(node) &&
        node.properties.some((p) => p.name && nameOf(p.name) === 'style')
      )
        return true
      return ts.isIdentifier(node)
        ? false
        : (ts.forEachChild(node, (n) => spreadsStyle(n, seen)) ?? false)
    }
    const visit = (node: ts.Node): void => {
      // 链接里的 `#123` 是页内位置，不是颜色。
      if (ts.isJsxAttribute(node) && /^(href|action)$/.test(node.name.getText())) return
      const say = (what: string) =>
        out.push(
          `${path}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${what}`,
        )
      if (ts.isJsxAttribute(node) && node.name.getText() === 'style')
        say('写了行内样式：浏览器会拦下，改用类')
      if (ts.isJsxSpreadAttribute(node) && spreadsStyle(node.expression))
        say('展开的属性里有 style：浏览器会拦下行内样式，改用类')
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
  const oldNames = [...old]
  const used = files.map((f) => ({
    path: f.path,
    classes: classesIn(f).filter((c) => !old.has(c)),
    // 旧页面里 `lvl-${level}` 这类：旧样式表里有这样开头或结尾的就先放过。
    halves: classUse(f).halves.filter(
      (h) => !oldNames.some((name) => name.startsWith(h) || name.endsWith(h)),
    ),
  }))
  const missing = new Set(await withoutStyle([...new Set(used.flatMap((u) => u.classes))]))
  return used.flatMap(({ path, classes, halves }) => [
    ...classes
      .filter((c) => missing.has(c))
      .map((c) => `${path} 的类 ${c} 没有样式：检查拼写，或改用 ${THEME_PATH} 里有的取值`),
    ...halves.map(
      (h) =>
        `${path} 拼了半个类名 ${h}：这样生成不出样式，改成按情况写完整的类名，如 on ? 'w-4' : 'w-8'`,
    ),
  ])
}

type Colors = Record<string, string>

/** 读出 `theme.css` 里深浅两套颜色；深色没写的沿用浅色。 */
export function themeColors(css: string): { light: Colors; dark: Colors; ownDark: Colors } {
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
  const ownDark = read(plain.slice(split))
  return { light, dark: { ...light, ...ownDark }, ownDark }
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

/** 不随深浅变的。 */
const FIXED = ['transparent', 'current']

/** 检查 3：深浅两套里每对颜色的对比度。 */
export function contrastProblems(css: string): string[] {
  const themes = themeColors(css)
  const known = new Set([
    ...DECORATIVE,
    ...[TEXT, GRAPHIC].flatMap((g) => [...Object.keys(g), ...Object.values(g).flat()]),
  ])
  const { light, ownDark } = themes
  const out = [
    ...Object.keys(light)
      .filter((name) => !(name in ownDark) && !FIXED.includes(name))
      .map((name) => `颜色 ${name} 只有浅色：在 ${THEME_PATH} 的深色那一段也写上`),
    ...Object.keys(ownDark)
      .filter((name) => !(name in light))
      .map((name) => `颜色 ${name} 只有深色：在 ${THEME_PATH} 的 @theme 里也写上`),
  ]
  const unregistered = Object.keys({ ...light, ...ownDark })
    .filter((name) => !known.has(name))
    .map(
      (name) =>
        `颜色 ${name} 没有登记放在哪种底上：在 packages/ui/test/checks.ts 的 TEXT 或 GRAPHIC 里加上`,
    )
  out.push(...unregistered)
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

/** 检查 3 的另一半：同一段类名里同时写了字和底的，照两套颜色核对。 */
export function pairProblems(files: SourceFile[], css: string): string[] {
  const { light, dark } = themeColors(css)
  return files.flatMap((file) =>
    classUse(file).segments.flatMap((segment) => {
      /** 前缀（如 `hover:`）→ 用的颜色；同一个前缀写了两次时后面的生效。 */
      const pick = (kind: string) =>
        new Map(
          words(segment).flatMap((word) => {
            const [, prefix = '', name = ''] =
              new RegExp(`^((?:[\\w-]+:)*)${kind}-([\\w-]+)$`).exec(word) ?? []
            return name in light && !FIXED.includes(name) ? [[prefix, name] as const] : []
          }),
        )
      const [text, background] = [pick('text'), pick('bg')]
      return [...new Set([...text.keys(), ...background.keys()])].flatMap((prefix) => {
        const fg = text.get(prefix) ?? text.get('')
        const bg = background.get(prefix) ?? background.get('')
        if (!fg || !bg) return []
        const least = fg in GRAPHIC ? 3 : 4.5
        return (
          [
            ['浅色', light],
            ['深色', dark],
          ] as const
        ).flatMap(([mode, colors]) => {
          const [a, b] = [colors[fg] ?? '', colors[bg] ?? '']
          if (!/^#[\da-f]{6}$/i.test(a) || !/^#[\da-f]{6}$/i.test(b)) return []
          const ratio = contrast(a, b)
          return ratio < least
            ? [
                `${file.path} 把 ${prefix}text-${fg} 放在 ${prefix}bg-${bg} 上，${mode}对比度是 ${ratio.toFixed(2)}，至少要 ${least}：换一种字或底`,
              ]
            : []
        })
      })
    }),
  )
}

/** 检查 4：搬入的组件都登记了来源。 */
export function upstreamProblems(components: string[], markdown: string): string[] {
  const rows = markdown.split('\n').flatMap((line) => {
    const [, first = '', from = '', changed = ''] = line.split('|').map((cell) => cell.trim())
    const name = /^`([\w./-]+\.tsx?)`$/.exec(first)?.[1]
    return name ? [{ name, from, changed }] : []
  })
  const listed = rows.map((r) => r.name)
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
    ...rows
      .filter((r) => !r.from || !r.changed)
      .map((r) => `packages/ui/UPSTREAM.md 的 ${r.name} 没写全：来源和改了什么都要写`),
    ...new Set(
      listed
        .filter((name, i) => listed.indexOf(name) !== i)
        .map((name) => `packages/ui/UPSTREAM.md 里 ${name} 写了不止一行：只留一行`),
    ),
  ]
}
