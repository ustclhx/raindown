import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DECISION_PATH_MAX,
  decisionPathFor,
  parseLedgerEvent,
  parseLedgerEventDraft,
  renderDecision,
  writeEntry,
} from '../src/index.ts'
import { validateKbFile } from '../src/kb/schema.ts'
import { initTempHome } from './helpers.ts'

/**
 * 主管决策的新路径与新格式（add-reviewed-knowledge 1B.7；task-proposal"生成决策条目"）：
 * `internal/decisions/<日期>-<提案标识>.md`，`type: decision`、`status: approved`；账本写入收口只收新路径，
 * 重放两种都收。
 */

const draft = {
  title: '缓存 TTL',
  expected_outcome: '命中率 90%',
  metric: '命中率',
  review_date: '2026-11-25',
  workspace: 'ws/product-res',
  decided_on: '2026-10-26',
  task_id: 't-1',
  goal: '调 TTL',
}

describe('决策条目', () => {
  test('路径是 internal/decisions/<日期>-<提案标识>.md，不带标题；最长日期与提案标识下不超过 64', () => {
    expect(decisionPathFor('2026-10-26', 'tp-ab12cd34ef56')).toBe(
      'internal/decisions/2026-10-26-ab12cd34ef56.md',
    )
    const longest = decisionPathFor('9999-12-31', `tp-${'f'.repeat(200)}`)
    expect(longest.length).toBeLessThanOrEqual(DECISION_PATH_MAX)
    expect(longest.startsWith('internal/decisions/9999-12-31-')).toBe(true)
    // 路径本身是合法的内部知识标识。
    const v = validateKbFile(longest, renderDecision(draft))
    expect(v.ok).toBe(true)
  })

  test('新格式：按内部知识的决策模式校验通过，本人写入成功；非本人写入 ai_forbidden_file', async () => {
    const content = renderDecision(draft)
    const checked = validateKbFile('internal/decisions/2026-10-26-ab12cd34ef56.md', content)
    if (!checked.ok) throw new Error(JSON.stringify(checked.error))
    expect(checked.data.tier).toBe('internal')
    const header = (checked.data as { header: Record<string, unknown> }).header
    expect(header).toMatchObject({
      type: 'decision',
      status: 'approved',
      decided_on: '2026-10-26',
      sources: ['task:t-1'],
      verified_on: null,
    })
    expect(content).toContain('## 原定回看日期\n\n2026-11-25')
    const home = await initTempHome('raindown-decision-')
    const id = 'internal/decisions/2026-10-26-ab12cd34ef56'
    const ai = await writeEntry(home, { id, content }, { actor: 'hub' })
    expect(!ai.ok && ai.error.code).toBe('ai_forbidden_file')
    const w = await writeEntry(home, { id, content }, { actor: 'user' })
    expect(w.ok).toBe(true)
    expect(readFileSync(join(home, 'brain', `${id}.md`), 'utf8')).toBe(content)
  })

  test('账本：新写入的任务提案事件只收 internal/decisions/，重放两种都收', () => {
    const event = (decision_path: string) => ({
      type: 'task_proposal.accepted',
      actor: 'user',
      workspace: 'ws/product-res',
      payload: { proposal_id: 'tp-1', task_id: 't_2', decision_path },
    })
    const fresh = parseLedgerEventDraft(event('internal/decisions/2026-10-26-ab12.md'))
    expect(fresh.ok).toBe(true)
    const legacy = parseLedgerEventDraft(event('decisions/2026-10-26-cache-ab12.md'))
    expect(!legacy.ok && legacy.error.code).toBe('invalid_event')
    const stored = (decision_path: string) => ({
      ...event(decision_path),
      seq: 7,
      ts: '2026-10-26T00:00:00.000Z',
    })
    for (const p of [
      'decisions/2026-10-26-cache-ab12.md',
      'internal/decisions/2026-10-26-ab12.md',
    ]) {
      expect(parseLedgerEvent(stored(p)).ok).toBe(true)
    }
  })
})
