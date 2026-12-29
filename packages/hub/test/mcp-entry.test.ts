import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { ENDPOINTS } from '@raindown/core'
import { Hono } from 'hono'
import { ENTRY_AUTH_TEXT, MCP_BODY_MAX, MCP_ENTRY_PATH } from '../src/mcp-entry/index.ts'
import { mountedRoutes, staticRouteKeys } from '../src/server/auth.ts'
import * as bodyReader from '../src/server/body.ts'
import { entryInFile } from './entry-file.ts'
import {
  AA,
  ACCEPT,
  BB,
  callMsg,
  credId,
  type EntryHub,
  keepAliveClient,
  roleSecret,
  startEntryHub,
  toolDoc,
} from './mcp-entry-fixtures.ts'
import {
  boundRecord,
  boundSecret,
  cleanRoots,
  principalPath,
  roleRecord,
} from './roles-fixtures.ts'

/**
 * MCP 网络入口（add-bot-access 第 2 节；role-network-entry 的路径与传输、格式检查、只接受角色凭据、
 * 撤销、来源检查；role-visibility "表外挂了第二个网络入口""经网络入口绕到本人接口"）。
 * 都在真实挂载、真实监听的中枢上发请求。"被拒"一律同时断言交给角色服务的次数和内部请求数为 0；
 * 每组有正向对照。出错与日志、超时见 mcp-entry-errors.test.ts，按工具的内部路由见 mcp-entry-routing.test.ts。
 */

const roots: string[] = []
const hubs: EntryHub[] = []
afterAll(async () => {
  for (const h of hubs.splice(0)) await h.hub.stop()
  cleanRoots(roots)
})
const start = async (o: Parameters<typeof startEntryHub>[1] = {}) => {
  const h = await startEntryHub(roots, o)
  hubs.push(h)
  return h
}

const INIT = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'entry-test', version: '0' },
  },
}
const LIST = { jsonrpc: '2.0', id: 'req-1', method: 'tools/list' }
const SIX = ['task_list', 'task_claim', 'task_show', 'raindown_report', 'kb_search', 'kb_get']
const marker = () => `mk${crypto.randomUUID().replaceAll('-', '')}`

/** 发一次请求后，交给角色服务的次数与内部请求数的增量。 */
async function counted<T>(h: EntryHub, fn: () => Promise<T>) {
  const handled = h.handled()
  const internal = h.internal.length
  const result = await fn()
  return { result, handled: h.handled() - handled, internal: h.internal.length - internal }
}

describe('路径与传输', () => {
  test('角色连上：initialize 200 JSON、通知 202 空体无类型、tools/list 非空；都没有会话编号', async () => {
    const h = await start()
    const init = await h.rpc(INIT)
    const note = await h.rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })
    const list = await h.rpc(LIST)
    expect([init.status, init.headers.get('content-type')]).toEqual([200, 'application/json'])
    expect(init.json().result.protocolVersion).toBe('2025-11-25')
    expect([note.status, note.text.length, note.headers.get('content-type')]).toEqual([
      202,
      0,
      null,
    ])
    expect([list.status, list.headers.get('content-type')]).toEqual([200, 'application/json'])
    expect(list.json().result.tools.map((t: { name: string }) => t.name)).toEqual(SIX)
    for (const r of [init, note, list]) expect(r.headers.has('mcp-session-id')).toBe(false)
  })

  test('拉流：GET 405 method_not_allowed，带 Allow: POST；不交给角色服务', async () => {
    const h = await start()
    const { result: res, handled } = await counted(h, () =>
      fetch(`${h.hub.url}/v1/mcp`, {
        headers: { Authorization: `Bearer ${roleSecret(AA)}`, Accept: ACCEPT },
      }),
    )
    const body = (await res.json()) as { error: { code: string } }
    expect([res.status, body.error.code, res.headers.get('allow'), handled]).toEqual([
      405,
      'method_not_allowed',
      'POST',
      0,
    ])
  })

  test('路径与接口表一致', () => {
    expect([ENDPOINTS.mcp.path, ENDPOINTS['mcp-stream'].path]).toEqual([
      MCP_ENTRY_PATH,
      MCP_ENTRY_PATH,
    ])
  })

  test('精确路径：尾斜杠与不同大小写不是网络入口（/v1 下角色 403 forbidden、本人 404；/V1 下都 404），也不做来源检查', async () => {
    const h = await start()
    const got: string[] = []
    for (const path of ['/v1/mcp/', '/v1/MCP', '/V1/MCP']) {
      for (const [who, token] of [
        ['role', roleSecret(AA)],
        ['user', h.userToken],
      ] as const) {
        for (const origin of [undefined, 'http://evil.example']) {
          const res = await fetch(`${h.hub.url}${path}`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              Accept: ACCEPT,
              ...(origin ? { Origin: origin } : {}),
            },
            body: JSON.stringify(LIST),
          })
          const code = ((await res.json()) as { error?: { code?: string } }).error?.code
          got.push(`${path} ${who} ${origin ? 'origin' : '-'} ${res.status} ${code}`)
        }
      }
    }
    // /v1 下的变体：先认证，角色命中不到模板 403、本人 404；/V1/MCP 不在 /v1/* 下，没有任何处理，谁来都是 404。
    expect(got).toEqual([
      ...['/v1/mcp/', '/v1/MCP', '/V1/MCP'].flatMap((p) => {
        const role = p.startsWith('/v1/') ? '403 forbidden' : '404 not_found'
        return [
          `${p} role - ${role}`,
          `${p} role origin ${role}`,
          `${p} user - 404 not_found`,
          `${p} user origin 404 not_found`,
        ]
      }),
    ])
    expect(h.handled()).toBe(0)
  })
})

