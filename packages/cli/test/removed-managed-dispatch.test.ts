import { expect, test } from 'bun:test'
import { operations } from '@raindown/core'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'

/** 中枢自己启动 agent 的那一套命令、选项与工具都已去掉（remove-managed-dispatch）：帮助里不再出现，按旧名调用是未知命令。 */
useIsolatedEnv()

const GONE = /托管|派工|节点|租约|执行器|managed|executor|\blease|\bnode\b/i

test('帮助里没有节点、托管任务与策略命令：总表和每条命令自己的帮助都不提', async () => {
  const table = (await runCli(['--help'], commands)).stdout
  const lines = table.split('\n')
  expect(lines.length).toBeGreaterThan(50)
  expect(lines.filter((l) => GONE.test(l) || /\bpolicy\b/.test(l))).toEqual([])
  for (const { name } of commands) {
    const { exitCode, stdout } = await runCli([...name.split(' '), '--help'], commands)
    expect([name, exitCode]).toEqual([name, 0])
    expect([name, stdout.split('\n').filter((l) => GONE.test(l))]).toEqual([name, []])
  }
})

test('旧命令是未知命令，旧选项是用法错误，旧工具不在操作表里', async () => {
  const run = async (...argv: string[]) => {
    const r = await runCli([...argv, '--json'], commands)
    return [argv.join(' '), r.exitCode, JSON.parse(r.stdout || r.stderr).error.code]
  }
  for (const argv of [
    ['node', 'start'],
    ['node', 'list'],
    ['policy', 'check'],
    ['policy', 'test'],
    ['task', 'create', '--goal', 'x'],
    ['task', 'unsubscribe', 't-1'],
    ['hub', 'token', 'issue'],
  ])
    expect(await run(...argv)).toEqual([argv.join(' '), 2, 'unknown_command'])
  for (const argv of [
    ['task', 'list', '--kind', 'managed'],
    ['task', 'list', '--pr', 'https://github.com/acme/demo/pull/7'],
    ['task', 'reply', 't-1', '--approve'],
    ['mcp', '--task', 't-1'],
  ])
    expect(await run(...argv)).toEqual([argv.join(' '), 2, 'invalid_arguments'])
  const names = operations.map((op) => op.name)
  for (const gone of ['task_create_managed', 'task_unsubscribe']) expect(names).not.toContain(gone)
})
