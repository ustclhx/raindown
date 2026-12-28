import { checkWritableHome } from './ledger/compat.ts'
import { invalidArgumentsFailure, userFieldSegment } from './ledger/issues.ts'
import { applyBinding } from './ops/binding.ts'
import { type OpContext, type Operation, roleCallInput } from './ops/operation.ts'
import { fail, type Result } from './result.ts'
import { issueDetail, unknownSettingHelp } from './validation-issue.ts'

/**
 * CLI 与 MCP 两个适配层共用的"操作调用"与"结果渲染"（knowledge-access "两种接口等价"、
 * "机器可读输出"）。两边都只调用这里的函数，输入校验、错误码与 JSON 形态因此不会漂移。
 */

/** `--json` 输出与 MCP 工具返回内容的统一 JSON 文档形态。 */
export type JsonDocument =
  | { ok: true; data: unknown }
  | {
      ok: false
      error: { kind: string; code: string; message: string; details?: unknown; retryable: boolean }
    }

/** 把 core 的结果转为 JSON 文档；失败时附 `retryable`（对应退出码 3）。 */
export function toJsonDocument(result: Result<unknown>): JsonDocument {
  return result.ok
    ? { ok: true, data: result.data }
    : { ok: false, error: { ...result.error, retryable: result.error.kind === 'retryable' } }
}

/** 这一条是不是"必填的没写"（zod 的原话是英文的"received undefined"，使用者看不懂）。 */
function isMissing(raw: unknown, issue: { code?: string; path: PropertyKey[] }): boolean {
  if (issue.path.length === 0) return false
  let value: unknown = raw
  for (const key of issue.path) {
    if (value === null || typeof value !== 'object') return false
    value = (value as Record<PropertyKey, unknown>)[key]
  }
  return value === undefined
}

/** 用操作的 zod schema 校验原始输入；不通过时返回用法错误 `invalid_arguments`。 */
export function parseOperationInput<I>(
  op: Pick<Operation<I, unknown>, 'input' | 'inputHint' | 'opaqueInput'>,
  raw: unknown,
): Result<I> {
  const parsed = op.input.safeParse(raw)
  if (parsed.success) return { ok: true, data: parsed.data as I }
  if (op.opaqueInput) {
    const failed = invalidArgumentsFailure('参数', parsed.error.issues, raw, {
      allowed: Object.keys(op.input.shape),
      segment: userFieldSegment,
    })
    const hint = op.inputHint?.(raw)
    if (failed.ok || !hint) return failed
    return { ...failed, error: { ...failed.error, message: `${failed.error.message}\n${hint}` } }
  }
  const detail = parsed.error.issues
    .map(
      (i) =>
        `${i.path.length === 0 ? '' : `${i.path.join('.')}: `}${
          isMissing(raw, i)
            ? '必填，没有写'
            : issueDetail(i, () => unknownSettingHelp(op.input, i.path, raw), false)
        }`,
    )
    .join('；')
  const hint = op.inputHint?.(raw)
  return fail(
    'usage',
    'invalid_arguments',
    `参数不合法：${detail}${hint ? `\n${hint}` : ''}`,
    parsed.error.issues,
  )
}

/** 校验输入并执行操作；操作抛出的异常转为 `internal_error`，与 CLI 的处理一致。 */
export async function invokeOperation<I, O>(
  op: Operation<I, O>,
  raw: unknown,
  ctx: OpContext,
): Promise<Result<O>> {
  const parsed = parseOperationInput<I>(
    ctx.binding?.kind === 'role' ? { ...op, input: roleCallInput(op) } : op,
    raw,
  )
  if (!parsed.ok) return parsed
  // 旧版本建的数据目录只能看不能写。角色会话的写操作全部经中枢，不查；只绑定项目的会话能在本地写，要查。
  if (op.access !== 'read' && ctx.binding?.kind !== 'role') {
    const writable = await checkWritableHome(ctx.home)
    if (!writable.ok) return writable
  }
  // MCP 会话绑定（tasks 4.1）：写别的 workspace 在本地就拒绝。
  const input = applyBinding(op, parsed.data, ctx.binding)
  if (!input.ok) return input
  try {
    return await op.run(input.data, ctx)
  } catch (err) {
    return fail('failure', 'internal_error', (err as Error).message)
  }
}