describe('格式检查（入口自己判，开发包只收到合法的单条消息）', () => {
  test('各种格式错误：状态码与机器码、不交给角色服务、不发内部请求、不回显标记串；已知长度超限一个字节也不读', async () => {
    const h = await start()
    const mk = marker()
    const big = `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"pad":"${'x'.repeat(3 * 1024 * 1024)}"}}`
    const chunkSize = 64 * 1024
    const chunked = () => {
      let sent = 0
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 3 * 1024 * 1024) return controller.close()
          sent += chunkSize
          controller.enqueue(new Uint8Array(chunkSize).fill(0x20))
        },
      })
    }
    const cases: [string, Parameters<EntryHub['rpc']>[1], unknown, number, string | number][] = [
      [
        'text/plain',
        { headers: { 'Content-Type': 'text/plain' } },
        LIST,
        415,
        'unsupported_media_type',
      ],
      ['只接受 JSON', { headers: { Accept: 'application/json' } }, LIST, 406, 'not_acceptable'],
      ['声明长度 3 MiB', { raw: big }, null, 413, 'body_too_large'],
      ['分块 3 MiB', { raw: chunked() }, null, 413, 'body_too_large'],
      ['坏 JSON', { raw: `{"jsonrpc":"2.0","method":"${mk}"` }, null, 400, 'invalid_arguments'],
      ['批量数组', {}, [LIST, { ...LIST, id: 2 }], 400, 'invalid_arguments'],
      ['缺 jsonrpc', {}, { id: 1, method: 'tools/list' }, 400, 'invalid_arguments'],
      ['params 为数组', {}, { ...LIST, params: [mk] }, 400, 'invalid_arguments'],
      ['params 为 null', {}, { ...LIST, params: null }, 400, 'invalid_arguments'],
      [
        '不支持的版本头',
        { headers: { 'MCP-Protocol-Version': `2099-${mk}` } },
        LIST,
        400,
        // 规范给版本不认识另定了码（add-bot-connect D10），所以是 JSON-RPC 的错误，没有 ok 字段。
        -32022,
      ],
    ]
    // 请求头就不对的、声明长度就超限的：请求体一个字节都不读（服务端 bodyUsed）；其余要读了才知道错。
    const unread = new Set(['text/plain', '只接受 JSON', '声明长度 3 MiB', '不支持的版本头'])
    const got: string[] = []
    const want: string[] = []
    for (const [what, o, body, status, code] of cases) {
      const before = h.traces.length
      const { result: r, handled, internal } = await counted(h, () => h.rpc(body, o))
      const doc = r.json()
      const trace = h.traces.slice(before)
      got.push(
        `${what} ${r.status} ${doc.ok} ${doc.error?.code} ${handled} ${internal} ${r.text.includes(mk)} 读体 ${trace[0]?.body_used}`,
      )
      want.push(
        `${what} ${status} ${typeof code === 'number' ? undefined : false} ${code} 0 0 false 读体 ${!unread.has(what)}`,
      )
      expect([what, trace.length]).toEqual([what, 1])
      if (what === '声明长度 3 MiB') expect(trace[0]?.body_bytes).toBe(0)
      if (what === '分块 3 MiB') {
        const bytes = trace[0]?.body_bytes ?? -1
        expect([bytes > MCP_BODY_MAX, bytes <= MCP_BODY_MAX + chunkSize]).toEqual([true, true])
      }
    }
    expect(got).toEqual(want)
  })

  test('方法与方法参数不对：200 JSON-RPC 错误、固定文字、带回 id，不交给开发包', async () => {
    const h = await start()
    const mk = marker()
    const cases = [
      [{ jsonrpc: '2.0', id: 'req-1', method: `x/${mk}` }, -32601, '没有这个方法'],
      [
        { jsonrpc: '2.0', id: 'req-1', method: 'tools/list', params: { cursor: 7 } },
        -32602,
        '参数格式不对',
      ],
      [
        {
          jsonrpc: '2.0',
          id: 'req-1',
          method: 'tools/call',
          params: { name: 42, arguments: { mk } },
        },
        -32602,
        '参数格式不对',
      ],
    ] as const
    for (const [body, code, message] of cases) {
      const { result: r, handled, internal } = await counted(h, () => h.rpc(body))
      // 先算"整份回复是否等于预期"再断言：失败时不把回复正文打出来。
      const expected = { jsonrpc: '2.0', id: 'req-1', error: { code, message } }
      expect([
        r.status,
        JSON.stringify(r.json()) === JSON.stringify(expected),
        handled,
        internal,
        r.text.includes(mk),
      ]).toEqual([200, true, 0, 0, false])
    }
  })

  test('通知：已知的交给开发包回 202 空体；不处理的通知直接 202、不交给角色服务', async () => {
    const h = await start()
    const known = await counted(h, () =>
      h.rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    )
    const other = await counted(h, () =>
      h.rpc({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } }),
    )
    expect([known.result.status, known.result.text.length, known.handled]).toEqual([202, 0, 1])
    expect([other.result.status, other.result.text.length, other.handled]).toEqual([202, 0, 0])
    expect(other.result.headers.get('content-type')).toBeNull()
  })

  test('合法边界：恰好 2 MiB 的 tools/call（task_list，空白补齐）执行一次、返回预期清单', async () => {
    const h = await start()
    const created = await h.user('/v1/delivery-tasks', { goal: '整理周报', workspace: 'ws/demo' })
    const id = created.body.data.task.id as string
    const compact = JSON.stringify(callMsg('task_list', {}, 'big-1'))
    const raw = `${compact.slice(0, -1)}${' '.repeat(MCP_BODY_MAX - Buffer.byteLength(compact))}}`
    expect(Buffer.byteLength(raw)).toBe(MCP_BODY_MAX)
    const { result: r, handled, internal } = await counted(h, () => h.rpc(null, { raw }))
    expect([r.status, handled, internal]).toEqual([200, 1, 1])
    expect(h.internal.at(-1)?.path).toBe('/v1/tasks?chats=true&runs=true')
    const doc = toolDoc(r.json())
    expect([doc.isError, doc.body.data.tasks.map((t: { id: string }) => t.id)]).toEqual([
      false,
      [id],
    ])
    // 正向对照：多一个字节就是 413，不执行。
    const over = await counted(h, () => h.rpc(null, { raw: `${raw} ` }))
    expect([over.result.status, over.handled, over.internal]).toEqual([413, 0, 0])
  })
})

