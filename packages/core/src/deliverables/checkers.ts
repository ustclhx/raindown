import type { z } from 'zod'
import type { CheckResult } from '../ledger/delivery.ts'
import {
  type CheckerPhase,
  hubProbeParams,
  humanConfirmParams,
  requiredFieldsParams,
} from './schema.ts'
import type {
  CheckerDef,
  CheckOutcome,
  DeliverableSpec,
  NormalizedSheet,
  SheetProblem,
  SpecProblem,
} from './types.ts'

/**
 * 检查器登记表（add-delivery-tasks D3）。约定文件里的 `checker` 只能引用这里登记过的名字，
 * 参数只能是数据。登记三种：必填字段检查、人工确认与中枢取证（add-observations-and-triage D22）。
 */

/** 登记表：键是约定里引用的登记名，与 `id` 相同。加载与检查都可以注入另一张表（测试用）。 */
export type CheckerRegistry = Readonly<Record<string, CheckerDef<unknown>>>

/** 按自有键查登记表：`constructor`、`toString` 这类原型属性不算登记。 */
export const findChecker = (
  registry: CheckerRegistry,
  id: string,
): CheckerDef<unknown> | undefined => (Object.hasOwn(registry, id) ? registry[id] : undefined)

/** 文本、选项去掉首尾空白后为空，证据列表为空，都算没填；数值 0 是有效值。 */
const isFilled = (field: NormalizedSheet['fields'][number]): boolean => {
  switch (field.type) {
    case 'text':
      return field.text.trim().length > 0
    case 'doc':
      return field.doc.trim().length > 0
    case 'choice':
      return field.choice.trim().length > 0
    case 'number':
      return Number.isFinite(field.number)
    case 'evidence':
      return field.refs.length > 0
  }
}

type RequiredFieldsParams = z.output<typeof requiredFieldsParams>
type HumanConfirmParams = z.output<typeof humanConfirmParams>

/** 必填字段检查（intake）：列出的字段缺失或为空即不通过，逐个指出。 */
export const requiredFieldsChecker: CheckerDef<RequiredFieldsParams> = {
  id: 'required_fields',
  label: '必填项',
  phase: 'intake',
  params: requiredFieldsParams,
  crossCheck(params, spec) {
    const names = new Set(spec.fields.map((f) => f.name))
    const problems: SpecProblem[] = []
    params.fields.forEach((name, i) => {
      if (!names.has(name)) {
        problems.push({ path: `fields.${i}`, message: `\`${name}\` 不是约定中的字段` })
      }
    })
    return problems
  },
  run(sheet, params, spec) {
    const problems: SheetProblem[] = []
    for (const name of new Set(params.fields)) {
      const filled = sheet.fields.find((f) => f.name === name)
      if (filled !== undefined && isFilled(filled)) continue
      const label = spec.fields.find((f) => f.name === name)?.label ?? name
      problems.push({
        target: 'field',
        field: name,
        label,
        code: 'missing',
        message: `「${label}」必须填写`,
      })
    }
    return problems.length === 0 ? { outcome: 'pass' } : { outcome: 'fail', problems }
  },
}

/** 人工确认（review）：总是需要人看，带上约定里写的提示。 */
export const humanConfirmChecker: CheckerDef<HumanConfirmParams> = {
  id: 'human_confirm',
  label: '人工确认',
  phase: 'review',
  params: humanConfirmParams,
  run(_sheet, params) {
    return { outcome: 'needs_human', prompt: params.prompt }
  },
}

type HubProbeParams = z.output<typeof hubProbeParams>

/** 中枢取证的登记名（与账本里检查结果的 `checker` 相同）。 */
export const HUB_PROBE_CHECKER_ID = 'hub_probe'

/** 约定副本里中枢取证所指的数据源；没有这一项为 null。 */
export function hubProbeSourceOf(pinned: { spec: Pick<DeliverableSpec, 'checks'> }): string | null {
  const check = pinned.spec.checks.find((c) => c.checker === HUB_PROBE_CHECKER_ID)
  const source = (check?.params as { source?: unknown } | undefined)?.source
  return typeof source === 'string' ? source : null
}

/**
 * 中枢取证（review，D22）：结果单入账时记"等中枢查"（pending），随后由中枢对所指数据源登记的地址探一次，
 * 结果另记 `task.evidence_checked`。每份约定最多一项；数据源是否合格在建任务时现查。
 */
export const hubProbeChecker: CheckerDef<HubProbeParams> = {
  id: HUB_PROBE_CHECKER_ID,
  label: '中枢取证',
  phase: 'review',
  params: hubProbeParams,
  crossCheck(_params, spec) {
    const count = spec.checks.filter((c) => c.checker === HUB_PROBE_CHECKER_ID).length
    return count > 1 ? [{ path: '', message: '每份约定最多一项中枢取证（hub_probe）' }] : []
  },
  run() {
    return { outcome: 'pending' }
  },
}

/** 登记的全部检查器。 */
export const CHECKERS = {
  required_fields: requiredFieldsChecker,
  human_confirm: humanConfirmChecker,
  hub_probe: hubProbeChecker,
} as const satisfies CheckerRegistry

/**
 * 按固定副本跑某一阶段的全部检查，结果带上它在副本检查里的序号。
 * 固定副本在加载时已经核对过登记名与参数；这里查不到检查器、参数不合法，
 * 或检查器给出与阶段不符的结果（intake 要人看、review 不通过），都是程序错误，直接抛出。
 */
export function runChecks(
  phase: CheckerPhase,
  spec: DeliverableSpec,
  sheet: NormalizedSheet,
  registry: CheckerRegistry = CHECKERS,
): CheckResult[] {
  const results: CheckResult[] = []
  spec.checks.forEach((check, index) => {
    const def = findChecker(registry, check.checker)
    if (def === undefined) throw new Error(`固定副本第 ${index} 条检查的检查器未登记`)
    if (def.phase !== phase) return
    const params = def.params.safeParse(check.params)
    if (!params.success) throw new Error(`固定副本第 ${index} 条检查的参数不合法`)
    const outcome: CheckOutcome = def.run(sheet, params.data, spec)
    const base = { index, checker: def.id }
    if (outcome.outcome === 'pass') {
      results.push({ ...base, phase, outcome: 'pass' })
    } else if (outcome.outcome === 'fail' && phase === 'intake') {
      results.push({ ...base, phase, outcome: 'fail', problems: outcome.problems })
    } else if (outcome.outcome === 'needs_human' && phase === 'review') {
      results.push({ ...base, phase, outcome: 'needs_human', prompt: outcome.prompt })
    } else if (
      outcome.outcome === 'pending' &&
      phase === 'review' &&
      def.id === HUB_PROBE_CHECKER_ID
    ) {
      results.push({ index, checker: HUB_PROBE_CHECKER_ID, phase, outcome: 'pending' })
    } else {
      throw new Error(`检查器 ${def.id} 在 ${phase} 阶段给出了不允许的结果 ${outcome.outcome}`)
    }
  })
  return results
}
