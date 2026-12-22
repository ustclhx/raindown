import { isProbeCode, type ProbeOutcome, probeOutcomeOf } from '@raindown/core'

/**
 * 采样里探测细节（`samples.probe`，读取器写，第 3 节）中查数据与监测状态要用的几项：
 * 结果码 `code`（D6）与是否本人"再探一次"写的 `manual`。不认识的写法当作没有探测细节。
 */
export interface ProbeFacts {
  code: string
  outcome: ProbeOutcome
  manual: boolean
}

export function probeFacts(probe: Record<string, unknown> | null): ProbeFacts | null {
  const code = probe?.code
  if (typeof code !== 'string' || !isProbeCode(code)) return null
  return {
    code,
    outcome: probeOutcomeOf(code) as ProbeOutcome,
    manual: probe?.manual === true,
  }
}