describe('只接受角色凭据', () => {
  test('使用者令牌：403 forbidden 固定说明，不读请求体、不交给角色服务、不发内部请求；不带令牌 401', async () => {
    const h = await start()
    for (const [token, status, code] of [
      [h.userToken, 403, 'forbidden'],
      [null, 401, 'unauthorized'],
    ] as const) {
      const before = h.traces.length
      const {
        result: r,
        handled,
        internal,
      } = await counted(h, () => h.rpc(callMsg('task_list'), { token }))
      const trace = h.traces.slice(before)
      // 没读请求体：服务端请求对象的请求体流没被任何代码碰过（bodyUsed）。
      const message = r.json().error.message
      const fixed = code === 'forbidden' ? '网络入口只接受角色凭据' : '未授权'
      expect([
        r.status,
        r.json().error.code,
        message === fixed,
        handled,
        internal,
        trace.length,
        trace[0]?.body_used,
      ]).toEqual([status, code, true, 0, 0, 1, false])
    }
    // 正向对照：角色凭据读了请求体、交给了角色服务。
    const ok = await counted(h, () => h.rpc(callMsg('task_list')))
    expect([ok.result.status, ok.handled, ok.internal]).toEqual([200, 1, 1])
    expect([h.traces.at(-1)?.body_used, (h.traces.at(-1)?.body_bytes ?? 0) > 0]).toEqual([
      true,
      true,
    ])
  })

  test('角色文件不在 403 role_unavailable；别的角色的预期角色头 role_mismatch；声明别的身份 actor_mismatch', async () => {
    const h = await start()
    const cases: [string, Parameters<EntryHub['rpc']>[1], number, string][] = [
      ['预期角色头', { headers: { 'X-Raindown-Expect-Role': 'bb' } }, 403, 'role_mismatch'],
      ['声明身份', { headers: { 'X-Raindown-Actor': 'claude' } }, 403, 'actor_mismatch'],
    ]
    for (const [what, o, status, code] of cases) {
      const { result: r, handled } = await counted(h, () => h.rpc(LIST, o))
      const fixed = r.json().error.message === ENTRY_AUTH_TEXT[code]
      expect([what, r.status, r.json().error.code, fixed, handled]).toEqual([
        what,
        status,
        code,
        true,
        0,
      ])
    }
    rmSync(principalPath(h.home, 'aa'))
    const gone = await counted(h, () => h.rpc(LIST))
    expect([
      gone.result.status,
      gone.result.json().error.code,
      gone.result.json().error.message === ENTRY_AUTH_TEXT.role_unavailable,
      gone.handled,
    ]).toEqual([403, 'role_unavailable', true, 0])
    // 正向对照：bb 照常。
    expect((await h.rpc(LIST, { token: roleSecret(BB) })).status).toBe(200)
  })

  test('普通绑定令牌（历史记录夹具）也被拒：403 forbidden，不交给角色服务', async () => {
    const h = await start({
      registry: [roleRecord(AA, 'aa', 'automated'), boundRecord(9, 'codex')],
    })
    const { result: r, handled } = await counted(h, () => h.rpc(LIST, { token: boundSecret(9) }))
    expect([r.status, r.json().error.code, handled]).toEqual([403, 'forbidden', 0])
  })
})

