import { afterAll, beforeAll, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tempHome } from './helpers.ts'
import {
  ENTRY_IDS,
  JOURNALS,
  runKbVisibilityCases,
  seedKbHome,
  TWENTY,
} from './kb-visibility-cases.ts'

/**
 * 知识可见范围按来源与项目集合（add-role-claims 4.5，knowledge-access"角色会话的知识经中枢读取""角色读不到日志"）：
 * 角色按项目集合过滤、不读日志；检索、字段查询、直接读三处结论一致；
 * Node 运行方式（node:sqlite）与 Bun 结果相同。
 */

let home: string
let result: Awaited<ReturnType<typeof runKbVisibilityCases>>

beforeAll(async () => {
  home = tempHome('raindown-kb-roles-')
  await seedKbHome(home)
  result = await runKbVisibilityCases(home)
})
afterAll(() => rmSync(dirname(home), { recursive: true, force: true }))

const notFound = (id: string) => `not_found:未找到条目：${id}`

test('参照覆盖到每一类归属：全局、单项目、显式 global、不是可信条目', () => {
  expect(result.scopes['internal/notes/none']).toEqual([])
  expect(result.scopes['internal/notes/demo']).toEqual(['ws/demo'])
  expect(result.scopes['internal/notes/global']).toEqual(['ws/global'])
  expect(result.scopes['internal/notes/bad']).toEqual(['?'])
})

test('角色 [ws/demo, ws/global]：检索不命中日志、直接读日志与不存在相同；条目三处结论一致', () => {
  const role = result.cases['role [ws/demo, ws/global]']
  if (!role) throw new Error('缺少用例')
  for (const id of JOURNALS) expect(role.get[id]).toBe(notFound(id))
  expect(role.journalBodies).toEqual({})
  const visible = ENTRY_IDS.filter((id) =>
    (result.scopes[id] ?? ['?']).every((ws) => ['ws/demo', 'ws/global'].includes(ws)),
  )
  expect(role.search).toEqual(visible)
  expect(role.query).toEqual(visible)
  for (const id of ENTRY_IDS)
    expect([id, role.get[id]]).toEqual([id, visible.includes(id) ? 'ok' : notFound(id)])
})

test('global 条目只在集合里有 ws/global 时可见；20 个项目的角色三处结论一致', () => {
  const noGlobal = result.cases['role [ws/demo]']
  expect(noGlobal?.search).toEqual(['internal/notes/demo', 'internal/repos/demo'])
  expect(noGlobal?.get['internal/notes/none']).toBe(notFound('internal/notes/none'))
  expect(noGlobal?.get['internal/notes/global']).toBe(notFound('internal/notes/global'))
  const many = result.cases['role 20 个项目']
  if (!many) throw new Error('缺少用例')
  expect(TWENTY).toHaveLength(20)
  const visible = ENTRY_IDS.filter((id) => many.get[id] === 'ok')
  expect(many.search).toEqual(visible)
  expect(many.query).toEqual(visible)
  expect(visible).toEqual([
    'internal/notes/demo',
    'internal/notes/global',
    'internal/notes/none',
    'internal/notes/w18',
    'internal/repos/demo',
  ])
  for (const id of JOURNALS) expect(many.get[id]).toBe(notFound(id))
})

test('Node 运行方式（node:sqlite）：独立建库跑同一组用例，结果与 Bun 相同', () => {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-kb-node-'))
  try {
    const mod = pathToFileURL(join(import.meta.dir, 'kb-visibility-cases.ts')).href
    const script = `
      const { seedKbHome, runKbVisibilityCases } = await import(${JSON.stringify(mod)})
      const home = ${JSON.stringify(join(dir, 'home'))}
      await seedKbHome(home)
      console.log(JSON.stringify(await runKbVisibilityCases(home)))
    `
    const res = spawnSync('node', ['--no-warnings', '--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: { ...process.env, RAINDOWN_HOME: join(dir, 'home') },
    })
    expect(res.error).toBeUndefined()
    expect(res.status, res.stderr).toBe(0)
    expect(JSON.parse(res.stdout.trim())).toEqual(JSON.parse(JSON.stringify(result)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)
