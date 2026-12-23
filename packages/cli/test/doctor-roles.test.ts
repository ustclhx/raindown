import { expect, test } from 'bun:test'
import { fail, type HubClient, ok } from '@raindown/core'
import { managedTaskRoles } from '../src/commands/doctor.ts'

type ListTasks = HubClient['listTasks']

/** 按 offset 分页的假中枢：第一页 500 条都是 `old`，第二页才有 `dev`。 */
const pages = (second: Awaited<ReturnType<ListTasks>>, offsets: number[]) => ({
  listTasks: (async (input) => {
    const offset = Number(input?.offset ?? 0)
    offsets.push(offset)
    return offset === 0 ? page('old', 500) : second
  }) as ListTasks,
})
const page = (role: string, count: number) =>
  ok({
    tasks: Array.from({ length: count }, () => ({ contract: { kind: 'managed', role } })),
  }) as unknown as Awaited<ReturnType<ListTasks>>

test('托管任务超过一页：每一页用过的执行配置都算上', async () => {
  const offsets: number[] = []
  expect(await managedTaskRoles(pages(page('dev', 1), offsets))).toEqual(ok(['old', 'dev']))
  expect(offsets).toEqual([0, 500])
})

test('后面的页查不到时，已经查到的照样算', async () => {
  const down = fail('retryable', 'hub_unavailable', '离线')
  expect(await managedTaskRoles(pages(down, []))).toEqual(ok(['old']))
  expect(await managedTaskRoles({ listTasks: async () => down })).toEqual(down)
})
