/**
 * 故意失败的测试（add-bot-access 任务表"失败的测试把凭据或响应原文打进公开日志"），由
 * `mcp-entry-errors.test.ts` 用 `bun test <本文件>` 在子进程里跑：响应正文里确实带着运行时随机标记，
 * 请求里带着角色凭据，断言按本节的写法先算布尔值再断言并且一定失败。父进程捕获全部输出（含异常栈），
 * 核对退出码非零、出现固定的失败标签、没有标记、凭据和凭据摘要。文件名不以 `.test.ts` 结尾，不会被全量测试收集。
 */
import { afterAll, expect, test } from 'bun:test'
import { sha256Hex } from '../../src/index.ts'
import { AA, type EntryHub, roleSecret, startEntryHub, toolDoc } from '../mcp-entry-fixtures.ts'
import { cleanRoots } from '../roles-fixtures.ts'

const marker = process.env.RAINDOWN_ENTRY_PROBE_MARKER ?? ''
if (marker === '') throw new Error('缺少标记')
const roots: string[] = []
let h: EntryHub | undefined
afterAll(async () => {
  await h?.hub.stop()
  cleanRoots(roots)
})

test('entry-probe-expected-failure', async () => {
  h = await startEntryHub(roots)
  const secret = roleSecret(AA)
  const digest = sha256Hex(secret)
  // 任务目标里带标记：网络入口读这张任务，响应正文里就有它。
  const created = await h.user('/v1/delivery-tasks', {
    goal: `周报 ${marker}`,
    workspace: 'ws/demo',
  })
  const id = created.body.data.task.id as string
  const r = await h.rpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'task_show', arguments: { id, section: 'contract' } },
  })
  const doc = toolDoc(r.json())
  // 走到了这里、响应里确实有标记（只打印布尔值，父进程据此确认失败出自下面的断言，而不是准备阶段）。
  console.error(`entry-probe-reached ${doc.isError === false && r.text.includes(marker)}`)
  // 正文、凭据、摘要都在手边；按本节写法只把比较结果交给 expect，并故意期望一个不成立的结果。
  const sameAsSomethingElse = `${r.text}${secret}${digest}` === `other-${marker}`
  expect([doc.isError, r.text.includes(marker), sameAsSomethingElse]).toEqual([false, true, true])
})
