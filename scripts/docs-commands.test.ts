import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import type { z } from 'zod'
import { commands } from '../packages/cli/src/commands/index.ts'
import { GLOBAL_OPTIONS, matchCommand } from '../packages/cli/src/run.ts'
import { operations } from '../packages/core/src/index.ts'
import { parseBotArgs } from './demo-bot.ts'

/**
 * 演示文档里的命令按真实的命令行定义核对：命令在不在、选项有没有、位置参数和必填的够不够、写死的值合不合法。
 * 代码块和行内代码都看。报错写明哪一条、错在哪：照 `raindown <命令> --help` 改文档。
 */

/** 文档里由读者填的值：`<旧任务>`、`$VAR`、`$(…)`。只核对有没有，不核对内容。 */
const FILL = '\u0001'

/** 拆成一条条简单命令：管道、分号、换行分开，去掉引号和重定向；`$(…)` 里的另算一条。 */
function simpleCommands(script: string): string[][] {
  const nested: string[] = []
  const text = script
    .replace(/(?<!<)<(?!<)[^<>\n]+>/g, FILL)
    // 引号外、单词开头的 # 到行尾是说明。
    .replace(/("[^"]*"|'[^']*')|(?<![^\s;|&(])#.*/g, (_, quoted?: string) => quoted ?? '')
    .replace(/\\\n/g, ' ')
    .replace(/\$\(([^()]*)\)/g, (_, inner: string) => {
      nested.push(inner)
      return FILL
    })
    .replace(/\$\{?\w+\}?/g, FILL)
  const out: string[][] = []
  for (const line of text.split('\n')) {
    let words: string[] = []
    const token = /\d?[<>]+&?\s*(?:"[^"]*"|\S+)|(?:"[^"]*"|'[^']*'|[^\s"'|;&<>])+|[|;&]+/g
    for (const [t] of line.matchAll(token)) {
      if (/^[|;&]+$/.test(t)) {
        out.push(words)
        words = []
      } else if (!/^\d?[<>]/.test(t)) words.push(t.replace(/"([^"]*)"|'([^']*)'/g, '$1$2'))
    }
    out.push(words)
  }
  return [...out.filter((w) => w.length > 0), ...nested.flatMap(simpleCommands)]
}

/** 写一段话的位置参数；编号这类多写一个就是错。 */
const PROSE = new Set(['goal', 'reason', 'summary', 'text', 'query'])

/** 这条命令行错在哪；没有错为 null。 */
function problemOf(argv: string[]): string | null {
  const command = matchCommand(
    argv.filter((a) => !a.startsWith('-')),
    commands,
  )
  if (!command) return '没有这条命令'
  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: argv,
      options: { ...GLOBAL_OPTIONS, ...command.options } as never,
      allowPositionals: true,
      allowNegative: true,
      strict: true,
    })
  } catch (e) {
    return (e as Error).message
  }
  const op = operations.find((o) => o.cli === command.name)
  if (!op || parsed.values.help || parsed.values.file !== undefined) return null
  const shape = op.input.shape as Record<string, z.ZodType>
  const positional = (op.positional ?? []) as string[]
  const args = parsed.positionals.slice(command.name.split(' ').length)
  const list = (key: string) =>
    shape[key]?.safeParse([]).success || shape[key]?.safeParse(['x']).success
  const last = positional.at(-1)
  // 末尾的一段话可以不加引号，命令行会用空格接起来。
  if (PROSE.has(last ?? '') && args.length > positional.length)
    args.push(args.splice(positional.length - 1).join(' '))
  if (args.length > positional.length && !(last && list(last)))
    return `多了位置参数：${args.slice(positional.length).join(' ')}`
  const given = parsed.values as Record<string, unknown>
  for (const [key, schema] of Object.entries(shape)) {
    const i = positional.indexOf(key)
    const flag =
      op.cliFlags?.[key as never] ??
      key.replace(/[A-Z_]/g, (c) => `-${c === '_' ? '' : c.toLowerCase()}`)
    const value = i < 0 ? given[flag] : key === last && list(key) ? args.slice(i) : args[i]
    const name = i < 0 ? `--${flag}` : `<${key}>`
    if (value === undefined) {
      if (!schema.safeParse(undefined).success) return `少了必填的 ${name}`
    } else if (!JSON.stringify(value).includes(JSON.stringify(FILL).slice(1, -1))) {
      const ok = [value, Number(value)].some((v) => schema.safeParse(v).success)
      if (!ok) return `${name} 的值不合法：${String(value)}`
    }
  }
  return null
}

