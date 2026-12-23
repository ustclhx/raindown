#!/usr/bin/env bun
import { once } from 'node:events'
import { commands } from './commands/index.ts'
import { devCopyRefusal, legacyHomeNotice, runCli } from './run.ts'

const refusal = devCopyRefusal()
if (refusal) {
  process.stderr.write(refusal)
  process.exit(2)
}

const out = await runCli(process.argv.slice(2), commands)
// 大列表写入管道可能只写出一部分就返回，等剩余字节送出再退出。
if (out.stdout && !process.stdout.write(out.stdout)) await once(process.stdout, 'drain')
const stderr = out.stderr + (await legacyHomeNotice(out))
if (stderr && !process.stderr.write(stderr)) await once(process.stderr, 'drain')
process.exit(out.exitCode)
