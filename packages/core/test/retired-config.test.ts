import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * `config/deliverables/`、`config/flows/` 里的旧设置不再生效（add-playbook-flows F10）：除了告诉使用者怎么改写的体检，
 * 产品代码里不再读它们，也不在说明里提它们。
 */
const DOCTOR = 'core/src/doctor-playbooks.ts'
/** 写成一整段路径的，和一段段拼出来的。 */
const RETIRED =
  /config\/(?:deliverables|flows)\b|(?:join|inspectConfigSubdir)\([^()]*['"`](?:deliverables|flows)['"`]/g

const root = join(import.meta.dir, '..', '..')
const files = readdirSync(root).flatMap((pkg) => {
  try {
    return readdirSync(join(root, pkg, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.(?:tsx?|json|ya?ml|md)$/.test(f))
      .map((f) => `${pkg}/src/${f}`)
  } catch {
    return []
  }
})
const mentions = (text: string) =>
  [...text.matchAll(RETIRED)].map((m) => `第 ${text.slice(0, m.index).split('\n').length} 行`)

test('除体检外，产品代码里没有不再使用的 config/deliverables、config/flows：要新的交付要求或流程，写成做法页', () => {
  const found = files.flatMap((f) =>
    f === DOCTOR ? [] : mentions(readFileSync(join(root, f), 'utf8')).map((at) => `${f} ${at}`),
  )
  expect(found).toEqual([])
})

test('这条检查认得出两种写法，也真的扫到了代码', () => {
  expect(files.length).toBeGreaterThan(300)
  expect(mentions(readFileSync(join(root, DOCTOR), 'utf8')).length).toBeGreaterThan(2)
  for (const text of [
    "const dir = join(paths.config, 'deliverables')",
    "inspectConfigSubdir(\n  home,\n  'flows',\n)",
    '/** 从 `config/flows/<项目>/` 读 */',
  ])
    expect(mentions(text)).toHaveLength(1)
  expect(
    mentions("import { x } from './flows/index.ts'\nadd('deliverables', 'norm_fields')"),
  ).toEqual([])
})