/** 一份文档里全部 `rd …`、`raindown …` 和 `bun run demo bot …`，连同各自的错。 */
function checked(md: string): { command: string; problem: string | null }[] {
  const blocks = [...md.matchAll(/^```(?:bash|sh)\n([\s\S]*?)^```/gm)].map((m) => m[1] as string)
  const inline = [...md.replace(/^```[\s\S]*?^```/gm, '').matchAll(/`([^`\n]+)`/g)]
  // 行内只写命令名的是在提到它，不是让人照着敲。
  const named = new Set(commands.map((c) => c.name))
  const typed = inline
    .map((m) => m[1] as string)
    .filter((c) => !named.has(c.replace(/^(?:rd|raindown) /, '')))
  return [...blocks, ...typed].flatMap(simpleCommands).flatMap((w) => {
    const command = w.join(' ').replaceAll(FILL, '<…>')
    if (w[0] === 'rd' || w[0] === 'raindown')
      return w.length === 1 ? [] : [{ command, problem: problemOf(w.slice(1)) }]
    if (w.slice(0, 4).join(' ') !== 'bun run demo bot' || w.length === 4) return []
    // 角色和端口由读者填的，换成合法的样子再核对。
    const argv = w
      .slice(4)
      .map((a) => (a === FILL ? 'aa' : a.replace(`--listen=${FILL}`, '--listen=7601')))
    const r = parseBotArgs(argv.map((a) => a.replaceAll(FILL, 'x')))
    return [{ command, problem: r.ok ? null : r.message }]
  })
}
const problems = (md: string) =>
  checked(md).flatMap((c) => (c.problem === null ? [] : [`${c.command}：${c.problem}`]))

test('demo.md 里的每条命令都能照着敲', () => {
  const md = readFileSync(new URL('../docs/demo.md', import.meta.url), 'utf8')
  expect(checked(md).length).toBeGreaterThan(120)
  expect(problems(md)).toEqual([])
})

test('拦得住：不存在的命令和选项、少写、多写、写死的值不合法；代码块和行内都看', () => {
  const block = (s: string) => problems(`\`\`\`bash\n${s}\n\`\`\`\n`)
  const good = [
    'rd task return <旧任务> 漏了撤回的步骤 --submission-id <结果单编号>',
    'rd kb validate; echo "退出码 $?"',
    'rd suggestion show <建议 1> | tail -2',
    "rd task list # 看任务，it's $(rd nothing)",
    'bun run demo bot aa --credential-file="$CRED_AA2" --search invoice-title # 搜不到',
    'rd task new "修 #12" --workspace=ws/demo --assignee=aa',
  ]
  expect(good.flatMap(block)).toEqual([])
  const bad: [string, string][] = [
    ['rd task return <旧任务> --submission-id <编号> --reason 漏了撤回的步骤', '--reason'],
    ['rd task return <旧任务> --submission-id <编号>', '少了必填的 <reason>'],
    ['rd task return <旧任务> 漏了', '少了必填的 --submission-id'],
    ['rd task give-back <旧任务>', '没有这条命令'],
    ['rd kb validate; rd suggestion show <建议> 多写的', '多了位置参数'],
    ['X=$(rd task lists)', '没有这条命令'],
    ['rd task list --stage=nowhere', '--stage 的值不合法'],
    // 引号里的、单词中间的 # 不是说明，后面的照样核对。
    ['rd task show "#1" 多写的', '多了位置参数'],
    ['rd task show a#1 多写的', '多了位置参数'],
    ['bun run demo bot aa --credential-file="$CRED_AA" --look x', '--look'],
  ]
  for (const [line, why] of bad) {
    expect([line, block(line).join().includes(why)]).toEqual([line, true])
    if (!line.includes('$(')) expect(problems(`先跑 \`${line}\` 再看`)).toHaveLength(1)
  }
})
