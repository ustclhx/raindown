import {
  earliestJudgeOn,
  JUDGE_ON_AFTER_DECIDED_MESSAGE,
  judgeOnProblem,
  listSources,
  localDate,
  MEASURE_PAIR_MESSAGE,
  type Measure,
  measureBody,
  measureSchema,
} from '@raindown/core'
import { batchTime } from '../outcomes/preview.ts'
import { MEASURE_DEFAULTS } from './knowledge-form.ts'

/**
 * 决策表单的度量与审知识修改页的度量人话（add-decision-outcomes D8，第 7 节 7.3）。
 *
 * - 数据源下拉只列内部数据源：项目已定（修改，或新建时已选了项目）只列这个项目的；
 * - 判定日预填"下一次算日报的日期 + 1 + 观察天数"（D3），下一次算日报按收件箱的摘要时间；
 * - 保存失败时按度量的哪一项报错，说法写给不懂技术的人，不出现字段名。
 */

export interface MeasureSourceOption {
  id: string
  name: string
  workspace: string
  kind: 'probe' | 'push'
  /** 推送类、登记了每天推一次（间隔 1440 分钟）：提示推送时间离 0 点至少留一小时。 */
  daily: boolean
}

export interface MeasureFormInfo {
  /** null：数据源目录读不出来，不等于没有。 */
  sources: MeasureSourceOption[] | null
  /** 下一次算日报的日期与钟点。 */
  next: { date: string; time: string }
  /** 按表单里的观察天数（没填按缺省）算的最早判定日。 */
  earliest: string
}

/** 一天的分钟数：推送间隔正好一天的数据源是"每天推一次"。 */
const DAY_MINUTES = 1440

/** 数据源目录里的内部数据源（读不出来的文件跳过；目录读不出来为 null）。 */
async function readInternalSources(home: string): Promise<MeasureSourceOption[] | null> {
  const listed = await listSources(home).catch(() => null)
  if (listed === null || (listed.dir.state !== 'ok' && listed.dir.state !== 'missing')) return null
  const out: MeasureSourceOption[] = []
  for (const e of listed.entries) {
    if (!e.ok || e.source.origin !== 'internal') continue
    out.push({
      id: e.id,
      name: e.source.name,
      workspace: e.source.workspace,
      kind: e.source.probe ? 'probe' : 'push',
      daily: !e.source.probe && e.source.expect_every_minutes === DAY_MINUTES,
    })
  }
  return out
}

/** 只用来把数据源写成名字：目录读不出来时为空，写标识。 */
export const internalSources = async (home: string): Promise<MeasureSourceOption[]> =>
  (await readInternalSources(home)) ?? []

export async function measureFormInfo(
  home: string,
  o: { workspace: string; observeDays: string; nextAt: number },
): Promise<MeasureFormInfo> {
  const all = await readInternalSources(home)
  const date = localDate(new Date(o.nextAt))
  const days = Number(o.observeDays)
  const observe = Number.isInteger(days) && days >= 1 && days <= 90 ? days : 7
  return {
    sources: all?.filter((s) => s.workspace === o.workspace) ?? null,
    next: { date, time: batchTime(o.nextAt) },
    earliest: earliestJudgeOn(date, observe),
  }
}

/** 新写度量的缺省：观察天数、最少次数，判定日按下一次算日报算。只填空着的项。 */
export function withMeasureDefaults<
  T extends { m_observe_days: string; m_min_samples: string; judge_on: string },
>(v: T, nextAt: number): T {
  const out = { ...v }
  if (out.m_observe_days === '') out.m_observe_days = MEASURE_DEFAULTS.m_observe_days
  if (out.m_min_samples === '') out.m_min_samples = MEASURE_DEFAULTS.m_min_samples
  if (out.judge_on === '') {
    const date = localDate(new Date(nextAt))
    out.judge_on = earliestJudgeOn(date, Number(out.m_observe_days) || 7)
  }
  return out
}

/** 选的数据源是探测还是推送（探测不分对象、只看用时）；没选或不在这个项目里为 null。 */
export const measureSourceKind = (
  sources: readonly MeasureSourceOption[],
  id: string,
): MeasureSourceOption['kind'] | null => sources.find((s) => s.id === id.trim())?.kind ?? null

