import {
  type Caller,
  DATA_PUT_BODY_MAX_BYTES,
  type DataPutData,
  type DataSource,
  dataPutData,
  dataQueryData,
  dataQueryRequest,
  decodeDataCursor,
  ENDPOINTS,
  fail,
  hubTokenId,
  keyAcceptsSource,
  ok,
  PRINCIPAL_CAPABILITY_TEXT,
  type PutDataRequest,
  parsePutDataRequest,
  type Result,
  readSource,
  type SampleWriterKind,
  type SourceRead,
  type SourceSnapshot,
  sameSourceIdentity,
  snapshotOf,
  sourceDetailData,
  sourceFilePath,
  sourceKeyIssueData,
  sourceKeyIssueRequest,
  sourceKeyRevokeData,
  sourceQueryAccess,
  sourcesListData,
  sourcesListRequest,
  sourcesRemoveData,
  sourceWriteAccess,
  subjectKey,
  TRIGGERING_WRITERS,
  workspaceRefs,
} from '@raindown/core'
import { type Context, Hono } from 'hono'
import type { z } from 'zod'
import { endpointGuard, jsonBody, respond } from '../ledger/routes.ts'
import { callerFrom, confirmRoleRead, currentCaller } from '../principals/caller.ts'
import { readLimitedBody } from '../server/body.ts'
import type { BoundTokenLookup } from '../server/tokens.ts'
import type { NewSample, ObservationsStore } from './observations.ts'
import { queryPage } from './query.ts'
import { permitRoleOf, type SourceReader, type SourceService } from './sources.ts'

/**
 * 收数据、查数据与数据源管理的接口（add-observations-and-triage D2–D5、D17）。
 *
 * **看不到就是 404**：角色看不到的数据源（项目不在范围、既不能查也不在写入名单、外部而它不能读外部内容）与
 * 不存在的数据源返回同一个 404，返回体逐字相同（说明是固定的一句，不带标识）。
 *
 * **收数据口**（`POST /v1/data/:source`）：三种写入者——本人、角色、接入密钥。请求开始时（读请求体之前）
 * 记下写入者与数据源快照；读完请求体之后再核一次凭据、写入者资格和数据源快照（`sameSourceIdentity`，只比
 * 开始与结束两个时刻），途中撤销、删源、改来源或移出项目的整批拒绝、零写入。写采样与同步判定在同一段
 * 同步代码里，中间没有 `await`。
 */

/** 看不到与不存在共用的说明：固定一句，不带标识，两种情况返回体逐字相同。 */
export const SOURCE_HIDDEN_TEXT = '没有这个数据源，或者你看不到它'
const hidden = (): Result<never> => fail('failure', 'not_found', SOURCE_HIDDEN_TEXT)

/**
 * 同步判定的入口（第 4 节接线）。收数据口在写采样之前的异步段里先 `prepare()`（取好知识库快照，
 * add-reviewed-knowledge D15），写完这批采样之后、**同一段同步代码里**立即调用它返回的函数，中间没有 `await`：
 * 采样事务已经提交、行号已知；判定要在这里同步读窗口（`store.read`）、同步写账本事件
 * （`appendMany(events, { check })`）。账本写失败时返回 `{ judged: false, note: '数据已收下，判定没有完成' }`，
 * 收数据口照样返回 200，不报整批没收下。
 *
 * - `writer` 是写入者种类：角色写的采样不触发任何规则（一跳，`TRIGGERING_WRITERS`）；
 * - `source` 是读完请求体之后再核过的当前数据源（快照与开始时相同）。
 *
 * 第 4 节之前不接：收数据口按"没有参与判定"返回 `judged: false`。
 */
export type SampleJudgeRun = (batch: {
  source: DataSource
  writer: SampleWriterKind
  store: ObservationsStore
  rows: readonly number[]
  subject_keys: readonly string[]
}) => { judged: boolean; note?: string }

export interface SampleJudge {
  /** 取好知识库快照，返回写完采样后同步调用的判定函数。 */
  prepare(): Promise<SampleJudgeRun>
}

