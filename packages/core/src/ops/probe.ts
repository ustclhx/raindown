import { z } from 'zod'
import { HubClient } from '../daemon/client.ts'
import { taskId } from '../ledger/common.ts'
import { evidenceOutcomeText } from '../ledger/evidence.ts'
import type { sourceProbeData, taskEvidenceRecheckData } from '../ledger/observation-protocol.ts'
import { LOCAL_REASON_CODES, LOCAL_REASON_TEXT, type LocalReasonCode } from '../sources/samples.ts'
import { sourceId } from '../sources/schema.ts'
import { defineOperation, requireUser } from './operation.ts'

/**
 * 中枢自己去查（add-observations-and-triage D6、D22）：本人"再探一次"某个数据源、让中枢对等验收的结果单
 * "再查一次"。两个都只限使用者本人；中枢一次探测最多 10 秒，命令行为它们单独等 15 秒（默认 5 秒不够）。
 * 地址只取自数据源文件，这里没有任何能写地址的参数。
 */

/** 命令行等"再探一次""再查一次"的时间（D6）。 */
export const PROBE_CLI_TIMEOUT_MS = 15_000

/** 探测结果码给人看的说法。 */
export function probeCodeText(code: string, httpStatus?: number): string {
  if (code === 'ok') return '正常'
  const http = /^http_(\d{3})$/.exec(code)
  if (http) return `对方回了 ${http[1]}`
  if ((LOCAL_REASON_CODES as readonly string[]).includes(code)) {
    return `没测成：${LOCAL_REASON_TEXT[code as LocalReasonCode]}`
  }
  const text: Record<string, string> = {
    text_missing: `对方回了 ${httpStatus ?? '正常状态码'}，但内容里没有期望的文字`,
    encoding_unsupported: '对方回的是压缩过的内容，没法检查期望的文字',
    timeout: '10 秒内没有回应',
    refused: '对方拒绝连接（端口上没有服务）',
    dns_not_found: '找不到这个域名',
    tls_error: 'HTTPS 证书或加密握手有问题',
    reset: '连接被对方断开',
    unreachable: '连不上对方',
    source_changed: '数据源的设置和建任务时不一样了',
  }
  return text[code] ?? code
}

export const sourceProbeOp = defineOperation({
  name: 'source_probe',
  cli: 'source probe',
  summary:
    '让中枢立刻按数据源登记的地址探一次，写一条"手动"的采样，告诉你结果和用时（只限使用者本人；不显示对方回的内容）',
  input: z.strictObject({ id: sourceId }),
  positional: ['id'],
  userOnly: true,
  run: async (input: { id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return new HubClient({ ...ctx, timeoutMs: PROBE_CLI_TIMEOUT_MS }).request(
      'sources-probe',
      {},
      { id: input.id },
    )
  },
  human: (r: z.infer<typeof sourceProbeData>) =>
    `探了一次：${probeCodeText(r.code, r.http_status)}，用时 ${r.duration_ms} 毫秒。`,
})

export const taskEvidenceRecheckOp = defineOperation({
  name: 'task_evidence_recheck',
  cli: 'task evidence',
  summary:
    '让中枢对刚交的、还没签收或退回的结果单再查一次（约定带中枢取证的任务；只限使用者本人，没有次数上限）；正在查时返回正在查的那一次',
  input: z.strictObject({ id: taskId }),
  positional: ['id'],
  userOnly: true,
  run: async (input: { id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return new HubClient({ ...ctx, timeoutMs: PROBE_CLI_TIMEOUT_MS }).request(
      'task-evidence-recheck',
      {},
      input.id,
    )
  },
  human: ({ evidence, reused }: z.infer<typeof taskEvidenceRecheckData>) => {
    const outcome = evidence.state === 'running' ? 'pending' : evidence.state
    const text = `${evidenceOutcomeText({ outcome, code: evidence.code ?? null })}（第 ${evidence.attempt} 次）`
    return [
      `${reused ? '这份结果单已经有一次在查，没有另开' : '中枢又查了一次'}：${text}。`,
      evidence.state === 'pass'
        ? '检查通过了：普通任务已经自动完成；要你签收的任务，现在可以直接签收。'
        : `要签收的话加 --accept-unverified --evidence-attempt ${evidence.attempt} --evidence-outcome ${outcome}。`,
    ].join('\n')
  },
})
