// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 样例代码里就是要写模板字符串
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { blockedReason, MISCONFIGURED_TEXT } from '@raindown/core'
import ts from 'typescript'
import { BLOCKED_ITEM_MAX, blockedText } from '../src/inbox/blocked.ts'
import { BLOCKED_LABEL } from '../src/inbox/words.ts'

/**
 * 提醒写给不懂技术的人（inbox spec "提醒写给不懂技术的读者"）：生成提醒的文件里，不能把账本的状态、原因、
 * 标识这些英文值直接拼进中文句子，要先换成说法。按字段名认，换个变量名就认不出；下面另把各种提醒真的生成一遍，
 * 查里面有没有排查用的词。
 */

const SRC = join(import.meta.dir, '..', 'src')
const FIX =
  '提醒里不直接写账本的英文值：卡住原因用 inbox/words.ts 的 BLOCKED_LABEL；没有现成说法的在那里加一条映射'

/** 装的是给程序用的英文值或标识的字段。 */
const MACHINE = new Set([
  'reason',
  'prior_reason',
  'blocked_reason',
  'status',
  'state',
  'kind',
  'basis',
  'outcome',
  'code',
  'actor',
  'requested_by',
  'by',
  'detail',
  'reply_id',
  'claim_id',
])

const nameOf = (e: ts.Expression): string | null =>
  ts.isPropertyAccessExpression(e) ? e.name.text : ts.isIdentifier(e) ? e.text : null

/** 这个表达式会不会原样把字段值写出来（`a.reason`、`a.reason ?? '…'`、三元的两支）。 */
function machine(e: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e))
    return machine(e.expression)
  if (ts.isConditionalExpression(e)) return machine(e.whenTrue) || machine(e.whenFalse)
  if (ts.isBinaryExpression(e)) return machine(e.left) || machine(e.right)
  return MACHINE.has(nameOf(e) ?? '')
}

/** 不是给使用者看的：接口的错误说明、日志、抛出的异常、幂等键。 */
function internal(n: ts.Node): boolean {
  for (let p = n.parent; p; p = p.parent) {
    if (ts.isThrowStatement(p)) return true
    if (ts.isCallExpression(p)) {
      const callee = p.expression.getText()
      if (callee === 'fail' || /logger\?*\.|\.(warn|info|error)$/.test(callee)) return true
    }
    if (ts.isFunctionLike(p)) return false
  }
  return false
}

export function machineWords(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const out: string[] = []
  const visit = (n: ts.Node) => {
    if (ts.isTemplateExpression(n) && !internal(n)) {
      const fixed = [n.head.text, ...n.templateSpans.map((s) => s.literal.text)].join('')
      if (/\p{Script=Han}/u.test(fixed)) {
        for (const s of n.templateSpans) {
          if (!machine(s.expression)) continue
          const line = source.getLineAndCharacterOfPosition(s.getStart()).line + 1
          out.push(`${file}:${line} \${${s.expression.getText()}}`)
        }
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(source)
  return out
}

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) return files(p)
    return /\.tsx?$/.test(name) ? [p] : []
  })
}

/** 生成提醒的文件：建收件箱条目的，加上专门放说法的。 */
const sources = files(SRC)
  .map((p) => ({ file: relative(SRC, p), text: readFileSync(p, 'utf8') }))
  .filter(
    ({ file, text }) =>
      (text.includes('inboxItemCreated(') && file !== 'inbox/item.ts') ||
      ['inbox/blocked.ts', 'inbox/words.ts'].includes(file),
  )

describe('提醒里不直接写账本的英文值', () => {
  test('生成提醒的文件：没有直接拼接', () => {
    expect(sources.length).toBeGreaterThan(6)
    const problems = sources.flatMap(({ file, text }) => machineWords(file, text))
    if (problems.length > 0) throw new Error(`${problems.join('\n')}\n${FIX}`)
  })

  test('检查本身认得出直接拼接，不误伤映射、日志与接口错误', () => {
    const count = (code: string) => machineWords('x.ts', code).length
    expect(count('const a = `上次卡住：${b.payload.reason}`')).toBe(1)
    expect(count('const a = `结束事实：${p.reason ?? "未记录"}`')).toBe(1)
    expect(count('const a = `发起者：${requested_by}`')).toBe(1)
    expect(count('const a = `为什么停下：${LABEL[b.reason]}`')).toBe(0)
    expect(count("fail('failure', 'x', `任务状态为 ${task.status}`)")).toBe(0)
    expect(count('const id = `${a.reason}.${b}`')).toBe(0)
  })
})

/** 排查用的词与英文值：不许出现在提醒里（命令、设置名除外）。 */
const BANNED =
  /worker|harness|unknown|none\b|派工|探针|沙箱|租约|发起者|执行器|节点|[a-z]+_[a-z_]+/i
const ALLOWED = [/raindown [a-z -]+/g, /per_day/g]
function plain(text: string) {
  const left = ALLOWED.reduce((s, re) => s.replace(re, ''), text)
  const hit = BANNED.exec(left)?.[0]
  if (hit) throw new Error(`提醒里出现了“${hit}”：${text}`)
}

describe('各种提醒真的生成一遍', () => {
  test('每种卡住原因都有说法；缺什么、试过什么各有上限，说明照写', () => {
    for (const reason of blockedReason.options) {
      plain(BLOCKED_LABEL[reason])
      plain(blockedText({ reason, message: '它停下了', basis: 'reported' }))
    }
    const long = blockedText({
      reason: 'other',
      message: '概述',
      missing: '缺'.repeat(5000),
      tried: '试'.repeat(5000),
      basis: 'reported',
    })
    expect(BLOCKED_ITEM_MAX).toBe(180)
    expect(long.length).toBeLessThanOrEqual(2 * (BLOCKED_ITEM_MAX + 6) + 4)
    expect(long.endsWith('\n概述')).toBe(true)
  })

  test('自动化配置有问题的说法', () => {
    for (const text of Object.values(MISCONFIGURED_TEXT))
      plain(text.replaceAll(/`?task_create`?/g, ''))
  })
})
