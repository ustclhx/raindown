import { writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { openDatabase, raindownPaths } from '@raindown/core'
import { stringify } from 'yaml'
import { observationsPath } from '../src/data/observations.ts'
import type { RunningHub } from '../src/index.ts'
import {
  E2eClock,
  httpCall,
  type LogLines,
  type Reply,
  startE2eHub,
  userTokenOf,
} from './roles-e2e-fixtures.ts'
import {
  commitPrincipals,
  roleHome,
  roleRecord,
  roleSecret,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'

/**
 * 数据源与收数据口的测试夹具（add-observations-and-triage 第 2 节）。三个开了 data_put、data_query 的角色：
 * - `aa`（凭据 1）：不能读外部内容，不在任何写入名单里；
 * - `fr`（凭据 2）：能读外部内容（角色文件与登记表里的首份凭据都带 `reads_external: true`）；
 * - `logbot`（凭据 3）：不能读外部内容；
 * - `bb`（凭据 4）：只能进 `ws/demo-other`，不能读外部内容。
 * 只给测试用。
 */

export const WS = 'ws/demo'
export const OTHER_WS = 'ws/demo-other'
export const ROLE_TOKENS = {
  aa: roleSecret(1),
  fr: roleSecret(2),
  logbot: roleSecret(3),
  bb: roleSecret(4),
} as const

export async function dataHome(roots: string[]): Promise<string> {
  const home = await roleHome(roots, 'raindown-data-')
  for (const id of ['aa', 'logbot'])
    writePrincipal(home, id, { kind: 'automated', can: ['data_put', 'data_query'] })
  writePrincipal(home, 'fr', {
    kind: 'automated',
    can: ['data_put', 'data_query'],
    reads_external: true,
  })
  writePrincipal(home, 'bb', {
    kind: 'automated',
    can: ['data_put', 'data_query'],
    workspaces: [OTHER_WS],
  })
  const fr = roleRecord(2, 'fr', 'automated')
  fr.role = { id: 'fr', kind: 'automated', delegate: false, reads_external: true }
  writeRegistry(home, [
    roleRecord(1, 'aa', 'automated'),
    fr,
    roleRecord(3, 'logbot', 'automated'),
    roleRecord(4, 'bb', 'automated'),
  ])
  commitPrincipals(home)
  return home
}

/** 手改数据源文件（不经官方入口，不提交）。 */
export function handEditSource(home: string, id: string, content: Record<string, unknown>) {
  writeFileSync(join(raindownPaths(home).config, 'sources', `${id}.yaml`), stringify(content))
}

export interface DataHub {
  hub: RunningHub
  home: string
  clock: E2eClock
  logs: LogLines
  userToken: string
  call(
    path: string,
    token: string | null,
    o?: { method?: string; body?: unknown; headers?: Record<string, string> },
  ): Promise<Reply>
  user(path: string, body?: unknown): Promise<Reply>
  /** 本人建一个数据源（官方入口），失败时抛出（只带状态码与错误码）。 */
  addSource(id: string, body: Record<string, unknown>): Promise<void>
  /** 本人给数据源签一把接入密钥，返回编号与明文。 */
  issueKey(id: string): Promise<{ id: string; secret: string; file: string }>
  /** 账本序号。 */
  seq(): Promise<number>
  stop(): Promise<void>
}

export async function startDataHub(home: string, clock = new E2eClock()): Promise<DataHub> {
  const logs: LogLines = []
  const hub = await startE2eHub(home, clock, logs)
  const userToken = userTokenOf(home)
  const call: DataHub['call'] = (path, token, o = {}) => httpCall(hub.url, path, token, o)
  const user = (path: string, body?: unknown) =>
    call(path, userToken, body === undefined ? {} : { body })
  const must = (r: Reply, status: number) => {
    if (r.status !== status) throw new Error(`${r.status} ${r.body.error?.code ?? ''}`)
    return r.body.data
  }
  return {
    hub,
    home,
    clock,
    logs,
    userToken,
    call,
    user,
    addSource: async (id, body) => {
      must(await user('/v1/sources', { id, ...body }), 201)
    },
    issueKey: async (id) => {
      const d = must(await user(`/v1/sources/${id}/keys`, {}), 201)
      return { id: d.key.id, secret: d.secret, file: d.credential_file }
    },
    seq: async () => (await call('/v1/health', null)).body.data.ledger_seq as number,
    stop: () => hub.stop(),
  }
}

/** 采样数据文件里的总行数（另开一个连接直接查表）。 */
export async function sampleRows(home: string): Promise<number> {
  const db = await openDatabase(observationsPath(home))
  try {
    return (db.prepare('SELECT count(*) AS n FROM samples').get() as { n: number }).n
  } finally {
    db.close()
  }
}

/**
 * 慢请求：先发请求头和前一半请求体，等 `between` 做完（途中撤销、改文件……）再发后一半。
 * 用 node:http 逐块写出，确保中枢在读完请求体之前就开始处理这个请求。
 */
export function slowPost(
  url: string,
  path: string,
  token: string,
  body: string,
  between: () => Promise<void>,
): Promise<Reply> {
  const { hostname, port } = new URL(url)
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname,
        port,
        path,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let parsed: Reply['body'] = {}
          try {
            parsed = JSON.parse(text)
          } catch {}
          resolve({ status: res.statusCode ?? 0, text, body: parsed })
        })
      },
    )
    req.on('error', reject)
    const half = Math.floor(body.length / 2)
    req.write(body.slice(0, half))
    // 给中枢一点时间收下请求头、开始处理，再做途中的改动。
    setTimeout(() => {
      between().then(
        () => req.end(body.slice(half)),
        (err) => {
          req.destroy()
          reject(err)
        },
      )
    }, 300)
  })
}
