import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 证明随机运行的每一条检查都有用：把中枢的源码整个抄一份、故意改坏一处再跑，对应的那一条必须报错；
 * 同一个种子，没改坏的过得去。改动写成"原文换成什么"，源码改了、原文对不上时这里会失败，跟着改就行。
 */
export interface Break<Rule extends string> {
  rule: Rule
  what: string
  /** `packages/hub/src/` 下的哪个文件，原文换成什么。 */
  edits: [file: string, from: string, to: string][]
  /** 上次在哪个种子抓到的，先试它；抓不到再从头找。 */
  near?: number
}

type Run<Base> = (base: Base, seed: number) => Promise<void>
export interface Suite<Rule extends string, Base> {
  what: string
  breaks: readonly Break<Rule>[]
  rules: readonly Rule[]
  base: () => Promise<Base>
  drop: (base: Base) => void
  /** 没改坏的。 */
  run: Run<Base>
  /** 随机运行在 `test/` 下的哪个文件里，从改坏的那一份里怎么取。 */
  module: string
  // biome-ignore lint/suspicious/noExplicitAny: 动态引入的那一份没有类型
  from: (m: any) => Run<Base>
  /** 分几个文件跑。 */
  files: number
}

const PACKAGES = join(import.meta.dir, '../..')
const swapOnce = (text: string, from: string, to: string): string => {
  const parts = text.split(from)
  if (parts.length !== 2)
    throw new Error(`源码改过了，这一处原文要跟着改（找到 ${parts.length - 1} 处）：\n${from}`)
  return parts.join(to)
}

const dirs: string[] = []
/** 抄一份中枢的源码和测试夹具，改坏，再从那一份里取随机运行；别的包仍用原来的。 */
export async function broken<Rule extends string, Base>(
  { module, from }: Pick<Suite<Rule, Base>, 'module' | 'from'>,
  b: Break<Rule>,
): Promise<Run<Base>> {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-broken-'))
  dirs.push(dir)
  const hub = join(dir, 'packages/hub')
  mkdirSync(hub, { recursive: true })
  for (const name of ['core', 'mcp', 'ui', 'cli'])
    symlinkSync(join(PACKAGES, name), join(dir, 'packages', name))
  symlinkSync(join(PACKAGES, '../node_modules'), join(dir, 'node_modules'))
  symlinkSync(join(PACKAGES, 'hub/node_modules'), join(hub, 'node_modules'))
  cpSync(join(PACKAGES, 'hub/package.json'), join(hub, 'package.json'))
  cpSync(join(PACKAGES, 'hub/src'), join(hub, 'src'), { recursive: true })
  for (const name of [
    module,
    'flow-hub-fixtures',
    'ledger-helpers',
    'roles-fixtures',
    'server-fixtures',
  ])
    cpSync(join(PACKAGES, `hub/test/${name}.ts`), join(hub, `test/${name}.ts`))
  for (const [file, was, to] of b.edits) {
    const path = join(hub, 'src', file)
    writeFileSync(path, swapOnce(readFileSync(path, 'utf8'), was, to))
  }
  return from(await import(join(hub, `test/${module}.ts`)))
}
export const dropBroken = () => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
}

/** 找到这一条报错为止最多试几个种子。 */
const TRIES = 60

export function brokenSuite<Rule extends string, Base>(file: number, s: Suite<Rule, Base>): void {
  describe(`${s.what}：故意弄坏第 ${file} 份`, () => {
    let base: Base
    beforeAll(async () => {
      base = await s.base()
    }, 30_000)
    afterAll(() => {
      s.drop(base)
      dropBroken()
    })
    test('每一条检查都有一个弄坏的版本', () => {
      expect(s.rules.filter((rule) => !s.breaks.some((b) => b.rule === rule))).toEqual([])
    })
    for (const [i, b] of s.breaks.entries())
      if (i % s.files === file - 1)
        test(`${b.what} → ${b.rule}`, async () => {
          const bad = await broken(s, b)
          const other: string[] = []
          for (const seed of [b.near ?? 1, ...Array.from({ length: TRIES }, (_, n) => n + 1)]) {
            const e = await bad(base, seed).then(
              () => null,
              (x) => x as Error & { rule?: Rule },
            )
            if (e === null) continue
            if (e.rule !== b.rule) {
              other.push(`${seed} ${e.message.split('\n')[0]?.slice(0, 200)}`)
              continue
            }
            await s.run(base, seed)
            return
          }
          throw new Error(`${TRIES} 个种子都没有报"${b.rule}"，报的是：\n${other.join('\n')}`)
        }, 90_000)
  })
}
