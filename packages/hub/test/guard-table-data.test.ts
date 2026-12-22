import { expect, test } from 'bun:test'
import { boundActor, ENDPOINTS, EVENT_TYPES, PENDING_ENDPOINTS } from '@raindown/core'
import {
  CALLER_LABELS,
  CALLERS,
  GUARD_TABLE,
  LIVE_CALLERS,
  PENDING_CALLERS,
  PENDING_GUARD_TABLE,
  renderGuardTable,
} from './guard-table.ts'

/**
 * 守卫表第九列（接入密钥）与预期表的数据核对（add-observations-and-triage 1A.9、D17）。
 * 真实中枢上的逐格比对在 role-visibility-guard.test.ts，挂载的双向守卫在 route-registry.test.ts。
 */

test('九列的顺序与 D17 一致；接入密钥一列：健康检查 200，其余 60 个已有接口一律 forbidden', () => {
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
  expect(keyCells).toHaveLength(61)
  expect(keyCells.filter((c) => c !== 'health 200' && !c.endsWith(' 403 forbidden'))).toEqual([])
  expect(GUARD_TABLE.health.key).toBe('200')
})

test('预期表 17 行、每行九格；按范围放行的新接口恰好 6 个，接入密钥只能写数据', () => {
  expect(Object.keys(PENDING_GUARD_TABLE).sort()).toEqual(Object.keys(PENDING_ENDPOINTS).sort())
  for (const r of Object.values(PENDING_GUARD_TABLE)) expect(Object.keys(r)).toEqual([...CALLERS])
  const scoped = Object.entries(PENDING_ENDPOINTS)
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
  const keyOk = Object.entries(PENDING_GUARD_TABLE)
    .filter(([, r]) => r.key !== '403 forbidden')
    .map(([n, r]) => `${n} ${r.key}`)
  expect(keyOk).toEqual(['data-put 200'])
  // 本人专用的都声明了 userOnly，且角色一律拒绝。
  for (const [name, def] of Object.entries(PENDING_ENDPOINTS)) {
    const only = 'userOnly' in def && def.userOnly === true
    expect(`${name} ${only}`).toBe(`${name} ${def.role === 'deny'}`)
  }
})

test('文档表只有已挂载的接口和能逐格比对的列：预期表的行与接入密钥一列都不出现', () => {
  if (
    ((EVENT_TYPES as readonly string[]).includes('observation.crossed') ||
      !boundActor.safeParse(['key', 'tok_' + '0'.repeat(12)].join(':')).success) &&
    PENDING_CALLERS.includes('key')
  )
    throw new Error(
      '1B 已接入观察事件或保留接入密钥身份，请在 guard-harness 接入密钥并从 PENDING_CALLERS 移除 key，实际核对第九列并重新生成文档',
    )
  expect(PENDING_CALLERS).toEqual(['key'])
  expect(LIVE_CALLERS).toEqual(CALLERS.filter((c) => c !== 'key'))
  const doc = renderGuardTable(ENDPOINTS)
  const lines = doc.split('\n')
  expect(lines).toHaveLength(2 + Object.keys(ENDPOINTS).length)
  expect(lines[0]?.includes('接入密钥')).toBe(false)
  const pendingShown = Object.keys(PENDING_ENDPOINTS).filter((n) => doc.includes(`\`${n}\``))
  expect(pendingShown).toEqual([])
  // 有人把预期表塞给生成函数：没有正式期望的行直接报错，不会悄悄生成。
  expect(() => renderGuardTable({ ...ENDPOINTS, ...PENDING_ENDPOINTS })).toThrow(
    '接口 data-put 没有写进守卫表：在 GUARD_TABLE 里加一行',
  )
})
