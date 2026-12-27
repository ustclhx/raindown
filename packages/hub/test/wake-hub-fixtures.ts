import { expect } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HubClient, ok, openDatabase, type Result, raindownPaths } from '@raindown/core'
import { type RunHubOptions, type RunningHub, runHub } from '../src/index.ts'
import { type MemoryVault, memoryVault } from './memory-vault.ts'
import {
  commitPrincipals,
  roleHome,
  roleRecord,
  writeCredentialFile,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'

/**
 * 叫醒接通之后（add-bot-access 3B-2）的端到端夹具：真实中枢、固定起点的假时钟、一个按角色计数的
 * 测试接收端。请求到达就是"发出去了"的信号；"零请求"一律靠之后同一角色的一次正向对照来证明
 * （同一角色的发送严格串行，前面若有该发的，必然先于对照到达）。
 */

export const WS = 'ws/demo'
/** 固定起点（上午 10 点，本地时区无关的 UTC 时刻），测试结果不随运行的钟点变。 */
export const START = Date.parse('2026-12-21T02:00:00.000Z')

export interface Arrival {
  role: string
  /** 请求体原文。 */
  body: string
  /** 请求头（小写名）。 */
  headers: Record<string, string>
  /** `Authorization` 是否等于期望值（只记布尔值，不记值）。 */
  authMatches: boolean | null
}

export interface WakeReceiver {
  readonly port: number
  url(role: string): string
  /** 某个角色到目前为止收到的请求数。 */
  count(role: string): number
  arrivals(role: string): Arrival[]
  /** 等到某个角色收到第 n 个请求（从 1 数）。 */
  nth(role: string, n: number): Promise<Arrival>
  /** 设定某个角色期望的 `Authorization` 值；之后到达的请求只记是否相等。 */
  expectAuth(role: string, value: string | null): void
  /** 下一个到达的请求先挂起，直到调用返回的函数（受控的完成信号）。 */
  hold(role: string): () => void
  /** 之后这个角色的请求都回这个状态码（缺省 200）；给了 `body` 就回这段内容（缺省 `ok`）。 */
  respond(role: string, status: number, body?: string): void
  stop(): void
}

export function startReceiver(): WakeReceiver {
  const got = new Map<string, Arrival[]>()
  const waiters: { role: string; n: number; resolve: (a: Arrival) => void }[] = []
  const expected = new Map<string, string | null>()
  const holds = new Map<string, Promise<void>>()
  const replies = new Map<string, { status: number; body: string }>()
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (req) => {
      const role = new URL(req.url).pathname.slice(1)
      const headers: Record<string, string> = {}
      req.headers.forEach((v, k) => {
        headers[k] = v
      })
      const want = expected.get(role)
      const auth = req.headers.get('authorization')
      const arrival: Arrival = {
        role,
        body: await req.text(),
        headers,
        authMatches: want === undefined ? null : auth === (want === null ? null : `Bearer ${want}`),
      }
      // 期望值只用于比较，不留在记录里。
      delete arrival.headers.authorization
      const list = got.get(role) ?? []
      list.push(arrival)
      got.set(role, list)
      for (const w of waiters.splice(0)) {
        if (w.role === role && w.n === list.length) w.resolve(arrival)
        else waiters.push(w)
      }
      const held = holds.get(role)
      if (held) {
        holds.delete(role)
        await held
      }
      const reply = replies.get(role)
      return new Response(reply?.body ?? 'ok', { status: reply?.status ?? 200 })
    },
  })
  return {
    port: server.port as number,
    url: (role) => `http://127.0.0.1:${server.port}/${role}`,
    count: (role) => got.get(role)?.length ?? 0,
    arrivals: (role) => [...(got.get(role) ?? [])],
    nth(role, n) {
      const have = got.get(role)?.[n - 1]
      if (have) return Promise.resolve(have)
      return new Promise((resolve) => waiters.push({ role, n, resolve }))
    },
    expectAuth(role, value) {
      expected.set(role, value)
    },
    hold(role) {
      let release: () => void = () => {}
      holds.set(
        role,
        new Promise<void>((r) => {
          release = r
        }),
      )
      return () => release()
    },
    respond(role, status, body = 'ok') {
      replies.set(role, { status, body })
    },
    stop: () => server.stop(true),
  }
}