export interface DataRoutesDeps {
  stopping?: () => boolean
  home: string
  tokens: BoundTokenLookup
  sources: SourceService
  /** 当前的采样数据文件。 */
  store: () => ObservationsStore
  /** 角色能不能读外部内容（中枢的证据函数，D11）。 */
  readsExternal: (roleId: string) => boolean | null
  now: () => number
  /** 同步判定入口（第 4 节接）。不提供时不判定。 */
  judge?: SampleJudge
}

/** 收数据口的写入者：开始时由认证认定，读完请求体之后按同一份凭据重新认定。 */
type Writer =
  | { kind: 'user' }
  | { kind: 'role'; caller: Extract<Caller, { kind: 'role' }> }
  | { kind: 'key'; token_id: string; source: SourceSnapshot }

const ROLE_JUDGE_NOTE = '角色写进来的数据不触发自动化规则'

/** 列数据源、查数据的读者：本人或角色；其他身份为 null（403）。 */
function readerOf(c: Context): SourceReader | null {
  const auth = c.get('auth')
  if (!auth) return null
  if (auth.kind === 'role') return { kind: 'role', principal: auth.principal }
  return callerFrom(auth, c.get('actor') ?? 'unknown').kind === 'user' ? { kind: 'user' } : null
}

const forbidden = (what: string): Result<never> =>
  fail('failure', 'forbidden', `这个身份不能${what}`)

/** 查询串的问题：只给参数名，不回显值。 */
function queryProblem(error: z.ZodError): Result<never> {
  const names = [...new Set(error.issues.map((i) => String(i.path[0] ?? '')).filter(Boolean))]
  const unknown = error.issues.some((i) => i.code === 'unrecognized_keys')
  return fail(
    'usage',
    'invalid_arguments',
    unknown
      ? '查询参数里有不认识的名字'
      : `查询参数不合法：${names.length > 0 ? names.join('、') : '格式不对'}`,
  )
}

/**
 * 写一批已校验过的采样并同步判定（D5）：从写采样到返回没有 `await`，写采样与判定在同一段同步代码里。
 * 收数据口与网页上传（第 9A 节）共用；调用方负责在这之前核对写入者与数据源快照。
 */
export function writeSamples(
  deps: Pick<DataRoutesDeps, 'store'>,
  judge: SampleJudgeRun | null,
  source: DataSource,
  kind: SampleWriterKind,
  input: PutDataRequest['samples'],
): DataPutData {
  const samples: NewSample[] = input.map((s) => ({
    ...(s.subject === undefined ? {} : { subject: s.subject }),
    ...(s.observed_at === undefined ? {} : { observed_at: Date.parse(s.observed_at) }),
    ...(s.status === undefined ? {} : { status: s.status }),
    ...(s.value === undefined ? {} : { value: s.value }),
    ...(s.fields === undefined ? {} : { fields: s.fields }),
    ...(s.text === undefined ? {} : { text: s.text }),
  }))
  const store = deps.store()
  const rows = store.write(
    {
      ...snapshotOf(source),
      retention_days: source.retention_days,
      max_samples: source.max_samples,
    },
    kind,
    samples,
  )
  const verdict = !TRIGGERING_WRITERS.includes(kind)
    ? { judged: false, note: ROLE_JUDGE_NOTE }
    : judge
      ? judge({
          source,
          writer: kind,
          store,
          rows,
          subject_keys: [...new Set(samples.map((s) => subjectKey(s.subject)))],
        })
      : { judged: false }
  return {
    source: source.id,
    count: rows.length,
    refs: { lib: store.libraryId, rows },
    judged: verdict.judged,
    ...(verdict.note === undefined ? {} : { note: verdict.note }),
  }
}

