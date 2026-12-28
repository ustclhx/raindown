import { describe, expect, test } from 'bun:test'
import { roleShowOp, type WakeRecentRecord } from '../src/index.ts'

/** `raindown role show` 里最近的通知：全是任务时和没有对话以前逐字节一样（add-conversation D14）。 */

const A = 't-20261221-000000-aaaaaa'
const B = 't-20261221-000000-bbbbbb'
const line = (triggers: WakeRecentRecord['triggers'], more_triggers = 0) =>
  roleShowOp
    .human?.({
      role: { id: 'aa', role: null, active_credentials: 0, problems: [] },
      credentials: [],
      wake: null,
      recent_wakes: [
        {
          started_at: '2026-12-21T00:00:00.000Z',
          duration_ms: 5,
          method: 'url',
          result: 'ok',
          trigger: 'auto',
          triggers,
          more_triggers,
        },
      ],
    } as never)
    .split('\n')
    .at(-1)

describe('最近的通知', () => {
  test('全是任务', () => {
    const tasks: WakeRecentRecord['triggers'] = [
      { event: 'task.created', task_id: A },
      { event: 'task.returned', task_id: B },
    ]
    const head = '  2026-12-21T00:00:00.000Z  有活时自动发  调用地址  结果 ok  用时 5 毫秒'
    expect(line(tasks)).toBe(`${head}  任务 ${A}、${B}`)
    expect(line(tasks, 3)).toBe(`${head}  任务 ${A}、${B} 等另外 3 个`)
  })

  test('混着对话', () => {
    expect(
      line([
        { event: 'chat.sent', task_id: 'q-0123456789abcdef' },
        { event: 'task.created', task_id: A },
      ]),
    ).toEndWith(`  对话 q-0123456789abcdef、任务 ${A}`)
  })
})