describe('来源检查', () => {
  test('带 Origin（四种）：403 origin_not_allowed、没有 Access-Control-*、凭据最近使用时间不变；/v1/tasks 照旧', async () => {
    const h = await start()
    const lastUsed = async () => {
      const r = await h.user('/v1/roles/aa')
      return (r.body.data.credentials as { id: string; last_used_at: string | null }[]).find(
        (x) => x.id === credId(AA),
      )?.last_used_at
    }
    expect((await h.rpc(LIST)).status).toBe(200)
    const before = await lastUsed()
    expect(typeof before).toBe('string')
    await Bun.sleep(20)
    const origins = ['http://evil.example', 'null', '', `http://127.0.0.1:${h.hub.port}`]
    for (const origin of origins) {
      const { result: r, handled } = await counted(h, () =>
        h.rpc(LIST, { headers: { Origin: origin } }),
      )
      const ac = [...r.headers.keys()].filter((k) => k.toLowerCase().startsWith('access-control-'))
      expect([JSON.stringify(origin), r.status, r.json().error.code, ac, handled]).toEqual([
        JSON.stringify(origin),
        403,
        'origin_not_allowed',
        [],
        0,
      ])
    }
    expect(h.traces.slice(-4).map((t) => t.has_origin)).toEqual([true, true, true, true])
    expect(await lastUsed()).toBe(before)
    // 别的路径带 Origin 行为不变：角色读任务列表照常 200。
    for (const origin of origins) {
      const res = await fetch(`${h.hub.url}/v1/tasks`, {
        headers: { Authorization: `Bearer ${roleSecret(AA)}`, Origin: origin },
      })
      expect([origin, res.status]).toEqual([origin, 200])
    }
    // 正向对照：不带 Origin 的请求会更新最近使用时间。
    await Bun.sleep(20)
    expect((await h.rpc(LIST)).status).toBe(200)
    expect((await lastUsed()) !== before).toBe(true)
  })

  test('网页会话不能当凭据：只带 Cookie 401；Cookie 加角色凭据、不带 Origin 200', async () => {
    const h = await start()
    const code = await h.user('/v1/ui/login-code', {})
    const login = await fetch(`${h.hub.url}${code.body.data.login_path}`, { redirect: 'manual' })
    const value = /raindown_ui_session=([^;]+)/.exec(login.headers.get('set-cookie') ?? '')?.[1]
    expect(typeof value).toBe('string')
    const cookie = `raindown_ui_session=${value}`
    // 正向对照：这个 Cookie 在网页上确实有效。
    expect(
      (await fetch(`${h.hub.url}/ui/inbox`, { headers: { Cookie: cookie }, redirect: 'manual' }))
        .status,
    ).toBe(200)
    const only = await counted(h, () => h.rpc(LIST, { token: null, headers: { Cookie: cookie } }))
    expect([only.result.status, only.result.json().error.code, only.handled]).toEqual([
      401,
      'unauthorized',
      0,
    ])
    const both = await h.rpc(LIST, { headers: { Cookie: cookie } })
    expect(both.status).toBe(200)
  })

  test('不检查 Host：不同的 Host 结果相同', async () => {
    const h = await start()
    const got: string[] = []
    for (const host of [`127.0.0.1:${h.hub.port}`, 'bot.tailnet.example', 'localhost']) {
      const r = await h.rpc(LIST, { headers: { Host: host } })
      got.push(`${r.status} ${r.json().result?.tools?.length}`)
    }
    expect(got).toEqual(['200 6', '200 6', '200 6'])
  })
})