export function createDataRoutes(deps: DataRoutesDeps): Hono {
  const { home, tokens, sources } = deps
  const app = new Hono()

  /**
   * 写入者此刻能不能往这个数据源写（D3）。开始时与读完请求体之后各调一次，返回当时的数据源。
   * 本人：数据源存在、文件合法、不是探测类；接入密钥：快照与当前文件一致、不是探测类，否则 401；
   * 角色：先判可见（看不到 404），看得到但不能写 403 `source_not_writable`。
   */
  // 先读项目、再读取文件，缺失、坏文件和不可见文件都经过同一轮项目读取。
  const currentSource = async (id: string) => readSource(home, id, await workspaceRefs(home))
  function writable(writer: Writer, id: string, read: SourceRead): Result<DataSource> {
    switch (writer.kind) {
      case 'key':
        if (
          read.state !== 'ok' ||
          !keyAcceptsSource({ revoked: false, source: writer.source }, read.source)
        ) {
          return fail('failure', 'unauthorized', '未授权')
        }
        return ok(read.source)
      case 'user':
        if (read.state === 'absent') return hidden()
        if (read.state === 'invalid') {
          return fail(
            'failure',
            'source_not_writable',
            `数据源文件 ${sourceFilePath(id)} 有问题，修好之前不收数据`,
          )
        }
        if (read.source.probe) {
          return fail(
            'failure',
            'source_not_writable',
            '这个数据源由中枢按固定地址探测，不接受写入',
          )
        }
        return ok(read.source)
      case 'role': {
        if (read.state !== 'ok') return hidden()
        const access = sourceWriteAccess(
          permitRoleOf(writer.caller.principal, deps.readsExternal),
          read.source,
        )
        if (access === 'not_found') return hidden()
        if (access === 'source_not_writable') {
          return fail(
            'failure',
            'source_not_writable',
            `你不能往这个数据源写数据：要列在它的写入名单里、开了“${PRINCIPAL_CAPABILITY_TEXT.data_put}”的能力，来源也要和你能不能读外部内容相符`,
          )
        }
        return ok(read.source)
      }
    }
  }

  /** 请求开始时的写入者（读请求体之前）；其他身份为 null。 */
  function writerAtStart(c: Context): Writer | null {
    const auth = c.get('auth')
    if (!auth) return null
    if (auth.kind === 'key') return { kind: 'key', token_id: auth.token_id, source: auth.source }
    const caller = callerFrom(auth, c.get('actor') ?? 'unknown')
    if (caller.kind === 'user') return { kind: 'user' }
    if (caller.kind === 'role') return { kind: 'role', caller }
    return null
  }

  /** 读完请求体之后按同一份凭据重新认定写入者：凭据已撤销 401，角色文件失效 `role_unavailable`。 */
  async function writerNow(c: Context, start: Writer): Promise<Result<Writer>> {
    if (start.kind !== 'role') return ok(start)
    const fresh = await currentCaller(c)
    if (!fresh.ok) return fresh
    if (fresh.data.kind !== 'role') return fail('failure', 'unauthorized', '未授权')
    return ok({ kind: 'role', caller: fresh.data })
  }

  app.post(ENDPOINTS['data-put'].path, endpointGuard('data-put'), async (c) => {
    const id = c.req.param('source')
    const start = writerAtStart(c)
    if (!start) return respond(c, forbidden('写数据'), dataPutData)
    // 开始时：记下写入者与数据源快照（读请求体之前）。
    const first = writable(start, id, await currentSource(id))
    if (!first.ok) return respond(c, first, dataPutData)
    const type = (c.req.header('content-type') ?? '').trim()
    if (!/^application\/json\s*(;.*)?$/i.test(type)) {
      return respond(
        c,
        fail(
          'usage',
          'unsupported_media_type',
          '请求体要是 JSON（Content-Type: application/json）',
        ),
        dataPutData,
      )
    }
    const body = await readLimitedBody(c, DATA_PUT_BODY_MAX_BYTES)
    if (!body.ok) {
      return respond(
        c,
        body.reason === 'too_large'
          ? fail(
              'usage',
              'body_too_large',
              `一批数据不能超过 ${DATA_PUT_BODY_MAX_BYTES / 1024} KiB，这批没有收下；请拆成几批再发`,
            )
          : fail('usage', 'invalid_arguments', '请求体不是合法的 JSON，这批没有收下'),
        dataPutData,
      )
    }
    const parsed = parsePutDataRequest(body.value, deps.now())
    if (!parsed.ok) return respond(c, parsed, dataPutData)
    // 判定要的知识库快照在写采样之前取好（D15）；下面的复核都在它之后，写采样到写账之间不再等待。
    const judge =
      deps.judge && TRIGGERING_WRITERS.includes(start.kind) ? await deps.judge.prepare() : null
    // 读完请求体之后再核一次：凭据、写入者资格、数据源快照（只比开始与此刻）。
    const workspaces = await workspaceRefs(home)
    const writer = await writerNow(c, start)
    if (!writer.ok) return respond(c, writer, dataPutData)
    const read = await readSource(home, id, workspaces)
    // 文件读取后到写入之间同步核对登记表、资格和身份快照。
    if (start.kind === 'key') {
      const current = tokens.active(start.token_id)
      if (!current?.source || !sameSourceIdentity(current.source, start.source))
        return respond(c, fail('failure', 'unauthorized', '未授权'), dataPutData)
    }
    if (start.kind === 'role' && !tokens.active(start.caller.credential.id))
      return respond(c, fail('failure', 'unauthorized', '未授权'), dataPutData)
    const second = writable(writer.data, id, read)
    if (!second.ok) return respond(c, second, dataPutData)
    if (!sameSourceIdentity(snapshotOf(first.data), snapshotOf(second.data))) {
      return respond(
        c,
        start.kind === 'key'
          ? fail('failure', 'unauthorized', '未授权')
          : fail(
              'failure',
              'source_not_writable',
              '数据源在这次请求途中换了项目或来源，这批没有收下；请确认后重发',
            ),
        dataPutData,
      )
    }
    if (deps.stopping?.())
      return respond(
        c,
        fail('retryable', 'hub_busy', '中枢正在停止，这批没有收下，请稍后重试'),
        dataPutData,
      )
    return respond(
      c,
      ok(writeSamples(deps, judge, second.data, start.kind, parsed.data.samples)),
      dataPutData,
    )
  })

  app.get(ENDPOINTS['data-query'].path, endpointGuard('data-query'), async (c) => {
    const id = c.req.param('source')
    const reader = readerOf(c)
    if (!reader) return respond(c, forbidden('查数据'), dataQueryData)
    // 先判可见，再看查询参数：看不到与不存在一个出口。
    const read = await currentSource(id)
    if (reader.kind === 'role') {
      if (
        read.state !== 'ok' ||
        sourceQueryAccess(permitRoleOf(reader.principal, deps.readsExternal), read.source) !== 'ok'
      ) {
        return respond(c, hidden(), dataQueryData)
      }
    }
    if (read.state === 'absent') return respond(c, hidden(), dataQueryData)
    if (read.state === 'invalid') {
      return respond(
        c,
        fail(
          'failure',
          'invalid_data_source',
          `数据源文件 ${sourceFilePath(id)} 有问题，修好之前读不到它的数据`,
          { problems: read.problems },
        ),
        dataQueryData,
      )
    }
    const query = dataQueryRequest.safeParse(c.req.query())
    if (!query.success) return respond(c, queryProblem(query.error), dataQueryData)
    const store = deps.store()
    const cursor = query.data.cursor === undefined ? null : decodeDataCursor(query.data.cursor)
    if (cursor && cursor.lib !== store.libraryId) {
      return respond(
        c,
        fail(
          'usage',
          'invalid_arguments',
          '采样数据文件换过了，这个游标已经不能用；请不带游标从头查',
        ),
        dataQueryData,
      )
    }
    const source = read.source
    const rows = store.read(snapshotOf(source), {
      descending: true,
      ...(query.data.subject === undefined ? {} : { subject_key: subjectKey(query.data.subject) }),
      ...(query.data.since === undefined ? {} : { since: Date.parse(query.data.since) }),
      ...(cursor ? { before: cursor.row } : {}),
      // 多读一条，判断后面还有没有。
      limit: query.data.limit + 1,
    })
    if (reader.kind === 'role') {
      const current = await confirmRoleRead(c, reader.principal)
      if (!current.ok) return respond(c, current, dataQueryData)
    }
    return respond(c, ok(queryPage(source, store.libraryId, rows, query.data.limit)), dataQueryData)
  })

  app.get(ENDPOINTS['sources-list'].path, endpointGuard('sources-list'), async (c) => {
    const reader = readerOf(c)
    if (!reader) return respond(c, forbidden('列数据源'), sourcesListData)
    const query = sourcesListRequest.safeParse(c.req.query())
    if (!query.success) return respond(c, queryProblem(query.error), sourcesListData)
    const listed = await sources.list(reader, query.data.workspace)
    if (listed.ok && reader.kind === 'role') {
      const current = await confirmRoleRead(c, reader.principal)
      if (!current.ok) return respond(c, current, sourcesListData)
    }
    return respond(c, listed, sourcesListData)
  })

  app.get(ENDPOINTS['sources-show'].path, endpointGuard('sources-show'), async (c) =>
    respond(c, await sources.show(c.req.param('id')), sourceDetailData),
  )

  app.post(ENDPOINTS['sources-add'].path, endpointGuard('sources-add'), async (c) => {
    const body = await jsonBody(c, false)
    if (!body.ok) return respond(c, body, sourceDetailData)
    const raw = body.data as Record<string, unknown> | null
    if (
      raw === null ||
      typeof raw !== 'object' ||
      Array.isArray(raw) ||
      typeof raw.id !== 'string'
    ) {
      return respond(
        c,
        fail('usage', 'invalid_arguments', '请求体要是一个对象，并写上数据源标识 id'),
        sourceDetailData,
      )
    }
    const { id, ...rest } = raw
    return respond(c, await sources.add(id as string, rest), sourceDetailData, 201)
  })

  app.post(ENDPOINTS['sources-edit'].path, endpointGuard('sources-edit'), async (c) => {
    const body = await jsonBody(c, false)
    if (!body.ok) return respond(c, body, sourceDetailData)
    return respond(c, await sources.edit(c.req.param('id'), body.data), sourceDetailData)
  })

  app.post(ENDPOINTS['sources-remove'].path, endpointGuard('sources-remove'), async (c) => {
    const body = await jsonBody(c, true)
    if (!body.ok) return respond(c, body, sourcesRemoveData)
    if (!ENDPOINTS['sources-remove'].request.safeParse(body.data).success) {
      return respond(
        c,
        fail('usage', 'invalid_arguments', '删除数据源不需要请求体'),
        sourcesRemoveData,
      )
    }
    return respond(c, await sources.remove(c.req.param('id')), sourcesRemoveData)
  })

  // 签发（D4）：接入密钥唯一的签发入口；只有这一次响应带明文。
  app.post(ENDPOINTS['source-keys-issue'].path, endpointGuard('source-keys-issue'), async (c) => {
    const body = await jsonBody(c, true)
    if (!body.ok) return respond(c, body, sourceKeyIssueData)
    const req = sourceKeyIssueRequest.safeParse(body.data)
    if (!req.success) {
      return respond(
        c,
        fail('usage', 'invalid_arguments', '请求体只能写备注 note（1–200 字）'),
        sourceKeyIssueData,
      )
    }
    c.header('Cache-Control', 'no-store')
    return respond(
      c,
      await sources.issueKey(c.req.param('id'), req.data.note),
      sourceKeyIssueData,
      201,
    )
  })

  app.post(ENDPOINTS['source-keys-revoke'].path, endpointGuard('source-keys-revoke'), async (c) => {
    const key = c.req.param('key')
    if (!hubTokenId.safeParse(key).success) {
      return respond(
        c,
        fail('usage', 'invalid_arguments', '密钥编号格式不合法'),
        sourceKeyRevokeData,
      )
    }
    return respond(c, await sources.revokeKey(key), sourceKeyRevokeData)
  })

  return app
}
