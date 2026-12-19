import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join, relative } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { REGISTERED } from '../../hub/test/delivery-fixtures.ts'
import { callJson, connect, initTempHome } from '../../mcp/test/helpers.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'

/**
 * 交付相关操作的本地校验错误不回显输入里的键（add-delivery-tasks D10，5B 验收必须改 2）：
 * 用已登记的测试值作未知顶层键、作结果单 fields 下的字段名并填对象，经命令行（普通输出与 --json）
 * 和直接 MCP 调用，整个错误都不含样本；退出码 2，记录请求的假中枢收到 0 次请求，数据目录不变。
 */

useIsolatedEnv({ home: true })
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

async function setup() {
  const home = await initTempHome('raindown-local-errors-')
  cleanups.push(() => rmSync(join(home, '..'), { recursive: true, force: true }))
  const requests: string[] = []
  const server: Server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      requests.push(`${req.method} ${req.url}`)
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({ ok: false, error: { kind: 'failure', code: 'stub', message: 'stub' } }),
      )
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())))
  const paths = raindownPaths(home)
  writeFileSync(paths.hubConfig, `port: ${(server.address() as { port: number }).port}\n`)
  mkdirSync(paths.state, { recursive: true })
  writeFileSync(paths.hubToken, `${'t'.repeat(43)}\n`)
  process.env.RAINDOWN_HOME = home
  return { home, requests }
}

function snapshot(root: string): Record<string, string> {
  const files: Record<string, string> = {}
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else files[relative(root, path)] = readFileSync(path, 'utf8')
    }
  }
  walk(root)
  return files
}

const base = {
  id: 't-20261220-000000-abcdef',
  claim_id: 'c-0123456789abcdef',
  status: 'ready',
  summary: '交了',
}

describe('本地校验错误不回显输入键', () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    [
      '未知顶层键',
      { ...base, fields: { output: '在这里' }, [REGISTERED]: '多出来的' },
      '另有 1 个不认识的字段',
    ],
    [
      'fields 下的字段名填对象',
      { ...base, fields: { output: '在这里', [REGISTERED]: { a: 1 } } },
      'fields.第 2 个字段',
    ],
  ]
  test.each(cases)(
    'raindown report --file（%s）：普通输出与 --json 都不含样本，退出码 2，不发请求',
    async (_name, body, expected) => {
      const { home, requests } = await setup()
      const file = join(home, '..', 'result.json')
      writeFileSync(file, JSON.stringify(body))
      const before = snapshot(home)
      const text = await runCli(['report', '--file', file], commands)
      expect(text.exitCode).toBe(2)
      expect(`${text.stdout}${text.stderr}`).not.toContain(REGISTERED)
      expect(text.stderr).toContain(expected)
      const json = await runCli(['report', '--file', file, '--json'], commands)
      expect(json.exitCode).toBe(2)
      expect(json.stdout).not.toContain(REGISTERED)
      const doc = JSON.parse(json.stdout)
      expect(doc.error.code).toBe('invalid_arguments')
      expect(doc.error.message).toContain(expected)
      // 详情是处理过的问题列表，不是原始 issues。
      for (const item of doc.error.details)
        expect(Object.keys(item).sort()).toEqual(['code', 'field', 'message'])
      expect(requests).toEqual([])
      expect(snapshot(home)).toEqual(before)
    },
  )

  test('MCP 直接调用 task_create（带托管字段与样本键）：保留改名提示，错误不含样本，不发请求', async () => {
    const { home, requests } = await setup()
    const before = snapshot(home)
    const client = await connect({ actor: 'claude', home })
    try {
      const { isError, doc } = await callJson(client, 'task_create', {
        goal: '整理周报',
        workspace: 'ws/product-res',
        role: 'dev',
        executor: 'fake',
        [REGISTERED]: 1,
      })
      expect(isError).toBe(true)
      expect(doc).toMatchObject({ ok: false, error: { code: 'invalid_arguments' } })
      const whole = JSON.stringify(doc)
      expect(whole).not.toContain(REGISTERED)
      expect(whole).toContain('task_create_managed')
      expect(whole).toContain('role、executor 不是这里的字段')
      expect(whole).toContain('另有 1 个不认识的字段')
    } finally {
      await client.close()
    }
    expect(requests).toEqual([])
    expect(snapshot(home)).toEqual(before)
  })

  test('缺参提示：签收缺提交编号、退回缺原因，给出中文的下一步写法', async () => {
    await setup()
    const accept = await runCli(['task', 'accept', 't-20261220-000000-abcdef'], commands)
    expect(accept.exitCode).toBe(2)
    expect(accept.stderr).toContain('先运行 raindown task show <任务编号> 查看结果单的提交编号')
    expect(accept.stderr).toContain('--submission-id')
    const ret = await runCli(
      ['task', 'return', 't-20261220-000000-abcdef', '--submission-id', 's-0123456789abcdef'],
      commands,
    )
    expect(ret.exitCode).toBe(2)
    expect(ret.stderr).toContain('原因写在任务编号后面')
    expect(ret.stderr).not.toContain('提交编号：先运行')
  })
})