describe('撤销', () => {
  test('同一连接上撤销：撤销前 task_list 成功，撤销后同一个套接字上 401（服务端连接端口相同）', async () => {
    const h = await start()
    const client = keepAliveClient(h.hub.port)
    try {
      const first = await client.send(roleSecret(AA), callMsg('task_list'))
      const firstTrace = h.traces.at(-1)
      expect([first.status, toolDoc(JSON.parse(first.text)).isError]).toEqual([200, false])
      const revoked = await h.user(`/v1/role-credentials/${credId(AA)}/revoke`, {})
      expect(revoked.status).toBe(200)
      const second = await client.send(roleSecret(AA), callMsg('task_list'))
      const secondTrace = h.traces.at(-1)
      expect([second.status, JSON.parse(second.text).error.code]).toEqual([401, 'unauthorized'])
      expect(typeof firstTrace?.peer_port).toBe('number')
      expect(secondTrace?.peer_port).toBe(firstTrace?.peer_port as number)
      // 服务端连接端口就是这个套接字的本地端口。
      expect(firstTrace?.peer_port).toBe(client.socket.localPort as number)
    } finally {
      client.socket.destroy()
    }
  })

  test('调用进行中撤销：外层认证之后、内部 tasks-report 发出之前撤销，内部 401、工具 unauthorized、没有新结果单', async () => {
    const h = await start()
    const created = await h.user('/v1/delivery-tasks', { goal: '整理周报', workspace: 'ws/demo' })
    const id = created.body.data.task.id as string
    const claimed = toolDoc((await h.rpc(callMsg('task_claim', { id }))).json())
    const claimId = claimed.body.data.claim.claim_id as string
    const report = {
      id,
      claim_id: claimId,
      status: 'ready',
      summary: '整理好了',
      fields: { output: '周报正文' },
    }
    const statuses: number[] = []
    h.setInternal(async (request, next) => {
      if (new URL(request.url).pathname.endsWith('/report')) {
        expect((await h.user(`/v1/role-credentials/${credId(AA)}/revoke`, {})).status).toBe(200)
      }
      const res = await next(request)
      statuses.push(res.status)
      return res
    })
    try {
      const r = toolDoc((await h.rpc(callMsg('raindown_report', report))).json())
      expect([r.isError, r.body.error.code, statuses]).toEqual([true, 'unauthorized', [401]])
    } finally {
      h.setInternal(undefined)
    }
    const events = (await h.user(`/v1/tasks/${id}`)).body.data.events as { type: string }[]
    expect(events.map((e) => e.type)).not.toContain('task.submitted')
    expect(events.map((e) => e.type)).toContain('task.claimed')
  })

  test('调用进行中撤销：内部请求读完请求体之后才撤销，上报接口的复核同样拒绝；正向对照不撤销时交单成功', async () => {
    const h = await start()
    const run = async (revoke: boolean) => {
      const created = await h.user('/v1/delivery-tasks', { goal: '整理周报', workspace: 'ws/demo' })
      const id = created.body.data.task.id as string
      const claimed = toolDoc(
        (
          await h.rpc(callMsg('task_claim', { id }), { token: roleSecret(revoke ? AA : BB) })
        ).json(),
      )
      const claimId = claimed.body.data.claim.claim_id as string
      let revokedAt = -1
      let pulls = 0
      h.setInternal(async (request, next) => {
        if (!revoke || !new URL(request.url).pathname.endsWith('/report')) return next(request)
        // 请求体分两次交出：第一次交出全部内容；中枢要读第二次（确认读完）时才撤销再结束。中枢的认证在读请求体之前，
        // 所以能读到第二次就说明认证已经通过；读完之后的复核必须拒绝。高水位为 0：只在中枢读的时候才交。
        const bytes = new Uint8Array(await request.arrayBuffer())
        const body = new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              pulls++
              if (pulls === 1) return controller.enqueue(bytes)
              const res = await h.user(`/v1/role-credentials/${credId(AA)}/revoke`, {})
              revokedAt = res.status
              controller.close()
            },
          },
          { highWaterMark: 0 },
        )
        return next(
          new Request(request.url, {
            method: request.method,
            headers: request.headers,
            body,
            duplex: 'half',
          }),
        )
      })
      try {
        const r = toolDoc(
          (
            await h.rpc(
              callMsg('raindown_report', {
                id,
                claim_id: claimId,
                status: 'ready',
                summary: '整理好了',
                fields: { output: '周报正文' },
              }),
              { token: roleSecret(revoke ? AA : BB) },
            )
          ).json(),
        )
        const events = (await h.user(`/v1/tasks/${id}`)).body.data.events as { type: string }[]
        return {
          isError: r.isError,
          code: r.body.error?.code,
          revokedAt,
          pulls,
          submitted: events.some((e) => e.type === 'task.submitted'),
        }
      } finally {
        h.setInternal(undefined)
      }
    }
    expect(await run(false)).toEqual({
      isError: false,
      code: undefined,
      revokedAt: -1,
      pulls: 0,
      submitted: true,
    })
    expect(await run(true)).toEqual({
      isError: true,
      code: 'unauthorized',
      revokedAt: 200,
      pulls: 2,
      submitted: false,
    })
  })
})

