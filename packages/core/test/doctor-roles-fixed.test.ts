import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stringify } from 'yaml'
import {
  type DoctorOptions,
  type DoctorReport,
  fail,
  initRaindownHome,
  runDoctor,
} from '../src/index.ts'
import { doctorOptions } from './doctor-helpers.ts'

/**
 * doctor 报告角色文件的冲突（add-observations-and-triage 5.5；role-identity "手改出冲突的文件"
 * "手改 reads_external"）：能力冲突由文件校验报 `can`；与第一次签发时固定的值不一致由中枢状态报
 * 文件与字段。
 */

let root: string
let home: string
const file = (id: string) => join(home, 'config', 'principals', `${id}.yaml`)
const BASE = { name: '角色', kind: 'automated', owner: 'user', workspaces: ['ws/demo'], can: [] }

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'raindown-doctor-fixed-'))
  home = join(root, 'home')
  const init = await initRaindownHome(home)
  if (!init.ok) throw new Error(init.error.message)
  mkdirSync(join(home, 'config', 'workspaces'), { recursive: true })
  writeFileSync(
    join(home, 'config', 'workspaces', 'demo.yaml'),
    stringify({ id: 'demo', kind: 'product', name: 'demo', description: '测试', repos: [] }),
  )
  mkdirSync(join(home, 'config', 'principals'), { recursive: true })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const checksOf = async (o: DoctorOptions = {}) => {
  const report = await runDoctor(home, 'RAINDOWN_HOME', doctorOptions(home, o))
  return (report.ok ? report.data : (report.error.details as DoctorReport)).checks
}

test('手改出冲突的文件：能读外部内容的角色加了"建任务"，doctor 报告文件与 can 字段', async () => {
  writeFileSync(
    file('feed-reader'),
    stringify({ ...BASE, reads_external: true, can: ['task_create'] }),
  )
  const check = (await checksOf()).find((c) => c.id === 'principal.feed-reader')
  expect(check?.ok).toBe(false)
  expect(check?.message.includes('config/principals/feed-reader.yaml') ?? false).toBe(true)
  expect(check?.message.includes('can：能读外部内容的角色不能开“建任务”') ?? false).toBe(true)
  expect(check?.hint?.includes('role_unavailable') ?? false).toBe(true)
})

test('手改 reads_external：中枢状态报出与签发时不一致的字段，doctor 报告文件与字段；没冲突、中枢没运行都不报', async () => {
  writeFileSync(file('aa'), stringify({ ...BASE, reads_external: true }))
  let calls = 0
  const conflicts = await checksOf({
    roleConflicts: async () => {
      calls++
      return {
        ok: true as const,
        data: {
          role_conflicts: [
            { role: 'aa', file: 'config/principals/aa.yaml', field: 'reads_external' as const },
          ],
        },
      }
    },
  })
  expect(calls).toBe(1)
  const hit = conflicts.find((c) => c.id === 'principal.aa.reads_external')
  expect([hit?.ok, hit?.severity]).toEqual([false, 'error'])
  expect(hit?.message.includes('config/principals/aa.yaml 的 reads_external 字段') ?? false).toBe(
    true,
  )
  // 文件本身合法：文件校验那一行仍是合法。
  expect(conflicts.find((c) => c.id === 'principal.aa')?.ok).toBe(true)

  const clean = await checksOf({
    roleConflicts: async () => ({ ok: true as const, data: { role_conflicts: [] } }),
  })
  expect(clean.some((c) => c.id.startsWith('principal.aa.'))).toBe(false)
  const down = await checksOf({
    roleConflicts: async () => fail('retryable', 'hub_unavailable', '没有运行'),
  })
  expect(down.some((c) => c.id.startsWith('principal.aa.'))).toBe(false)
})