/** 测试里读任意响应与载荷。 */
// biome-ignore lint/suspicious/noExplicitAny: 测试里读任意 JSON
export type Json = any

export interface WakeRoleSpec {
  id: string
  /** 角色凭据编号（登记表里的第 n 份）。 */
  n: number
  kind?: 'automated' | 'human'
  can?: string[]
  /** 叫醒方式；不给就是自己来。 */
  wake?: Record<string, unknown>
  workspaces?: string[]
  /** 同时最多做几张；不给就是 20：多数用例连着派好几张，测的不是名额。 */
  max_active?: number
  /** 能读外部内容（角色文件与签发记录一致地写上）。 */
  reads_external?: boolean
}

export interface WakeHub {
  home: string
  hub: RunningHub
  clock: FakeClock
  userToken: string
  cli: HubClient
  /** 带凭据的 POST，返回 `{ status, body }`。 */
  call(
    method: string,
    path: string,
    token: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<{ status: number; body: Json }>
  /** 另开一个连接读账本的全部事件（证明的是已提交的数据）。 */
  events(): Promise<
    { seq: number; type: string; actor: string; task_id: string | null; payload: Json }[]
  >
  /** 停掉再用同一份数据目录、同一个时钟启动（端口会变）。 */
  restart(): Promise<void>
  stop(): Promise<void>
}

/** 写角色文件、登记表与凭据文件，启动真实中枢（假时钟从 START 起）。 */
export async function startWakeHub(
  roots: string[],
  roles: readonly WakeRoleSpec[],
  opts: Partial<RunHubOptions> & {
    extraRecords?: Record<string, unknown>[]
    /** 网页上填的通知地址和密钥存进这里；不给就没有密钥库。 */
    vault?: MemoryVault
  } = {},
): Promise<WakeHub> {
  const home = await roleHome(roots, 'raindown-wake-on-')
  for (const r of roles) {
    writePrincipal(home, r.id, {
      name: `角色 ${r.id}`,
      kind: r.kind ?? 'automated',
      workspaces: r.workspaces ?? [WS],
      can: r.can ?? [],
      max_active: r.max_active ?? 20,
      ...(r.wake ? { wake: r.wake } : {}),
      ...(r.reads_external ? { reads_external: true } : {}),
    })
  }
  commitPrincipals(home)
  writeRegistry(home, [
    ...roles.map((r) =>
      roleRecord(
        r.n,
        r.id,
        r.kind ?? 'automated',
        r.reads_external ? { reads_external: true } : {},
      ),
    ),
    ...(opts.extraRecords ?? []),
  ])
  for (const r of roles) writeCredentialFile(home, r.n)
  const { extraRecords: _extra, vault, ...rest } = opts
  vault?.install(home)
  const clock = (rest.clock as FakeClock | undefined) ?? new FakeClock(START)
  const boot = async () => {
    const started = await runHub({
      home,
      port: 0,
      logger: { info() {}, warn() {} },
      secrets: vault?.hub ?? { watch: false },
      inbox: { watch: false },
      ...rest,
      clock,
    })
    if (!started.ok) throw new Error(started.error.message)
    return started.data
  }
  let stopped = false
  const w: WakeHub = {
    home,
    hub: await boot(),
    clock,
    userToken: '',
    cli: new HubClient({
      home,
      actor: 'user',
      token: '',
      fetch: (req) => fetch(new Request(req.url.replace(/^https?:\/\/[^/]+/, w.hub.url), req)),
    }),
    async restart() {
      await w.hub.stop()
      w.hub = await boot()
    },
    async call(method, path, token, body, headers = {}) {
      const res = await fetch(`${w.hub.url}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      const text = await res.text()
      let parsed: unknown = null
      try {
        parsed = JSON.parse(text)
      } catch {}
      return { status: res.status, body: parsed }
    },
    async events() {
      const db = await openDatabase(raindownPaths(home).ledgerDb)
      try {
        const rows = db
          .prepare('SELECT seq, type, actor, task_id, payload_json FROM events ORDER BY seq')
          .all() as {
          seq: number
          type: string
          actor: string
          task_id: string | null
          payload_json: string
        }[]
        return rows.map((r) => ({
          seq: r.seq,
          type: r.type,
          actor: r.actor,
          task_id: r.task_id,
          payload: JSON.parse(r.payload_json),
        }))
      } finally {
        db.close()
      }
    },
    async stop() {
      if (stopped) return
      stopped = true
      await w.hub.stop()
    },
  }
  w.userToken = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  w.cli = new HubClient({
    home,
    actor: 'user',
    token: w.userToken,
    fetch: (req) => fetch(new Request(req.url.replace(/^https?:\/\/[^/]+/, w.hub.url), req)),
  })
  return w
}

/** 把叫醒方式写进角色文件（像手改文件一样，下一次读文件即生效）。 */
export function setWake(
  home: string,
  role: WakeRoleSpec,
  wake: Record<string, unknown> | undefined,
): void {
  writePrincipal(home, role.id, {
    name: `角色 ${role.id}`,
    kind: role.kind ?? 'automated',
    workspaces: role.workspaces ?? [WS],
    can: role.can ?? [],
    max_active: role.max_active ?? 20,
    ...(wake ? { wake } : {}),
  })
}

/**
 * 等到这个角色最近记录里带这张任务的那一轮有了结果，返回结果码（ok、skipped、secret_missing……）。
 * "恰好一次"先等对照任务的明确结果再数接收端：同一角色的发送严格串行，对照有了结果，前面该发的都已发完。
 */
export async function finished(h: WakeHub, taskId: string, role = 'aa'): Promise<string> {
  for (let i = 0; i < 2000; i++) {
    const shown = await h.call('GET', `/v1/roles/${role}`, h.userToken)
    const records: { result: string | null; triggers: { task_id: string }[] }[] =
      shown.body?.data?.recent_wakes ?? []
    const hit = records.find((r) => r.triggers.some((t) => t.task_id === taskId))
    if (hit?.result) return hit.result
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  throw new Error(`等不到任务 ${taskId} 在角色 ${role} 上的叫醒结果`)
}

/**
 * 密钥服务的注入：库文件真实存在，值由测试改；每次重新加载经 `onChange` 通知。
 * 每次 `set` 是新的一代；`reload` 只认"读到这一代之后"的那次完成回调，并核对它报的错误码与这一代相符。
 * 文件监听可能漏掉一次改动，所以等待期间每隔一段时间再碰一次同一个文件（只是重新触发同一次改动）。
 */
export function secretsHarness() {
  let values: Result<Map<string, string>> = ok(new Map())
  let generation = 0
  let loaded = -1
  let waiter: ((error: string | null) => void) | undefined
  return {
    set(v: Result<Map<string, string>>) {
      generation++
      values = v
    },
    options: {
      // 网页上填的值也写进内存，不去读本机的私钥。
      store: memoryVault().store,
      load: async () => {
        loaded = generation
        return values
      },
      watch: true,
      debounceMs: 10,
      onChange: ({ error }: { error: string | null }) => {
        if (loaded === generation) waiter?.(error)
      },
    },
    /** 改动库文件触发真实的重新加载，等到加载了当前这一代的那次完成回调。 */
    async reload(home: string) {
      const lib = join(raindownPaths(home).config, 'secrets.sops.yaml')
      const done = new Promise<string | null>((resolve) => {
        waiter = resolve
      })
      const touch = () => writeFileSync(lib, 'sops: {}\n')
      touch()
      const pulse = setInterval(touch, 150)
      try {
        const error = await done
        expect(error === (values.ok ? null : values.error.code)).toBe(true)
      } finally {
        clearInterval(pulse)
        waiter = undefined
      }
    },
  }
}
