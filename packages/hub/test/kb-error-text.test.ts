import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { KB_ERROR_TEXT, type KbAction, kbErrorText } from '../src/ui/kb-error-text.ts'
import { FORBIDDEN_WEB_WORDS } from './web-wording.ts'

/**
 * 知识页保存、审知识修改批准与驳回没成时的说法（add-reviewed-knowledge 8B.5）：写入与批准路径上会返回的每个错误码，
 * 在 `KB_ERROR_TEXT` 里都要有一句；不会走到网页的码写在下面并说明为什么。新加了错误码却没给网页说法，这里失败。
 */

const ROOT = join(import.meta.dir, '..', '..', '..')

/** 本人保存（writeKnowledge）与批准、驳回知识修改会经过的源码。 */
const SOURCES = [
  'packages/core/src/write/knowledge.ts',
  'packages/core/src/write/commit.ts',
  'packages/core/src/write/lock.ts',
  'packages/core/src/write/secrets.ts',
  'packages/core/src/write/diagnostics.ts',
  'packages/core/src/kb/knowledge.ts',
  'packages/core/src/kb/git-read.ts',
  'packages/core/src/kb/schema.ts',
  'packages/hub/src/suggestions/kb-diff.ts',
  'packages/hub/src/suggestions/auto.ts',
  'packages/hub/src/suggestions/revert.ts',
  'packages/hub/src/suggestions/service.ts',
]

/** 这些文件里有、但网页的知识写入与批驳走不到的码（码 → 为什么）。 */
const NOT_FROM_WEB: Record<string, string> = {
  ai_forbidden_file: '只有角色身份会被拒，网页是本人',
  already_exists: 'commitWrite 的新建检查，知识写入不经过它（名字被占由页面先查）',
  base_conflict: 'commitWrite 的并发检查，知识写入用自己的三处一致核对',
  invalid_actor: 'commitWrite 的操作者检查，知识写入不经过它',
  invalid_change: 'commitWrite 的参数检查，知识写入不经过它',
  forbidden: '任务建议的权限检查',
  norms_unclear: '建任务时才有，知识写入与批驳不经过它',
  role_not_authorized: '任务建议的执行人检查',
  too_many_suggestions: '角色提建议时的名额',
  unknown_role: '任务建议的执行人检查',
  secret_suspected: '提建议时的密钥检查（角色）',
  unauthorized: '网页先查会话，没登录不会走到服务',
  invalid_field: '校验问题里的码（逐项红字），不是顶层错误',
  kb_not_restorable: '退回时没恢复的原因，记进建议的 revert.reason，不作为错误返回',
  // 页面自己先处理、另有说法的：
  entry_changed: '修改页按打开时的摘要核对，换成最新内容并保留草稿',
}

function codesIn(file: string): string[] {
  const text = readFileSync(join(ROOT, file), 'utf8')
  const out = new Set<string>()
  for (const m of text.matchAll(/fail\(\s*'(?:usage|failure|retryable)',\s*'([a-z_]+)'/g))
    out.add(m[1] as string)
  for (const m of text.matchAll(/kind:\s*'(?:usage|failure|retryable)',\s*code:\s*'([a-z_]+)'/g))
    out.add(m[1] as string)
  return [...out]
}

describe('知识写入与批驳的错误码都有网页说法', () => {
  test('源码里的每个错误码：在说法表里，或写明为什么走不到网页', () => {
    const missing = SOURCES.flatMap((f) =>
      codesIn(f)
        .filter((c) => !Object.hasOwn(KB_ERROR_TEXT, c) && !Object.hasOwn(NOT_FROM_WEB, c))
        .map((c) => `${f}: ${c}`),
    )
    // 失败时：在 packages/hub/src/ui/kb-error-text.ts 的 KB_ERROR_TEXT 里给这个码写一句（这次没有保存／批准／驳回、
    // 知识库变没变、现在做什么）；确实走不到网页的，写进上面的 NOT_FROM_WEB 并说明为什么。
    expect(missing).toEqual([])
  })

  test('每一句都说清这次没成，并且不含网页禁用的写法', () => {
    const actions: KbAction[] = ['save', 'approve', 'reject', 'revert', 'resume', 'on', 'off']
    const bad: string[] = []
    for (const code of Object.keys(KB_ERROR_TEXT)) {
      for (const a of actions) {
        for (const reason of [
          undefined,
          'uncommitted_changes',
          'approval_pending',
          'history_mismatch',
          'auto_pending',
          'verdict',
        ]) {
          const t = kbErrorText(a, code, reason)
          const said =
            /这次没有(保存|批准|驳回|退回|恢复|开启|关闭)|没有改动，不用保存|没有生效|没能确认/.test(
              t,
            )
          const words = FORBIDDEN_WEB_WORDS.filter(([re]) => re.test(t)).map(([re]) => re.source)
          if (!said || words.length > 0)
            bad.push(`${code}/${a}/${reason ?? '-'}: ${words.join(',')}`)
        }
      }
    }
    expect(bad).toEqual([])
  })

  test('退回、接着恢复被拒的每个原因都有自己的一句', () => {
    const text = readFileSync(join(ROOT, 'packages/hub/src/suggestions/revert.ts'), 'utf8')
    const reasons = [...text.matchAll(/refused\(\s*'([a-z_]+)'/g)].map((m) => m[1] as string)
    expect(reasons.length).toBeGreaterThanOrEqual(3)
    // 失败时：在 kb-error-text.ts 的 OTHER_ACTION_TEXT.conflict 里给这个原因写一句。
    expect(
      reasons.filter((r) =>
        (['revert', 'resume'] as const).every(
          (a) => kbErrorText(a, 'conflict', r) === kbErrorText(a, 'conflict'),
        ),
      ),
    ).toEqual([])
  })
})
