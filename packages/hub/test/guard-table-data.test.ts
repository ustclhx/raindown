import { expect, test } from 'bun:test'
import { ENDPOINTS, PENDING_ENDPOINTS } from '@raindown/core'
import {
  CALLER_LABELS,
  CALLERS,
  GUARD_TABLE,
  type GuardRow,
  PENDING_GUARD_TABLE,
  renderGuardTable,
  row,
} from './guard-table.ts'

/**
 * 守卫表第九列（接入密钥）与预期表的数据核对（add-observations-and-triage 1A.9、D17）。
 * 真实中枢上的逐格比对在 role-visibility-guard.test.ts，挂载的双向守卫在 route-registry.test.ts。
 */

test('九列的顺序与 D17 一致；接入密钥一列：健康检查与写数据 200，其余 77 个已有接口一律 forbidden', () => {
  expect(CALLERS.map((c) => CALLER_LABELS[c])).toEqual([
    '本人',
    '降级',
    '绑定',
    '节点',
    '唤醒',
    '派工',
    '角色',
    '接入密钥',
    '无令牌',
  ])
  const keyCells = Object.entries(GUARD_TABLE).map(([name, r]) => `${name} ${r.key}`)
  expect(keyCells).toHaveLength(81)
  expect(
    keyCells.filter(
      (c) => c !== 'health 200' && c !== 'data-put 200' && !c.endsWith(' 403 forbidden'),
    ),
  ).toEqual([])
  expect(GUARD_TABLE.health.key).toBe('200')
})

test('D17 的 17 个接口（第 8 节挂上日报后全部挂载、预期表为空）每行九格；按范围放行的恰好 6 个，接入密钥只能写数据', () => {
  expect(Object.keys(PENDING_GUARD_TABLE).sort()).toEqual(Object.keys(PENDING_ENDPOINTS).sort())
  const pendingGuards: Readonly<Record<string, GuardRow>> = PENDING_GUARD_TABLE
  for (const r of Object.values(pendingGuards)) expect(Object.keys(r)).toEqual([...CALLERS])
  const MOUNTED = [
    'data-put',
    'data-query',
    'sources-list',
    'sources-show',
    'sources-add',
    'sources-edit',
    'sources-remove',
    'source-keys-issue',
    'source-keys-revoke',
    'sources-probe',
    'task-evidence-recheck',
    'suggestions-create',
    'suggestions-list',
    'suggestions-show',
    'suggestions-approve',
    'suggestions-reject',
    'reports-daily',
  ] as const
  const all: Record<string, { role: string }> = {
    ...PENDING_ENDPOINTS,
    ...Object.fromEntries(MOUNTED.map((n) => [n, ENDPOINTS[n]])),
  }
  const guards = {
    ...pendingGuards,
    ...Object.fromEntries(MOUNTED.map((n) => [n, GUARD_TABLE[n]])),
  }
  expect(Object.keys(all)).toHaveLength(17)
  const scoped = Object.entries(all)
    .filter(([, d]) => d.role === 'scoped')
    .map(([n]) => n)
    .sort()
  expect(scoped).toEqual(
    [
      'data-put',
      'data-query',
      'sources-list',
      'suggestions-create',
      'suggestions-list',
      'suggestions-show',
    ].sort(),
  )
  const keyOk = Object.entries(guards)
    .filter(([, r]) => r.key !== '403 forbidden')
    .map(([n, r]) => `${n} ${r.key}`)
  expect(keyOk).toEqual(['data-put 200'])
  // 本人专用的都声明了 userOnly，且角色一律拒绝。
  for (const [name, def] of Object.entries(all)) {
    const only = 'userOnly' in def && def.userOnly === true
    expect(`${name} ${only}`).toBe(`${name} ${def.role === 'deny'}`)
  }
})

test('文档表九列都在、只有已挂载的接口：预期表的行不出现', () => {
  const doc = renderGuardTable(ENDPOINTS)
  const lines = doc.split('\n')
  expect(lines).toHaveLength(2 + Object.keys(ENDPOINTS).length)
  expect(lines[0]).toBe(`| 接口 | ${CALLERS.map((c) => CALLER_LABELS[c]).join(' | ')} |`)
  const pendingShown = Object.keys(PENDING_ENDPOINTS).filter((n) => doc.includes(`\`${n}\``))
  expect(pendingShown).toEqual([])
  // 有人把预期表塞给生成函数：没有正式期望的行直接报错，不会悄悄生成（预期表已空，用夹具行）。
  const later = { 'fixture-later': { method: 'GET', path: '/v1/fixture-later' } } as const
  expect(() => renderGuardTable({ ...ENDPOINTS, ...PENDING_ENDPOINTS, ...later })).toThrow(
    '接口 fixture-later 没有写进守卫表：在 GUARD_TABLE 里加一行',
  )
})

test('漏写第九格的一行：守卫表写不出来', () => {
  // 照旧写八格（漏了接入密钥那一格）：建行时直接报错，表里不会有缺格的行。
  const eight = CALLERS.slice(0, 8).map(() => '200')
  expect(() => row(...eight)).toThrow(`一行要 ${CALLERS.length} 格`)
  // 每一行都恰好九格、键顺序与列顺序相同。
  const short = Object.entries(GUARD_TABLE).filter(
    ([, r]) => Object.keys(r).join(',') !== CALLERS.join(','),
  )
  expect(short).toEqual([])
})