/**
 * 外层请求体分两段发：第一段马上发，等入口开始读请求体（初次认证已经结束）、`between` 做完（撤销、改能力）再发第二段，
 * 所以 `between` 落在"外层认证之后、请求体读完之前"。诊断记录里服务端请求体被读过（`body_used`）且读到了全部字节，
 * 说明拒绝或结果出自读完请求体之后，而不是认证层。
 */
function twoPart(body: unknown, between: () => Promise<void>) {
  const text = JSON.stringify(body)
  const cut = Math.floor(text.length / 2)
  const enc = new TextEncoder()
  let step = 0
  // 入口开始读请求体（初次认证已经结束）时给信号，不靠固定等待猜时序。
  let signal!: () => void
  const reading = new Promise<void>((resolve) => {
    signal = resolve
  })
  const original = bodyReader.readLimitedBody
  const spy = spyOn(bodyReader, 'readLimitedBody').mockImplementation((c, max) => {
    if (c.req.path === MCP_ENTRY_PATH) {
      spy.mockRestore()
      signal()
    }
    return original(c, max)
  })
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      step++
      if (step === 1) return controller.enqueue(enc.encode(text.slice(0, cut)))
      await reading
      await between()
      controller.enqueue(enc.encode(text.slice(cut)))
      controller.close()
    },
  })
}

