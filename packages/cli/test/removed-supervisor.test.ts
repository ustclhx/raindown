import { expect, test } from 'bun:test'
import { operations } from '@raindown/core'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'

/** 旧主管的命令、工具与说明都已去掉（remove-supervisor 第 8 节）：帮助里不再出现，按旧名调用是未知命令。 */
useIsolatedEnv()

const GONE = /\bask\b|supervisor|主管|唤醒|提案/

test('帮助里没有 ask、supervisor：总表和每条命令自己的帮助都不提', async () => {
  const table = (await runCli(['--help'], commands)).stdout
  const lines = table.split('\n')
  expect(lines.length).toBeGreaterThan(50)
  expect(lines.filter((l) => GONE.test(l))).toEqual([])
  for (const { name } of commands) {
    const { exitCode, stdout } = await runCli([...name.split(' '), '--help'], commands)
    expect([name, exitCode]).toEqual([name, 0])
    expect([name, stdout.split('\n').filter((l) => GONE.test(l))]).toEqual([name, []])
  }
})

test('旧命令是未知命令，旧工具不在操作表里', async () => {
  for (const argv of [
    ['ask', '用哪个？'],
    ['supervisor', 'wake', 'ws/demo'],
    ['supervisor', 'status'],
    ['supervisor', 'report'],
  ]) {
    const r = await runCli([...argv, '--json'], commands)
    expect([argv.join(' '), r.exitCode, JSON.parse(r.stdout || r.stderr).error.code]).toEqual([
      argv.join(' '),
      2,
      'unknown_command',
    ])
  }
  const names = operations.map((op) => op.name)
  for (const gone of [
    'ask_user',
    'task_respond',
    'supervisor_task_propose',
    'decision_review',
    'patrol_report',
    'pr_merge_request',
  ])
    expect(names).not.toContain(gone)
})
