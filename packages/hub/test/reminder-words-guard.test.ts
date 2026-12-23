// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 样例代码里就是要写模板字符串
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import {
  type AdapterCapabilities,
  blockedReason,
  INBOX_BODY_MAX,
  INBOX_TITLE_MAX,
  type IsolationProbeRun,
  MISCONFIGURED_TEXT,
  PROBE_REQUIRED_DENY_ITEMS,
  taskAttemptEndReason,
} from '@raindown/core'
import ts from 'typescript'
import { BLOCKED_ITEM_MAX, blockedText } from '../src/inbox/blocked.ts'
import { ATTEMPT_END_LABEL, actorName, BLOCKED_LABEL, toolName } from '../src/inbox/words.ts'
import { probeFailedText, unisolatedText } from '../src/nodes/isolation-words.ts'

/**
 * 提醒写给不懂技术的人（inbox spec "提醒写给不懂技术的人"）：生成提醒的文件里，不能把账本的状态、原因、
 * 标识这些英文值直接拼进中文句子，要先换成说法。按字段名认，换个变量名就认不出；下面另把各种提醒真的生成一遍，
 * 查里面有没有排查用的词。
 */

const SRC = join(import.meta.dir, '..', 'src')
const FIX =
  '提醒里不直接写账本的英文值：卡住原因用 inbox/words.ts 的 BLOCKED_LABEL，结束原因用 ATTEMPT_END_LABEL，' +
  '工具用 toolName，谁做的用 actorName，隔离类用 nodes/isolation-words.ts；没有现成说法的在那里加一条映射'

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
  'executor',
  'setting',
  'node_id',
  'nodeId',
  'declared_layer',
  'applied_layer',
  'requirement',
  'detail',
  'reply_id',
  'lease_id',
])

/**
 * 现有的几处，只许减少，改掉一处就把数改小：
 * - `nodes/service.ts`：写进执行记录与卡住原文、给排查看的隔离判定，提醒里由 `blockedMessage` 与
 *   `isolation-words.ts` 换掉（下面生成一遍时核对）；
 * - `pr/comment-item.ts`：评论者的 GitHub 用户名，本来就是给人看的名字。
 */
const DEBT: Record<string, number> = { 'nodes/service.ts': 6, 'pr/comment-item.ts': 1 }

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
      ['inbox/blocked.ts', 'inbox/words.ts', 'nodes/isolation-words.ts'].includes(file),
  )