describe('读完请求体后的角色复核（在消息检查之后、交给角色服务之前）', () => {
  test('读请求体期间撤销：合法 tools/list 401（固定说明，读完了请求体）；同时消息也坏时先报消息错误', async () => {
    const h = await start({
      principals: {
        aa: { name: '甲', kind: 'automated', workspaces: ['ws/demo'] },
        bb: { name: '乙', kind: 'automated', workspaces: ['ws/demo'] },
      },
    })
    const run = async (token: string, body: unknown, revoke: string | null) => {
      const before = h.traces.length
      const { result: r, handled } = await counted(h, () =>
        h.rpc(null, {
          token,
          raw: twoPart(body, async () => {
            if (revoke) {
              const res = await h.user(`/v1/role-credentials/${revoke}/revoke`, {})
              if (res.status !== 200) throw new Error('撤销失败')
            }
          }),
        }),
      )
      const t = h.traces.slice(before)[0]
      const doc = r.json()
      return [
        `${r.status} ${doc.error?.code ?? '-'}`,
        `固定 ${doc.error === undefined || doc.error.message === '未授权' || doc.error.message === '不是合法的 MCP 请求'}`,
        `读完 ${t?.body_used === true && t?.body_bytes === Buffer.byteLength(JSON.stringify(body))}`,
        `处理 ${handled}`,
      ].join('，')
    }
    const badEnvelope = { jsonrpc: '2.0', id: 'req-1' }
    // 正向对照：不撤销，合法清单 200。
    expect(await run(roleSecret(AA), LIST, null)).toBe('200 -，固定 true，读完 true，处理 1')
    // 撤销 aa：读完请求体后的复核拒绝。
    expect(await run(roleSecret(AA), LIST, credId(AA))).toBe(
      '401 unauthorized，固定 true，读完 true，处理 0',
    )
    // 撤销 bb、消息也坏：先报消息错误。
    expect(await run(roleSecret(BB), badEnvelope, credId(BB))).toBe(
      '400 invalid_arguments，固定 true，读完 true，处理 0',
    )
    // 下一次请求：两份凭据都已撤销，认证层就拒绝，不读请求体。
    const next = await counted(h, () => h.rpc(LIST, { token: roleSecret(BB) }))
    expect([next.result.status, h.traces.at(-1)?.body_used, next.handled]).toEqual([401, false, 0])
  })

  test('读请求体期间开了建任务能力：这一次的 tools/list 就是更新后的清单', async () => {
    const h = await start()
    const names = (r: Awaited<ReturnType<EntryHub['rpc']>>) =>
      JSON.stringify(r.json().result?.tools?.map((t: { name: string }) => t.name))
    // 正向对照：中途什么都不改，清单是六个。
    const same = await h.rpc(null, { raw: twoPart(LIST, async () => {}) })
    expect(names(same) === JSON.stringify(SIX)).toBe(true)
    const changed = await h.rpc(null, {
      raw: twoPart(LIST, async () => {
        const res = await h.user('/v1/roles/aa', { can: ['task_create'] })
        if (res.status !== 200) throw new Error('改能力失败')
      }),
    })
    const t = h.traces.at(-1)
    expect([
      changed.status,
      names(changed) === JSON.stringify([...SIX, 'task_create']),
      t?.body_used,
    ]).toEqual([200, true, true])
  })
})

