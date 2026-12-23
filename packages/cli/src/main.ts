#!/usr/bin/env bun
import { once } from 'node:events'
import { commands } from './commands/index.ts'
import { runCli } from './run.ts'

const out = await runCli(process.argv.slice(2), commands)
// 大列表写入管道可能只写出一部分就返回，等剩余字节送出再退出。
if (out.stdout && !process.stdout.write(out.stdout)) await once(process.stdout, 'drain')
if (out.stderr && !process.stderr.write(out.stderr)) await once(process.stderr, 'drain')
process.exit(out.exitCode)
