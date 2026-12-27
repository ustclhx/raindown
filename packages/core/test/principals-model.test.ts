import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createPrincipal,
  editPrincipal,
  initRaindownHome,
  loadPrincipal,
  sameModel,
} from '../src/index.ts'

/** 角色用的是什么模型（add-flows 1.4、D7；role-registry）：使用者填，旧文件一个字不变。 */

let root: string
let home: string
const file = (id: string) => join(home, 'config', 'principals', `${id}.yaml`)
const noEvidence = () => null
const base = { name: '示例', kind: 'automated' as const, workspaces: ['ws/demo'] }

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'raindown-model-'))
  home = join(root, 'home')
  const init = await initRaindownHome(home)
  if (!init.ok) throw new Error(init.error.message)
  for (const dir of ['workspaces', 'principals'])
    mkdirSync(join(home, 'config', dir), { recursive: true })
  writeFileSync(
    join(home, 'config', 'workspaces', 'demo.yaml'),
    'id: demo\nkind: product\nname: demo\ndescription: 测试\nrepos: []\n',
  )
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const model = async (id: string) => {
  const r = await loadPrincipal(home, id)
  return r.ok ? r.data.model : r.error.code
}

test('旧文件没有这一项：读出来不带，改别的、再改回来逐字节相同', async () => {
  await createPrincipal(home, 'aa', base, noEvidence)
  const before = readFileSync(file('aa'), 'utf8')
  expect(before).not.toContain('model')
  const loaded = await loadPrincipal(home, 'aa')
  expect(loaded.ok && 'model' in loaded.data).toBe(false)
  for (const name of ['改名', '示例'])
    expect((await editPrincipal(home, 'aa', { name }, noEvidence)).ok).toBe(true)
  expect(readFileSync(file('aa'), 'utf8')).toBe(before)
  // 填上再清掉，也回到原样。
  expect((await editPrincipal(home, 'aa', { model: 'model-a' }, noEvidence)).ok).toBe(true)
  expect(await model('aa')).toBe('model-a')
  expect((await editPrincipal(home, 'aa', { name: '示例' }, noEvidence)).ok).toBe(true)
  expect(await model('aa')).toBe('model-a')
  expect((await editPrincipal(home, 'aa', { model: ' ' }, noEvidence)).ok).toBe(true)
  expect(readFileSync(file('aa'), 'utf8')).toBe(before)
})

test('新建时能写；太长、像密钥的不收，说明里不带写了什么', async () => {
  expect((await createPrincipal(home, 'aa', { ...base, model: 'model-a' }, noEvidence)).ok).toBe(
    true,
  )
  expect(await model('aa')).toBe('model-a')
  const secret = ['sk-', 'ant-api03-', 'Ab3'.repeat(12)].join('')
  for (const bad of ['字'.repeat(61), secret]) {
    const r = await editPrincipal(home, 'aa', { model: bad }, noEvidence)
    expect(r).toMatchObject({ ok: false, error: { code: 'invalid_role' } })
    expect(JSON.stringify(r)).toContain('model')
    expect(JSON.stringify(r)).not.toContain(bad)
    expect(await model('aa')).toBe('model-a')
  }
  expect((await editPrincipal(home, 'aa', { model: '字'.repeat(60) }, noEvidence)).ok).toBe(true)
})

test('比较时不管首尾空白和大小写，其余逐字比', () => {
  expect(sameModel(' Model-A ', 'model-a')).toBe(true)
  expect(sameModel('model-a', 'model-a-2')).toBe(false)
  expect(sameModel('model a', 'model-a')).toBe(false)
})