describe('同一套工具、能力与撤销互不影响', () => {
  test('开了建任务能力后不重连：清单里有 task_create，能直接调用', async () => {
    const h = await start()
    const names = async () =>
      (await h.rpc(LIST)).json().result.tools.map((t: { name: string }) => t.name)
    expect(await names()).toEqual(SIX)
    expect((await h.user('/v1/roles/aa', { can: ['task_create'] })).status).toBe(200)
    expect(await names()).toEqual([...SIX, 'task_create'])
    entryInFile(h.home, 'ws/demo', 'aa')
    const r = toolDoc(
      (
        await h.rpc(
          callMsg('task_create', {
            goal: '整理周报',
            workspace: 'ws/demo',
            assignee: 'bb',
            idempotency_key: 'k1',
          }),
        )
      ).json(),
    )
    expect([r.isError, typeof r.body.data.task.id]).toEqual([false, 'string'])
  })

  test('两个角色同时连：收回 aa 的建任务能力、撤销 bb 的凭据；aa 下一次清单没有 task_create，bb 下一次 401', async () => {
    const h = await start({
      principals: {
        aa: { name: '甲', kind: 'automated', workspaces: ['ws/demo'], can: ['task_create'] },
        bb: { name: '乙', kind: 'automated', workspaces: ['ws/demo'] },
      },
    })
    const [a1, b1] = await Promise.all([h.rpc(LIST), h.rpc(LIST, { token: roleSecret(BB) })])
    const names = (r: Awaited<ReturnType<EntryHub['rpc']>>) =>
      r.json().result.tools.map((t: { name: string }) => t.name)
    expect([names(a1), names(b1)]).toEqual([[...SIX, 'task_create'], SIX])
    // 两个调用期间改能力、撤销：同时发出、同时进行。
    h.setInternal(async (request, next) => {
      if (request.headers.get('x-raindown-expect-role') === 'aa') {
        await h.user('/v1/roles/aa', { can: [] })
        await h.user(`/v1/role-credentials/${credId(BB)}/revoke`, {})
      }
      return next(request)
    })
    try {
      const [a2, b2] = await Promise.all([
        h.rpc(callMsg('task_list')),
        h.rpc(callMsg('task_list', {}, 2), { token: roleSecret(BB) }),
      ])
      expect([a2.status, toolDoc(a2.json()).isError]).toEqual([200, false])
      // bb 的这一次可能在撤销前后：只要求是 200 的结果或撤销后的 unauthorized。
      expect([200].includes(b2.status)).toBe(true)
    } finally {
      h.setInternal(undefined)
    }
    const [a3, b3] = await Promise.all([h.rpc(LIST), h.rpc(LIST, { token: roleSecret(BB) })])
    expect(names(a3)).toEqual(SIX)
    expect([b3.status, b3.json().error.code]).toEqual([401, 'unauthorized'])
    // aa 照常能用。
    expect(toolDoc((await h.rpc(callMsg('task_list'))).json()).isError).toBe(false)
  })

  test('经网络入口绕到本人接口：task_accept 是 unknown_tool（固定文字），直接请求签收 403 forbidden；账本序号都不变', async () => {
    const h = await start()
    const created = await h.user('/v1/delivery-tasks', { goal: '整理周报', workspace: 'ws/demo' })
    const id = created.body.data.task.id as string
    const seq = async () => (await h.user('/v1/health')).body.data.ledger_seq as number
    const s0 = await seq()
    const { result: r, internal } = await counted(h, () => h.rpc(callMsg('task_accept', { id })))
    const doc = toolDoc(r.json())
    expect([
      doc.isError,
      doc.body.error.code,
      doc.body.error.message === '没有这个工具',
      internal,
    ]).toEqual([true, 'unknown_tool', true, 0])
    expect(r.text.includes('task_accept')).toBe(false)
    const direct = await fetch(`${h.hub.url}/v1/tasks/${id}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${roleSecret(AA)}`, 'Content-Type': 'application/json' },
      body: '{}',
    })
    expect([
      direct.status,
      ((await direct.json()) as { error: { code: string } }).error.code,
    ]).toEqual([403, 'forbidden'])
    expect(await seq()).toBe(s0)
  })
})

describe('表外挂了第二个网络入口', () => {
  test('直接挂 POST /v1/mcp2 转给同一个入口：挂载守卫报它没归类；角色凭据请求它 403 forbidden', async () => {
    const extra = new Hono()
    let forwarded = 0
    let target = ''
    extra.post('/v1/mcp2', async (c) => {
      forwarded++
      return fetch(`${target}/v1/mcp`, {
        method: 'POST',
        headers: c.req.raw.headers,
        body: await c.req.text(),
      })
    })
    const h = await start({ hub: { mount: [{ path: '/', app: extra }] } })
    target = h.hub.url
    const listed = new Set(
      Object.values(ENDPOINTS).map((d) => `${d.method} ${d.path.replace(/:[A-Za-z_]+/g, ':')}`),
    )
    expect(
      staticRouteKeys(mountedRoutes(h.hub.routes as never)).filter(
        (k) => k.startsWith('POST /v1/') && !listed.has(k),
      ),
    ).toEqual(['POST /v1/mcp2'])
    const res = await fetch(`${h.hub.url}/v1/mcp2`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${roleSecret(AA)}`,
        'Content-Type': 'application/json',
        Accept: ACCEPT,
      },
      body: JSON.stringify(LIST),
    })
    expect([
      res.status,
      ((await res.json()) as { error: { code: string } }).error.code,
      forwarded,
    ]).toEqual([403, 'forbidden', 0])
  })
})
