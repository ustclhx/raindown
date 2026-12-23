import { afterEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { operations } from '@raindown/core'
import { serve } from '../../hub/src/serve.ts'
import { resolveLeaseMcpOptions } from '../src/server.ts'
import { callJson, connect, initTempHome } from './helpers.ts'

const roots: string[] = []
const originalTokenFile = process.env.RAINDOWN_LEASE_TOKEN_FILE
afterEach(async () => {
  if (originalTokenFile === undefined) delete process.env.RAINDOWN_LEASE_TOKEN_FILE
  else process.env.RAINDOWN_LEASE_TOKEN_FILE = originalTokenFile
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

test('任务绑定只列只读知识、本任务详情与上报；隐藏操作不能调用', async () => {
  const client = await connect({
    actor: 'developer',
    binding: { kind: 'task', workspace: 'ws/demo', task: 'task-a' },
  })
  try {
    const { tools } = await client.listTools()
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'event_get',
      'kb_get',
      'kb_query',
      'kb_search',
      'raindown_report',
      'task_show',
    ])
    for (const name of [
      'task_create_managed',
      'task_cancel',
      'inbox_act',
      'kb_journal',
      'suggestion_list',
      'suggestion_show',
    ]) {
      expect(operations.some((op) => op.name === name)).toBe(true)
      expect(await callJson(client, name, {})).toMatchObject({
        isError: true,
        doc: { ok: false, error: { code: 'unknown_tool' } },
      })
    }
    for (const [name, args] of [
      ['task_show', { id: 'task-b' }],
      ['raindown_report', { id: 'task-b', status: 'progress', summary: '已有进展' }],
    ] as const) {
      expect(await callJson(client, name, args)).toMatchObject({
        isError: true,
        doc: { ok: false, error: { code: 'forbidden' } },
      })
    }
  } finally {
    await client.close()
  }
})

test('worker 写 journal：非派工会话写入记下实际角色；派工会话按名调用被拒、工具列表不变', async () => {
  const home = await initTempHome('raindown-mcp-journal-')
  roots.push(join(home, '..'))
  const reviewer = await connect({ actor: 'reviewer', home })
  const worker = await connect({
    actor: 'reviewer',
    home,
    binding: { kind: 'task', workspace: 'ws/demo', task: 'task-a' },
  })
  try {
    const written = await callJson(reviewer, 'kb_journal', {
      text: '审查结论已整理',
      workspace: 'ws/product-res',
    })
    expect(written.isError).toBe(false)
    const { file } = written.doc.data as { file: string }
    const text = await readFile(join(home, file), 'utf8')
    expect(text).toMatch(/^## \d{2}:\d{2}:\d{2} · reviewer · ws\/product-res$/m)
    expect(text).toContain('审查结论已整理')
    expect(
      await callJson(worker, 'kb_journal', { text: '不应写入', workspace: 'ws/demo' }),
    ).toMatchObject({
      isError: true,
      doc: { ok: false, error: { code: 'unknown_tool' } },
    })
    expect(await readFile(join(home, file), 'utf8')).toBe(text)
    expect((await worker.listTools()).tools.map((tool) => tool.name).sort()).toEqual([
      'event_get',
      'kb_get',
      'kb_query',
      'kb_search',
      'raindown_report',
      'task_show',
    ])
  } finally {
    await reviewer.close()
    await worker.close()
  }
})

test.each([undefined, { workspace: 'ws/demo', task: 'wake-a', replyOnly: true }])(
  'event_get仅在任务或唤醒绑定列出，worker上报仅任务绑定可用（binding=%j）',
  async (binding) => {
    const client = await connect({
      actor: binding ? 'supervisor' : 'developer',
      ...(binding ? { binding } : {}),
    })
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name)
      // 只给本人的操作在任何会话都不列出（D12）；inbox_act 按动作授权，照常列出。会话种类的筛法另见 binding.test.ts。
      expect(names).toEqual(
        operations
          .filter(
            (op) =>
              !op.userOnly &&
              op.name !== 'raindown_report' &&
              (op.name !== 'event_get' || binding !== undefined) &&
              // 只属于角色的 task_propose、kb_propose 都不列；主管会话另去掉数据源、采样与建议（add-observations-and-triage 6.1）。
              op.name !== 'task_propose' &&
              !op.roleOnly &&
              (binding === undefined ||
                ![
                  'source_list',
                  'data_put',
                  'data_query',
                  'suggestion_list',
                  'suggestion_show',
                ].includes(op.name)),
          )
          .map((op) => op.name),
      )
      expect(names).toContain('inbox_act')
      expect(names).not.toContain('task_reply')
      if (!binding)
        expect(await callJson(client, 'event_get', { seq: 1 })).toMatchObject({
          isError: true,
          doc: { error: { code: 'unknown_tool' } },
        })
      expect(
        await callJson(client, 'raindown_report', { status: 'progress', summary: '不应调用' }),
      ).toMatchObject({
        isError: true,
        doc: { error: { code: 'unknown_tool' } },
      })
    } finally {
      await client.close()
    }
  },
)

test('MCP 启动绑定以中枢响应为准，命令行仅核对，凭证失效就启动失败', async () => {
  const home = await mkdtemp(join(tmpdir(), 'raindown-mcp-binding-'))
  roots.push(home)
  await mkdir(join(home, 'config'))
  const tokenFile = join(home, 'lease.token')
  await writeFile(tokenFile, 'fls_test')
  process.env.RAINDOWN_LEASE_TOKEN_FILE = tokenFile
  let valid = true
  const hub = await serve(
    async (request) => {
      const path = new URL(request.url).pathname
      expect(request.headers.get('authorization')).toBe('Bearer fls_test')
      if (path === '/v1/tasks/task-a/report') {
        expect(await request.json()).toEqual({ status: 'progress', summary: '已有进展' })
        return Response.json({ ok: true, data: { seq: 10, attempt: 1 } })
      }
      expect(path).toBe('/v1/binding')
      return valid
        ? Response.json({
            ok: true,
            data: {
              kind: 'task',
              task: {
                actor: 'developer',
                task_id: 'task-a',
                workspace: 'ws/demo',
                lease_id: 'lease-a',
                attempt: 1,
              },
            },
          })
        : Response.json(
            {
              ok: false,
              error: { kind: 'failure', code: 'unauthorized', message: '未授权', retryable: false },
            },
            { status: 401 },
          )
    },
    { port: 0 },
  )
  try {
    await writeFile(join(home, 'config', 'hub.yaml'), `port: ${hub.port}\n`)
    const options = await resolveLeaseMcpOptions({
      actor: 'developer',
      home,
      binding: { task: 'task-a' },
    })
    expect(options).toMatchObject({
      binding: { kind: 'task', task: 'task-a', workspace: 'ws/demo' },
    })
    const client = await connect(options)
    try {
      expect(
        await callJson(client, 'raindown_report', { status: 'progress', summary: '已有进展' }),
      ).toMatchObject({ isError: false, doc: { ok: true, data: { seq: 10, attempt: 1 } } })
    } finally {
      await client.close()
    }
    await expect(
      resolveLeaseMcpOptions({ actor: 'developer', home, binding: { task: 'task-b' } }),
    ).rejects.toMatchObject({ error: { code: 'forbidden' } })
    valid = false
    await expect(resolveLeaseMcpOptions({ actor: 'developer', home })).rejects.toMatchObject({
      error: { code: 'unauthorized' },
    })
  } finally {
    await hub.close()
  }
})
