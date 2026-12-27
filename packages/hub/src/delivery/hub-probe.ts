import {
  type CheckerRegistry,
  fail,
  HUB_PROBE_CHECKER,
  loadDeliverable,
  ok,
  type PinnedDeliverable,
  type ProbeSnapshot,
  probeCriteriaDigest,
  type RegisteredSecrets,
  type Result,
  readSource,
} from '@raindown/core'

/** 建任务时的中枢取证（add-observations-and-triage D22）；使用者建单和从对话起任务共用。 */

/** 约定副本里中枢取证所指的数据源；没有这一项为 null。 */
export function hubProbeSourceOf(pinned: PinnedDeliverable): string | null {
  const check = pinned.spec.checks.find((c) => c.checker === HUB_PROBE_CHECKER)
  const source = (check?.params as { source?: unknown } | undefined)?.source
  return typeof source === 'string' ? source : null
}

/**
 * 取证快照：约定里有 hub_probe 时，所指数据源必须存在、与任务同一项目、是内部的、带探测，
 * 否则 `invalid_deliverable`；通过时固定标识、项目、来源与探测判据摘要。没有这一项为 null。
 */
export async function hubProbeSnapshot(
  home: string,
  name: string,
  workspace: string,
  load: { registry?: CheckerRegistry; registeredSecrets: RegisteredSecrets },
): Promise<Result<ProbeSnapshot | null>> {
  const pinned = loadDeliverable(home, name, load)
  // 约定本身的问题留给正式读取时报。
  if (!pinned.ok) return ok(null)
  const id = hubProbeSourceOf(pinned.data)
  if (id === null) return ok(null)
  const read = await readSource(home, id)
  const src = read.state === 'ok' ? read.source : null
  if (!src || src.workspace !== workspace || src.origin !== 'internal' || !src.probe) {
    return fail(
      'failure',
      'invalid_deliverable',
      `交付约定 ${name} 的中枢取证指向数据源 ${id}，它必须是同一项目里内部的、登记了探测地址的数据源`,
      { problems: [{ path: 'checks', message: '取证的数据源必须是同一项目里内部的、带探测的' }] },
    )
  }
  return ok({
    id: src.id,
    workspace: src.workspace,
    origin: 'internal',
    criteria: probeCriteriaDigest(src.probe),
  })
}