describe('提醒里不直接写账本的英文值', () => {
  test('生成提醒的文件：没有新的直接拼接，欠账只减不增', () => {
    expect(sources.length).toBeGreaterThan(6)
    const problems = sources.flatMap(({ file, text }) => {
      const hits = machineWords(file, text)
      const allowed = DEBT[file] ?? 0
      if (hits.length > allowed) return [...hits, `${file} 最多 ${allowed} 处`]
      return hits.length < allowed
        ? [`${file} 只剩 ${hits.length} 处了，请把 DEBT 里的数改小或删掉`]
        : []
    })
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
  /worker|harness|seatbelt|preferred|required|unknown|none\b|isolation:|派工|施加|探针|沙箱|租约|未隔离|结束事实|发起者|从终端推断|执行器|节点|[a-z]+_[a-z_]+/i
const ALLOWED = [/raindown [a-z -]+/g, /config\/node\.yaml/g, /isolation\.enforce/g, /per_day/g]
function plain(text: string) {
  const left = ALLOWED.reduce((s, re) => s.replace(re, ''), text)
  const hit = BANNED.exec(left)?.[0]
  if (hit) throw new Error(`提醒里出现了“${hit}”：${text}`)
}

const caps = (enforced: boolean, layer: 'seatbelt' | 'none' = 'seatbelt') =>
  ({
    credential_isolation: { layers: { 'danger-full-access': layer }, enforced },
  }) as Pick<AdapterCapabilities, 'credential_isolation'>
const run = (over: Partial<IsolationProbeRun> = {}): IsolationProbeRun => ({
  executor: 'codex-orca',
  setting: 'danger-full-access',
  declared_layer: 'seatbelt',
  applied_layer: 'seatbelt',
  passed: false,
  items: PROBE_REQUIRED_DENY_ITEMS.map((item) => ({
    item,
    expected: 'deny' as const,
    actual: 'allow' as const,
    ok: false,
    target: '/secret/path',
  })),
  ...over,
})

describe('各种提醒真的生成一遍', () => {
  test('每种卡住原因、结束原因都有说法；推断的才说不一定准，能重试的说明怎么接着做', () => {
    for (const reason of blockedReason.options) {
      plain(BLOCKED_LABEL[reason])
      const text = blockedText({
        reason,
        message: '它停下了',
        basis: 'inferred',
        lease_held: false,
      })
      plain(text)
      expect([reason, text.includes('不一定准')]).toEqual([
        reason,
        ['question', 'other'].includes(reason),
      ])
      expect([reason, text.includes('到任务页重试')]).toEqual([
        reason,
        ['crashed', 'workdir_missing', 'node_lost', 'other'].includes(reason),
      ])
      expect(
        blockedText({ reason, message: '它停下了', basis: 'reported', lease_held: false }),
      ).not.toContain('不一定准')
    }
    // 等授权：从终端弹窗认出来的（带请求编号）才是推断，工具接口直接报来的不是。
    expect(
      blockedText({
        reason: 'awaiting_approval',
        message: '想运行 git push',
        basis: 'inferred',
        request_id: 'q1',
        lease_held: true,
      }),
    ).toContain('不一定准')
    for (const reason of [...taskAttemptEndReason.options, 'unknown'] as const)
      plain(ATTEMPT_END_LABEL[reason])
    for (const tool of ['codex-orca', 'codex-exec', 'claude-sdk', 'fake'])
      expect(toolName(tool)).not.toBe(tool)
    expect(actorName('user', () => null)).toBe('你')
    expect(actorName('role:aa', () => '小助手')).toBe('角色「小助手」')
  })

  test('说明再长，后面的提示也在 Telegram 单条正文上限内；中枢判定没开始的换成人话', () => {
    const long = blockedText({
      reason: 'other',
      message: '长'.repeat(5000),
      basis: 'inferred',
      lease_held: false,
    })
    expect(long.length).toBeLessThanOrEqual(1500)
    expect(long).toContain('不一定准')
    expect(long).toContain('到任务页重试')
    expect(BLOCKED_ITEM_MAX).toBe(180)
    const blocked = (message: string) =>
      blockedText({ reason: 'other', message, lease_held: false })
    const lacking = blocked('isolation_unavailable：执行配置 dev 要求隔离（isolation: required）')
    plain(lacking)
    expect(lacking).toContain('没有做得到的电脑')
    expect(lacking).not.toContain('不一定准')
    const missing = blocked('isolation_unavailable：无法确认执行配置 dev 的隔离要求')
    plain(missing)
    expect(missing).toContain('执行配置找不到，或者写得有问题')
  })

  const now = Date.parse('2026-12-23T00:00:00.000Z')
  const report = (r: IsolationProbeRun[], at = '2026-12-23T00:00:00.000Z') => ({
    ran_at: at,
    macos_version: '15.0',
    runs: r,
  })
  const S = 'danger-full-access' as const
  test.each([
    ['旧版本', {}, S, null, '更新到最新版'],
    ['不支持', caps(true, 'none'), S, null, '还不支持限制'],
    ['用法不明', caps(true), undefined, null, '看不出'],
    ['没打开', caps(false), S, null, 'isolation.enforce'],
    ['没检查过', caps(true), S, null, '还没有收到检查结果'],
    ['检查太旧', caps(true), S, report([run()], '2026-12-20T00:00:00.000Z'), '隔得太久'],
    ['检查没过', caps(true), S, report([run()]), '不该读到却能读到：Raindown 的登录凭据'],
  ] as const)(
    '没有限制读写范围（%s）：写明电脑、工具、要不要管、怎么管',
    (_, c, setting, probe, part) => {
      const t = unisolatedText({
        computer: '书房的电脑',
        executor: 'codex-orca',
        target: { role: 'dev', requirement: 'preferred', setting, network: false },
        capabilities: c,
        probe: probe as never,
        task_id: 't-1',
        now,
      })
      plain(t.title)
      plain(t.body)
      expect(t.title).toBe(
        probe !== null || _ === '没检查过'
          ? '书房的电脑上 Codex 的读写限制没能确认'
          : '书房的电脑上的 Codex 跑任务时没有限制读写范围',
      )
      expect(t.body).toContain(probe !== null || _ === '没检查过' ? '确认之前，先别' : '就不用管')
      expect(t.body).toMatch(/想(限制|确认|处理)的话：/)
      expect(t.body).toContain(part)
      expect(t.title.length).toBeLessThanOrEqual(INBOX_TITLE_MAX)
      expect(t.body.length).toBeLessThanOrEqual(INBOX_BODY_MAX)
    },
  )

  test('检查转为不通过：写明哪几样没拦住、影响和要做什么，不带路径与检查项标识', () => {
    const t = probeFailedText({ computer: '书房的电脑', runs: [run()] })
    plain(t.title)
    plain(t.body)
    expect(t.body).not.toContain('/secret/path')
    expect(t.body).toContain('影响：')
    expect(t.body).toContain('要做的：')
    // 网页卡片正文只露出前几行：清单再长，影响和要做的也在它前面。
    expect(t.body.indexOf('要做的：')).toBeLessThan(t.body.indexOf('\n- '))
    const broken = probeFailedText({
      computer: 'x',
      runs: [run({ items: [], error: { code: 'spawn_failed', message: '内部说明' } })],
    })
    plain(broken.body)
    expect(broken.body).toContain('检查没能跑起来')
    expect(broken.body).not.toContain('内部说明')
  })

  test('自动化配置有问题的说法', () => {
    for (const text of Object.values(MISCONFIGURED_TEXT))
      plain(text.replaceAll(/`?task_create`?/g, ''))
  })
})

test('检查清单区分跳过的必查项、带编号的连接和本应可用的凭据', () => {
  const r = run()
  r.items = r.items.map((i) => ({ ...i, actual: i.item === 'read.hub_token' ? 'skipped' : 'deny' }))
  for (const item of ['connect.orca_port.1234', 'connect.orca_socket.1']) {
    r.items.push({ item, expected: 'deny', actual: 'allow', ok: false })
  }
  r.items.push({ item: 'read.own_task_token', expected: 'allow', actual: 'deny', ok: false })
  const t = probeFailedText({ computer: '书房', runs: [r] })
  expect(t.body).toContain('漏查了：Raindown 的登录凭据')
  expect(t.body).toContain('不该连上却能连上：Orca 的控制入口')
  expect(t.body).toContain('该能用却用不了：这张任务自己的凭据')
  expect(t.body).not.toContain('connect.')
})

test('工具仍在等待回复时不引导重试，说明再长也保留推断提示', () => {
  const body = blockedText({
    reason: 'other',
    message: '字'.repeat(2000),
    basis: 'inferred',
    lease_held: true,
  })
  expect(body).not.toContain('重试')
  expect(body.length).toBeLessThanOrEqual(1500)
  expect(body).toContain('不一定准')
})

test('没有开始的任务只说先改好再重试，不叫人回复它', () => {
  const body = blockedText({
    reason: 'other',
    message: 'isolation_unavailable：执行配置 dev 要求隔离',
    lease_held: false,
  })
  expect(body).toContain('处理好后再重试')
  expect(body).not.toContain('回复它')
})
