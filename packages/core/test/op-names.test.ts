import { describe, expect, test } from 'bun:test'
import { operations } from '../src/ops/index.ts'

/**
 * 操作名守卫（add-role-claims 0A.8）：每个操作都会成为一个 MCP 工具，工具名的格式在各家工具里不一样宽，
 * 这里按最窄的规则收紧。
 */
const OP_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/

function opNameProblems(names: readonly string[]): string[] {
  return names
    .filter((name) => !OP_NAME_RE.test(name))
    .map(
      (name) =>
        `操作名 ${name} 会成为 MCP 工具名，只能用小写字母、数字和下划线，以字母开头，不超过 32 个字符`,
    )
}

describe('操作名守卫', () => {
  test('全部操作的名字都合规', () => {
    expect(operations.length).toBeGreaterThan(0)
    expect(opNameProblems(operations.map((op) => op.name))).toEqual([])
  })

  test('不合规的名字逐个报出，并写明规则', () => {
    const tooLong = `a${'b'.repeat(32)}`
    expect(opNameProblems(['role-list', 'Role_list', '_list', '1list', tooLong, 'ok_32'])).toEqual(
      ['role-list', 'Role_list', '_list', '1list', tooLong].map(
        (name) =>
          `操作名 ${name} 会成为 MCP 工具名，只能用小写字母、数字和下划线，以字母开头，不超过 32 个字符`,
      ),
    )
    // 恰好 32 个字符可以。
    expect(opNameProblems([`a${'b'.repeat(31)}`])).toEqual([])
  })
})
