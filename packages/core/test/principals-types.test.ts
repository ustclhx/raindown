import { describe, expect, test } from 'bun:test'
import {
  jsonSchemas,
  PRINCIPAL_RESERVED_IDS,
  parseRoleActor,
  principalFile,
  principalId,
  ROLE_TOKEN_PREFIX,
  roleActor,
} from '../src/index.ts'

/** 角色文件模式与身份写法（add-role-claims D2、D3、0A.1）。加载、写入与生效在第 2 节测。 */

const valid = {
  name: '评审助手',
  kind: 'human',
  owner: 'user',
  workspaces: ['ws/demo'],
  can: [],
}

const problems = (input: unknown) =>
  principalFile.safeParse(input).error?.issues.map((i) => i.path.join('.')) ?? []

describe('角色文件模式', () => {
  test('合法文件；领取时长缺省 120 分钟，缺 reads_external 按 false', () => {
    expect<unknown>(principalFile.parse(valid)).toEqual({
      ...valid,
      claim_minutes: 120,
      reads_external: false,
    })
    expect(
      principalFile.parse({ ...valid, kind: 'automated', can: ['task_create'], claim_minutes: 5 })
        .claim_minutes,
    ).toBe(5)
  })

  test('格式严格：未知键与各字段的范围', () => {
    expect(problems({ ...valid, extra: 1 })).toEqual([''])
    expect(problems({ ...valid, name: '' })).toEqual(['name'])
    expect(problems({ ...valid, name: '字'.repeat(40) })).toEqual([])
    expect(problems({ ...valid, name: '字'.repeat(41) })).toEqual(['name'])
    expect(problems({ ...valid, kind: 'robot' })).toEqual(['kind'])
    expect(problems({ ...valid, owner: 'alice' })).toEqual(['owner'])
    expect(problems({ ...valid, workspaces: [] })).toEqual(['workspaces'])
    expect(problems({ ...valid, workspaces: ['ws/demo', 'ws/demo'] })).toEqual(['workspaces'])
    expect(problems({ ...valid, workspaces: ['demo'] })).toEqual(['workspaces.0'])
    const many = Array.from({ length: 64 }, (_, i) => `ws/p${i}`)
    expect(problems({ ...valid, workspaces: many })).toEqual([])
    expect(problems({ ...valid, workspaces: [...many, 'ws/p64'] })).toEqual(['workspaces'])
    expect(problems({ ...valid, can: ['task_claim'] })).toEqual(['can.0'])
    expect(problems({ ...valid, can: ['task_create', 'task_create'] })).toEqual(['can'])
    expect(problems({ ...valid, claim_minutes: 4 })).toEqual(['claim_minutes'])
    expect(problems({ ...valid, claim_minutes: 10_080 })).toEqual([])
    expect(problems({ ...valid, claim_minutes: 10_081 })).toEqual(['claim_minutes'])
    expect(problems({ ...valid, claim_minutes: 7.5 })).toEqual(['claim_minutes'])
    const { can: _can, ...noCan } = valid
    expect(problems(noCan)).toEqual(['can'])
  })

  test('导出为 schemas/config/principal.schema.json（input 形态，领取时长可省略）', () => {
    const schema = jsonSchemas()['config/principal.schema.json'] as {
      required?: string[]
      properties: Record<string, Record<string, unknown>>
    }
    expect(schema.required?.sort()).toEqual(['can', 'kind', 'name', 'owner', 'workspaces'])
    // 运行时的自定义校验在导出的模式里也有机器可检查的限制。
    expect(schema.properties.name).toMatchObject({ minLength: 1, maxLength: 40 })
    expect(schema.properties.workspaces).toMatchObject({
      minItems: 1,
      maxItems: 64,
      uniqueItems: true,
    })
    expect(schema.properties.can).toMatchObject({ uniqueItems: true })
  })
})

describe('角色标识与身份', () => {
  test('标识：2–24 个小写字母、数字或连字符，以字母开头；不能是保留身份或子命令名', () => {
    for (const id of ['ab', 'bot-a', 'claude-helper', `a${'b'.repeat(23)}`]) {
      expect(principalId.safeParse(id).success).toBe(true)
    }
    for (const id of ['a', 'Bot', '1bot', '-bot', 'bot_a', `a${'b'.repeat(24)}`, 'role:x']) {
      expect(principalId.safeParse(id).success).toBe(false)
    }
    expect([...PRINCIPAL_RESERVED_IDS].sort()).toEqual<string[]>(
      [
        'user',
        'hub',
        'scheduler',
        'policy',
        'unknown',
        'supervisor',
        'list',
        'show',
        'add',
        'edit',
        'remove',
        'credential',
        'config',
        'trial',
        'start',
      ].sort(),
    )
    for (const id of PRINCIPAL_RESERVED_IDS) expect(principalId.safeParse(id).success).toBe(false)
  })

  test('身份写成 role:<标识>；只有合法标识能解析回来', () => {
    expect(roleActor('bot-a')).toBe('role:bot-a')
    expect(parseRoleActor('role:bot-a')).toBe('bot-a')
    expect(parseRoleActor('role:Bot')).toBeNull()
    expect(parseRoleActor('role:trial')).toBeNull()
    expect(parseRoleActor('bot-a')).toBeNull()
    expect(parseRoleActor('user')).toBeNull()
    expect(ROLE_TOKEN_PREFIX).toBe('fhr_')
  })
})
