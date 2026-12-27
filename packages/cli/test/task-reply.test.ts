import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { rm, writeFile } from 'node:fs/promises'
import { HubClient, invokeOperation, type Result, raindownPaths, taskReplyOp } from '@raindown/core'
import { type RunningHub, runHub } from '@raindown/hub'
import { askedSeq } from '../../hub/test/asked-seq.ts'
import { callJson, connect, initTempHome } from '../../mcp/test/helpers.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'

/**
 * `task_reply` 操作（task-interaction spec）：只给本人；答的是哪一问要写明。
 * 真实中枢（随机端口），临时 RAINDOWN_HOME，不碰 ~/raindown-home。答复成功的整条链路见 delivery-cli.test.ts。
 */
useIsolatedEnv()

let home: string
let hub: RunningHub
let savedHome: string | undefined

function data<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(JSON.stringify(r.error))
  return r.data
}
const client = () => new HubClient({ home, actor: 'user' })

beforeAll(async () => {
  home = await initTempHome('raindown-task-reply-')
  savedHome = process.env.RAINDOWN_HOME
  process.env.RAINDOWN_HOME = home
  hub = data(await runHub({ home, port: 0, logger: { info() {}, warn() {}, error() {} } as never }))
  await writeFile(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
})

afterAll(async () => {
  await hub?.stop()
  if (savedHome === undefined) delete process.env.RAINDOWN_HOME
  else process.env.RAINDOWN_HOME = savedHome
  await rm(home, { recursive: true, force: true })
})

const run = async (...args: string[]) => {
  const out = await runCli([...args, '--json'], commands)
  return { code: out.exitCode, doc: JSON.parse(out.stdout) }
}

/** 本人建并领一张任务；`ask` 时再提一个问题。 */
async function claimed(ask: boolean): Promise<string> {
  const id = (await run('task', 'new', '回复测试', '--workspace', 'ws/product-res')).doc.data.task
    .id as string
  const claim_id = (await run('task', 'claim', id)).doc.data.claim.claim_id as string
  if (ask) {
    data(
      await client().request(
        'tasks-report',
        {
          claim_id,
          status: 'question',
          summary: '拿不准',
          question: '要基于哪个分支？',
          options: [
            { label: 'main', description: '主分支' },
            { label: 'next', description: '下一版' },
          ],
          recommended: 'main',
        },
        { id },
      ),
    )
  }
  return id
}
const events = async (id: string) => data(await client().showTask(id)).events

describe('task_reply', () => {
  test('对进行中的任务回复：not_blocked，账本不新增事件', async () => {
    const id = await claimed(false)
    const before = (await events(id)).length
    const r = await run('task', 'reply', id, '好的', '--block-seq', '1')
    expect([r.code, r.doc.error.code]).toEqual([1, 'not_blocked'])
    expect((await events(id)).length).toBe(before)
  })

  test('用法错误：没写内容、没写是哪一问、以前的批准和驳回选项', async () => {
    for (const args of [
      ['--block-seq', '1'],
      ['好的'],
      ['--approve', '--block-seq', '1'],
      ['--deny', '不要', '--block-seq', '1'],
    ]) {
      const r = await run('task', 'reply', 't-x', ...args)
      expect([args.join(' '), r.code]).toEqual([args.join(' '), 2])
    }
  })

  test('防止 AI 自己答自己：MCP 不提供 task_reply，--actor 非 user 拒绝，中枢同样校验', async () => {
    const id = await claimed(true)
    const block_seq = askedSeq(await events(id))
    const before = (await events(id)).length
    const mcp = await connect({ home, actor: 'agent:worker' })
    try {
      // 只给本人的操作（D12）：不列出，按名调用是 unknown_tool。
      expect((await mcp.listTools()).tools.map((t) => t.name)).not.toContain('task_reply')
      const r = await callJson(mcp, 'task_reply', { id, text: 'main', block_seq })
      expect(r.doc).toMatchObject({ ok: false, error: { code: 'unknown_tool' } })
    } finally {
      await mcp.close()
    }
    const viaCli = await run(
      'task',
      'reply',
      id,
      'main',
      '--block-seq',
      String(block_seq),
      '--actor',
      'agent:worker',
    )
    expect([viaCli.code, viaCli.doc.error.code]).toEqual([1, 'user_only'])
    // 绕过操作直接调用中枢：中枢也拒绝非 user 的回复。
    const direct = await new HubClient({ home, actor: 'agent:worker' }).replyTask(id, {
      block_seq,
      text: 'main',
    })
    expect(direct.ok ? 'ok' : direct.error.code).toBe('user_only')
    expect((await events(id)).length).toBe(before)
    // 本人可以答。
    const viaOp = await invokeOperation(
      taskReplyOp,
      { id, text: '用 main 分支', block_seq },
      { home, actor: 'user', via: 'cli' },
    )
    expect(viaOp.ok).toBe(true)
    const shown = data(await client().showTask(id))
    expect([shown.task.status, shown.replies]).toMatchObject([
      'running',
      [{ state: 'delivered', by: 'user', text: '用 main 分支' }],
    ])
  })
})
