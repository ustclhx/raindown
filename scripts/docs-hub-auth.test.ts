import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { ENDPOINTS } from '../packages/core/src/index.ts'

/**
 * `docs/hub-auth.md` 的"身份 × 接口"表必须和守卫测试 `hub/test/role-visibility-guard.test.ts` 的 `GUARD_TABLE`
 * 逐格一致，接口清单和 `ENDPOINTS` 一一对应（add-role-claims 11.5）。
 * 改了接口或守卫表，请照守卫表同步改文档里的表；这个测试只负责发现不一致。
 */

const CONSTS: Record<string, string> = {
  F: '403 forbidden',
  SD: '403 scope_denied',
  RN: '403 remote_not_allowed',
  UO: '403 user_only',
  U: '401 unauthorized',
  BAD: '400 invalid_arguments',
}
const COLUMNS = 9
const HEADER = '| 接口 | 本人 | 降级 | 绑定 | 节点 | 远程 | 唤醒 | 派工 | 角色 | 无令牌 |'
const SYNC_HINT = '请对照 GUARD_TABLE 同步 docs/hub-auth.md 中的这一行'

function addRow<T>(out: Record<string, T>, name: string, value: T, where: string) {
  if (name in out) throw new Error(`${where}里的接口 ${name} 出现了不止一行`)
  out[name] = value
}

/** 从守卫测试的源码里读出 `GUARD_TABLE` 每一行的九格。 */
function guardTable(): Record<string, string[]> {
  const src = readFileSync(
    new URL('../packages/hub/test/role-visibility-guard.test.ts', import.meta.url),
    'utf8',
  )
  const start = src.indexOf('const GUARD_TABLE')
  const body = src.slice(start, src.indexOf('\n}\n', start))
  const out: Record<string, string[]> = {}
  for (const m of body.matchAll(/^\s+(?:'([a-z-]+)'|([a-z-]+)): row\((.*)\),\s*$/gm)) {
    const cells = [...(m[3] ?? '').matchAll(/'([^']*)'|([A-Z]+)/g)].map((c) =>
      c[1] !== undefined ? c[1] : (CONSTS[c[2] as string] as string),
    )
    addRow(out, (m[1] ?? m[2]) as string, cells, 'GUARD_TABLE')
  }
  return out
}

/** 从文档里读出表的每一行：接口名、方法与路由、九格。 */
function docTable(): Record<string, { route: string; cells: string[] }> {
  const text = readFileSync(new URL('../docs/hub-auth.md', import.meta.url), 'utf8')
  const out: Record<string, { route: string; cells: string[] }> = {}
  for (const line of text.split('\n')) {
    const m = line.match(/^\| `([a-z-]+)`<br>`([A-Z]+ [^`]+)` \| (.*) \|$/)
    if (!m) continue
    const cells = (m[3] as string).split(' | ').map((c) => c.replace(/^`|`$/g, ''))
    addRow(out, m[1] as string, { route: m[2] as string, cells }, 'docs/hub-auth.md 的表')
  }
  return out
}

test('hub-auth.md 的"身份 × 接口"表与 GUARD_TABLE 逐格一致，接口与 ENDPOINTS 一一对应', () => {
  const text = readFileSync(new URL('../docs/hub-auth.md', import.meta.url), 'utf8')
  expect(
    text.split('\n'),
    `列头与守卫表的列顺序不一致：${SYNC_HINT.replace('这一行', '列头')}`,
  ).toContain(HEADER)
  const guard = guardTable()
  const doc = docTable()
  const names = Object.keys(ENDPOINTS).sort()
  expect(Object.keys(guard).sort(), '守卫表和 ENDPOINTS 的接口清单不一致').toEqual(names)
  expect(
    Object.keys(doc).sort(),
    '文档里的表和 ENDPOINTS 的接口清单不一致：照守卫表补齐或删除',
  ).toEqual(names)
  for (const name of names) {
    const def = ENDPOINTS[name as keyof typeof ENDPOINTS] as { method: string; path: string }
    expect(doc[name]?.route, `${name} 的方法或路径不对：${SYNC_HINT}`).toBe(
      `${def.method} ${def.path}`,
    )
    expect(guard[name]).toHaveLength(COLUMNS)
    expect(doc[name]?.cells, `${name} 这一行和守卫表不一致：${SYNC_HINT}`).toEqual(guard[name])
  }
})
