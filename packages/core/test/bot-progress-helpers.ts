import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BotAnswersConfig, BotProgressConfig } from '../src/index.ts'

/** 平台进度测试共用：仓库里的假小程序，和一份最普通的登记。 */

const PROGRAM = join(import.meta.dir, 'fixtures', 'fake-platform.sh')

export const T0 = '2026-12-20T08:00:00.000Z'
/** 输出的外形：`{ result: { items, nextCursor } }`。 */
export const page = (items: unknown[], nextCursor: unknown = null) => ({
  result: { items, nextCursor },
})
export const entry = (uid: unknown, over: Record<string, unknown> = {}) => ({
  uid,
  title: `事项 ${uid}`,
  status: 'in_progress',
  updatedAt: T0,
  ...over,
})

export interface FakePlatform {
  dir: string
  /** 一条运行假小程序的命令。 */
  command(...args: string[]): string[]
  /** 准备一次输出；字符串原样写。 */
  gives(name: string, output: unknown): void
  missing(name: string): void
  /** 被调用的名字，按先后。 */
  calls(): string[]
  config(over?: Partial<BotProgressConfig>): BotProgressConfig
}

/** 本人的答复从哪读：和说明文档里的例子同一个外形。 */
export const answersConfig = (
  p: Pick<FakePlatform, 'command'>,
  over: Partial<BotAnswersConfig> = {},
): BotAnswersConfig => ({
  read: p.command('show', '{item}'),
  read_after: p.command('show', '{item}', '{after}'),
  records: 'result.events',
  fields: {
    id: 'id',
    at: 'at',
    questions: 'data.ask.questions[]',
    prompt: 'prompt',
    options: 'options[]',
    label: 'label',
    answers: 'data.answers',
    text: 'data.text',
  },
  owner: { at: 'actor', only: { kind: ['owner'], device: [null, 'demo-phone'] } },
  ...over,
})

/** 平台上的一条记录，和 `answersConfig` 对应；`who` 缺省是 bot。 */
export const record = (
  id: unknown,
  at: unknown,
  data: unknown = {},
  who: unknown = { kind: 'bot' },
) => ({
  id,
  at,
  actor: who,
  data,
})
export const OWNER = { kind: 'owner' }
export const askData = (
  prompt: string,
  options: unknown[] = [{ label: '通过' }, { label: '要改' }],
) => ({
  ask: { questions: [{ prompt, options }] },
})
/** 准备一个事项的几页记录，接在最后一页后面的是空的一页。 */
export function givesRecords(
  p: Pick<FakePlatform, 'gives'>,
  item: string,
  ...pages: { id: unknown }[][]
) {
  let name = `show-${item}`
  for (const events of [...pages, []]) {
    p.gives(name, { result: { events } })
    name = `show-${item}-${events.at(-1)?.id}`
  }
}

export function fakePlatform(root: string): FakePlatform {
  const dir = join(root, 'platform')
  mkdirSync(dir)
  const command = (...args: string[]) => ['/bin/sh', PROGRAM, dir, ...args]
  const p: FakePlatform = {
    dir,
    command,
    gives: (name, output) =>
      writeFileSync(
        join(dir, `${name}.json`),
        typeof output === 'string' ? output : JSON.stringify(output),
      ),
    missing: (name) => rmSync(join(dir, `${name}.json`)),
    calls: () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n'),
    config: (over = {}) => ({
      platform: '示例平台',
      open: command('open'),
      open_next: command('open', '{cursor}'),
      recent: command('recent'),
      items: 'result.items',
      next: 'result.nextCursor',
      fields: {
        id: 'uid',
        title: 'title',
        status: 'status',
        updated_at: 'updatedAt',
        waiting_for: 'wait.text',
        question: 'question.text',
        note: 'description',
        place: 'chat.title',
        number: 'number',
        links: 'links[].ref',
      },
      status: {
        planned: 'todo',
        in_progress: 'doing',
        needs_you: 'needs_owner',
        done: 'done',
        canceled: 'cancelled',
      },
      ...over,
    }),
  }
  p.gives('open', page([]))
  p.gives('recent', page([]))
  return p
}
