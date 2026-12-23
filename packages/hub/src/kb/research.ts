import {
  type Caller,
  ENDPOINTS,
  fail,
  KB_RESEARCH_CAPABILITY,
  type KbReader,
  type KbResearchWriteData,
  kbResearchWriteData,
  ok,
  PRINCIPAL_CAPABILITY_TEXT,
  type Result,
  withWriteLock,
  writeResearch,
} from '@raindown/core'
import { type Context, Hono } from 'hono'
import { endpointGuard, respond } from '../ledger/routes.ts'
import { callerFrom, currentCaller } from '../principals/caller.ts'
import { readLimitedBody } from '../server/body.ts'
import { asInputProblem } from '../suggestions/kb-diff.ts'

/**
 * 写外部调研的接口 `POST /v1/kb/research`（add-reviewed-knowledge design D6、D7、D15；research-isolation"写外部调研"）。
 *
 * - 谁能写：本人（使用者令牌、未降级），或开了"写外部调研"的角色；其余身份 403 `forbidden`。角色还要能读外部内容
 *   （P10，角色文件不满足时认证就是 `role_unavailable`）、项目在范围内（P11，不在与项目不存在同一回复
 *   `unknown_workspace`，由写入函数判）。
 * - 写入者只取认证结果，请求体只有写入输入（`kbResearchWriteRequest`，严格键集合，不收任何身份与中枢填写的字段）。
 * - 读完请求体、拿到写锁之后，按原凭据重核身份与能力，再看中枢是否在停；项目与 P10 由写入函数按此刻的角色再判。
 *   写锁与批准知识差异、本人直接写是同一把。
 * - 写入只经 `writeResearch`，时间用中枢的时钟；提交与扫描器的原始诊断已由它换成固定说明。
 * - 响应只挑编号、项目、到期日，不带提交号。
 */

export interface KbResearchRoutesDeps {
  /** 中枢的 raindown-home。 */
  home: string
  /** 中枢时钟：写入时间与到期日都按它算。 */
  now: () => number
  /** 中枢开始停止后不再写（等写锁之后再看一次）。 */
  stopping?: () => boolean
}

/** 请求体上限：外部调研文件最多 32 KiB，JSON 转义会放大，这里给到 128 KiB，超出部分由写入路径按文件上限拒绝。 */
const BODY_MAX = 128 * 1024

type Writer = { kind: 'user' } | { kind: 'role'; caller: Extract<Caller, { kind: 'role' }> }

const forbidden = (): Result<never> => fail('failure', 'forbidden', '这个身份不能写外部调研')
const noCapability = (): Result<never> =>
  fail(
    'failure',
    'forbidden',
    `这个角色没开“${PRINCIPAL_CAPABILITY_TEXT.kb_research}”的能力，请使用者在角色页打开后再试`,
  )
const busy = (): Result<never> =>
  fail('retryable', 'hub_busy', '中枢正在停止，这条外部调研没有写入，请稍后重试')

/** 请求开始时（读请求体之前）由认证认定的写入者；其他身份为 null。 */
function writerAtStart(c: Context): Writer | null {
  const auth = c.get('auth')
  if (!auth) return null
  const caller = callerFrom(auth, c.get('actor') ?? 'unknown')
  if (caller.kind === 'user') return { kind: 'user' }
  if (caller.kind === 'role') return { kind: 'role', caller }
  return null
}

const canWrite = (w: Writer): boolean =>
  w.kind === 'user' || w.caller.principal.can.includes(KB_RESEARCH_CAPABILITY)

/** 写入函数要的读取上下文：只从认证出的写入者构造。 */
function readerOf(w: Writer): KbReader {
  if (w.kind === 'user') return { kind: 'user' }
  const p = w.caller.principal
  return {
    kind: 'role',
    principal: {
      id: p.id,
      workspaces: [...p.workspaces],
      reads_external: p.reads_external,
      can: [...p.can],
    },
  }
}

export function createKbResearchRoutes(deps: KbResearchRoutesDeps): Hono {
  const app = new Hono()
  const stopped = () => deps.stopping?.() === true

  app.post(ENDPOINTS['kb-research-write'].path, endpointGuard('kb-research-write'), async (c) => {
    const start = writerAtStart(c)
    if (!start) return respond(c, forbidden(), kbResearchWriteData)
    if (!canWrite(start)) return respond(c, noCapability(), kbResearchWriteData)
    const body = await readLimitedBody(c, BODY_MAX)
    if (!body.ok) {
      return respond(
        c,
        body.reason === 'too_large'
          ? fail('usage', 'body_too_large', `请求超过 ${BODY_MAX / 1024} KiB，请缩短调研内容再提交`)
          : fail('usage', 'invalid_arguments', '请用 UTF-8 编码的 JSON 提交外部调研'),
        kbResearchWriteData,
      )
    }
    if (stopped()) return respond(c, busy(), kbResearchWriteData)
    const result = await withWriteLock(
      deps.home,
      async (lock): Promise<Result<KbResearchWriteData>> => {
        // 等完请求体与写锁之后：按原凭据重核身份与能力（撤销 401、角色文件失效 role_unavailable）。
        let writer: Writer = start
        if (start.kind === 'role') {
          const fresh = await currentCaller(c)
          if (!fresh.ok) return fresh
          if (fresh.data.kind !== 'role') return fail('failure', 'unauthorized', '未授权')
          writer = { kind: 'role', caller: fresh.data }
          if (!canWrite(writer)) return noCapability()
        }
        if (stopped()) return busy()
        const written = await writeResearch(deps.home, body.value, {
          writer: readerOf(writer),
          lock,
          now: new Date(deps.now()),
        })
        if (!written.ok) return asInputProblem(written)
        // 按字段挑出给调用方的回执：内部回执里的提交号不出去。
        const { id, workspace, expires_on } = written.data
        return ok({ id, workspace, expires_on })
      },
    )
    return respond(c, result, kbResearchWriteData)
  })
  return app
}
