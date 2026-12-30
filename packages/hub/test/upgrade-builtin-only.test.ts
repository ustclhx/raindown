import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { type Dirent, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import {
  BUILTIN_DELIVERABLES,
  builtinDeliverable,
  initRaindownHome,
  raindownPaths,
  readWorkspaceEntrySync,
} from '@raindown/core'
import { stringify } from 'yaml'
import { SHIPPED_GENERAL } from '../../core/test/shipped-general.ts'
import { entryRig, HERE } from './entry-rig.ts'
import { DONE, OWNER, openOldHome, said } from './old-home-fixtures.ts'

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

test('旧程序真的造出来的一份：不改任何文件，旧任务交得成，新任务建得了、交得成、签得了，体检没有要改写的', async () => {
  const o = await openOldHome('before-playbook-plain')
  closes.push(o.close)
  const { h, old, post, now, hand, secretOf } = o
  const { config } = raindownPaths(h.home)
  const files = () =>
    Object.fromEntries(
      (readdirSync(config, { recursive: true, withFileTypes: true }) as Dirent[])
        .filter(
          (f) =>
            f.isFile() &&
            /^(deliverables|principals|workspaces)/.test(relative(config, f.parentPath)),
        )
        .map((f) => join(f.parentPath, f.name))
        .map((f) => [relative(config, f), readFileSync(f, 'utf8')]),
    )
  const before = files()
  // 升级那段命令会再初始化一遍：也不动这些文件。
  expect((await initRaindownHome(h.home)).ok).toBe(true)

  for (const [name, status] of Object.entries(old.statuses))
    expect([name, (await now(name))[0]]).toEqual([name, status])
  expect(await hand('running')).toEqual(DONE)
  const signed = `/v1/tasks/${old.tasks.verifying}`
  const { delivery } = (await o.get(signed)).body.data
  const { submission_id } = delivery.submissions.at(-1)
  expect(said(await post(`${signed}/accept`, { submission_id }))).toBe('ok')

  const lead = { goal: '替他派的', workspace: 'ws/demo', assignee: 'aa', idempotency_key: 'k-1' }
  for (const [body, token, end] of [
    [{ goal: '新的', workspace: 'ws/demo' }, h.userToken, DONE],
    [{ goal: '亲自看', workspace: 'ws/demo', owner_sign_off: true }, h.userToken, OWNER],
    [lead, secretOf('lead'), DONE],
  ] as const) {
    const made = await post('/v1/delivery-tasks', body, token)
    expect(said(made)).toBe('ok')
    const task = made.body.data.task.id as string
    const got = await post(`/v1/tasks/${task}/claim`, {}, secretOf('aa'))
    old.tasks.new = task
    old.held.new = { role: 'aa', task, claim: got.body.data.claim.claim_id }
    expect(await hand('new')).toEqual([...end])
  }
  expect((await o.doctor()).ids.filter((id) => id.startsWith('retired'))).toEqual([])
  expect(files()).toEqual(before)
})
