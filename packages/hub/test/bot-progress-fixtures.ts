import type {
  BotProgressConfig,
  ProgressFailure,
  ProgressItem,
  ProgressReading,
  ProgressSnapshot,
  ReadProgress,
} from '@raindown/core'
import type { ProgressSource, ProgressSources } from '../src/bot-progress/service.ts'

/** 平台进度的假件（add-platform-progress）：登记放在内存里，每个 bot 读出什么由测试指定。 */

export const PLATFORM = '示例平台'
export const MINUTE = 60_000
export const DAY = 24 * 60 * MINUTE
export const T0 = Date.parse('2026-12-23T04:00:00.000Z')
export const at = (ms: number) => new Date(ms).toISOString()

export const item = (id: string, over: Partial<ProgressItem> = {}): ProgressItem => ({
  id,
  title: `事项 ${id}`,
  state: 'doing',
  updated_at: at(T0 - MINUTE),
  waiting_for: null,
  question: null,
  note: null,
  place: null,
  number: null,
  links: [],
  task_ids: [],
  ...over,
})
export const closedItem = (id: string, over: Partial<ProgressItem> = {}) =>
  item(id, { state: 'done', ...over })

export const snapshot = (
  open: ProgressItem[],
  closed: ProgressItem[] = [],
  platform = PLATFORM,
): ProgressSnapshot => ({ platform, read_at: at(T0), open, closed })

export const progressConfig = (id: string, platform = PLATFORM): BotProgressConfig => ({
  platform,
  open: [`/opt/demo/${id}`, 'open'],
  recent: [`/opt/demo/${id}`, 'recent'],
  items: '',
  fields: { id: 'id', title: 'title', status: 'status', updated_at: 'updated_at' },
  status: { doing: 'doing' },
})
export const source = (id: string, over: Partial<ProgressSource> = {}): ProgressSource => ({
  id,
  name: `名称 ${id}`,
  config: progressConfig(id),
  ...over,
})

export const readOk = (
  open: ProgressItem[],
  closed: ProgressItem[] = [],
  platform?: string,
): ProgressReading => ({ ok: true, snapshot: snapshot(open, closed, platform) })
export const readFailed = (
  reason: ProgressFailure['reason'] = 'command_failed',
): ProgressReading => ({ ok: false, failure: { reason, command: 'open' } })

type Behavior = (signal: AbortSignal | undefined) => ProgressReading | Promise<ProgressReading>

export function fakePlatform(...bots: ProgressSource[]) {
  let active = 0
  const fake = {
    bots,
    broken: new Set<string>(),
    /** 坏了、但看得出写了 `progress` 的。 */
    brokenProgress: [] as string[],
    unreadable: false,
    /** 按标识；没写的读出空的一份。 */
    behave: new Map<string, Behavior>(),
    calls: [] as string[],
    peak: 0,
    sources: (): ProgressSources => ({
      bots: [...fake.bots],
      broken: (id) => fake.unreadable || fake.broken.has(id) || fake.brokenProgress.includes(id),
      brokenProgress: fake.brokenProgress,
      unreadable: fake.unreadable,
    }),
    read: (async (config, o) => {
      const id = (config.open[0] as string).split('/').at(-1) as string
      fake.calls.push(id)
      active++
      fake.peak = Math.max(fake.peak, active)
      try {
        return (await fake.behave.get(id)?.(o?.signal)) ?? readOk([])
      } finally {
        active--
      }
    }) as ReadProgress,
  }
  return fake
}
