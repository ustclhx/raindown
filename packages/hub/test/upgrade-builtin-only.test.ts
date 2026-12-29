import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  BUILTIN_DELIVERABLES,
  builtinDeliverable,
  raindownPaths,
  readWorkspaceEntrySync,
} from '@raindown/core'
import { stringify } from 'yaml'
import { SHIPPED_GENERAL } from '../../core/test/shipped-general.ts'
import { entryRig, HERE } from './entry-rig.ts'

setDefaultTimeout(30_000)
const closes: (() => unknown)[] = []
afterEach(async () => {
  for (const close of closes.splice(0)) await close()
})

test('升级前只用自带设置：三份约定文件和写着 general 的总入口原样留着，照常派活、建任务，用自带的通用约定', async () => {
  const s = await entryRig()
  closes.push(s.close)
  const { config } = raindownPaths(s.env.home)
  const dir = join(config, 'deliverables')
  mkdirSync(dir)
  for (const name of BUILTIN_DELIVERABLES)
    writeFileSync(
      join(dir, `${name}.yaml`),
      name === 'general' ? SHIPPED_GENERAL : stringify(builtinDeliverable(name).spec),
    )
  // 现在存总入口不再写这一项，旧文件里的照原样补上。
  const project = join(config, 'workspaces', `${HERE.slice('ws/'.length)}.yaml`)
  writeFileSync(project, `${readFileSync(project, 'utf8')}  deliverable: general\n`)
  const files = () =>
    [...readdirSync(dir).map((f) => join(dir, f)), project].map((f) => readFileSync(f, 'utf8'))
  const before = files()
  expect(before.at(-1)).toContain('deliverable: general')
  expect(readWorkspaceEntrySync(s.env.home, HERE)?.entry?.deliverable).toBe('general')

  // 当面交代的、在对话里派出去的，都照旧。
  const relayed = await s.relay()
  expect(relayed.status).toBeLessThan(300)
  const { task } = await s.withTask()
  for (const id of [relayed.body.data.task.id as string, task])
    expect(s.store.getTask(id)?.deliverable?.name).toBe('general')
  expect(files()).toEqual(before)
})