/** 越线条件没写全：按数据源的种类说要填什么（探测只有用时一个数，推送才能挑看哪一项）。 */
const THRESHOLD_PROBLEM = {
  probe:
    '选了“越过某个数的比例”，要写清怎样算异常：选好怎么比，并在这里填一个数。探测比的是用时，单位毫秒。',
  push: '选了“越过某个数的比例”，要写清怎样算异常：看哪一项（不填就看数值）、怎么比，并在这里填一个数。',
  unknown: '选了“越过某个数的比例”，要写清怎样算异常：先选数据源，再选怎么比，并在这里填一个数。',
} as const

const PERCENT_TEXT = '要写 0–100 的数，最多两位小数。'

/**
 * 写入校验的一条问题 → 度量的哪一项、怎么说。不是度量与判定日的问题返回 null（照原来的办法处理）。
 * 不用写入函数的原话：原话里有字段名（给改文件的人看的）。
 */
export function measureProblem(
  field: string,
  code: string | undefined,
  message: string,
  kind: MeasureSourceOption['kind'] | null,
): { key: string; text: string } | null {
  if (field === 'judge_on') {
    return {
      key: 'judge_on',
      text:
        message === JUDGE_ON_AFTER_DECIDED_MESSAGE
          ? '判定日要晚于决定的日期。'
          : message === MEASURE_PAIR_MESSAGE
            ? '写了成效目标就要填判定日。'
            : '请填一个真实的日期。',
    }
  }
  if (field !== 'measure' && !field.startsWith('measure.')) return null
  const sub = field.slice('measure.'.length)
  if (code === 'measure_source' || sub === 'source')
    return { key: 'm_source', text: '请从下拉框里选这个项目的一个内部数据源。' }
  switch (sub) {
    case 'metric':
      return { key: 'm_metric', text: '请选看什么：失败的比例，或越过某个数的比例。' }
    case 'subject':
      return {
        key: 'm_subject',
        text: '对象只能写 1–64 个英文字母、数字或 ._:/-；不填就把所有对象合在一起算。',
      }
    case 'threshold.field':
      return {
        key: 'm_threshold_key',
        text: '只能写推送数据里某一项的名字（小写英文字母、数字或下划线，最多 32 个）；不填就看数值。',
      }
    case 'threshold.op':
      return { key: 'm_threshold_op', text: '请选怎么比：大于、不小于、小于或不大于。' }
    case 'threshold':
    case 'threshold.value':
      return { key: 'm_threshold_value', text: THRESHOLD_PROBLEM[kind ?? 'unknown'] }
    case 'baseline':
      return { key: 'm_baseline', text: PERCENT_TEXT }
    case 'target':
      return { key: 'm_target', text: PERCENT_TEXT }
    case 'observe_days':
      return { key: 'm_observe_days', text: '要写 1–90 的整数。' }
    case 'min_samples':
      return { key: 'm_min_samples', text: '要写 1–1000000 的整数。' }
    default:
      return { key: 'm_metric', text: '成效目标写得不对，请按下面各项重新选填。' }
  }
}

/** 文件头部里的度量写成一句（不带标题）；没写度量为 null，写得不对为 `invalid`。 */
export function headerMeasureWords(
  header: Record<string, unknown> | null,
  sources: readonly MeasureSourceOption[],
): string | null | 'invalid' {
  if (header === null || header.measure === undefined) return null
  const m = measureSchema.safeParse(header.measure)
  if (
    !m.success ||
    typeof header.judge_on !== 'string' ||
    judgeOnProblem(
      header.judge_on,
      typeof header.decided_on === 'string' ? header.decided_on : undefined,
    ) !== null
  )
    return 'invalid'
  const measure: Measure = m.data
  const source = sources.find((s) => s.id === measure.source)
  return measureBody({
    sourceName: source?.name ?? measure.source,
    kind: source?.kind ?? 'push',
    measure,
    judge_on: header.judge_on,
  })
}
