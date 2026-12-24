import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { type Operation, operations, ROLE_ONLY_TOOLS } from '@raindown/core'
import { toolInputSchema } from '@raindown/mcp'
import { writeKbFile } from '../../core/test/helpers.ts'
import { callJson, connect, initTempHome } from '../../mcp/test/helpers.ts'
import { commands } from '../src/commands/index.ts'
import { commandFromOperation } from '../src/from-operation.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'

// 清空并还原派工环境（身份、中枢地址、令牌），测试只用临时数据目录和临时中枢。
useIsolatedEnv()

/**
 * CLI ≡ MCP 一致性（knowledge-access "两种接口等价"、tasks 5.1）：对 `operations` 中的**每一个**操作，
 * 用同一份最小合法输入分别经 CLI `--json` 与 MCP 工具调用，比较返回的 JSON 文档。
 * 新增操作会被自动覆盖；输入无法由 schema 自动构造时，在 SAMPLE_INPUTS 中补一份样例。
 * 任务操作测试不启动中枢；两端同为 hub_unavailable 也符合一致性要求。
 * 写操作在两个独立的临时 home 中各执行一次，比较前把 sha、时间戳、随机后缀等易变部分归一化。
 */

type Json = Record<string, unknown>

/**
 * 自动构造不出合理输入的操作，在这里给出样例输入（键为操作名）。
 * kb_journal 给出样例是为了同时覆盖可选的 workspace 选项；capture 走自动构造。
 */
const SAMPLE_INPUTS: Record<string, Json> = {
  raindown_report: { id: 't-parity', status: 'progress', summary: '一致性上报' },
  inbox_act: { id: 'blk.42', action: 'dismiss' },
  task_create_managed: {
    goal: '一致性任务',
    workspace: 'ws/product-res',
    role: 'dev',
    executor: 'fake',
  },
  // 交付任务（D13）：任务 id、提交编号带正则，schema 采样器构造不出。中枢未运行，两端同为 hub_unavailable；
  // 签收与退回只给本人：命令行非本人 user_only，MCP 不提供。
  task_create: { goal: '一致性交付', workspace: 'ws/product-res' },
  task_claim: { id: 't-parity' },
  task_accept: { id: 't-parity', submission_id: 's-0123456789abcdef', note: '核对过' },
  task_handoff: { id: 't-parity', mode: 'takeover', seen_claim: 'c-0123456789abcdef' },
  task_return: { id: 't-parity', reason: '证据不全', submission_id: 's-0123456789abcdef' },
  // text / approve / deny 三选一，schema 采样器无法推断。
  task_reply: { id: 't-parity', text: '好的', block_seq: 1 },
  // PR 链接带正则；只给本人：命令行非本人 user_only，MCP 不提供。
  task_unsubscribe: { id: 't-parity', pr: 'https://github.com/acme/demo/pull/7' },
  kb_journal: { text: '一致性测试日志', workspace: 'ws/product-res' },
  // 凭据编号带正则，schema 采样器构造不出；只给本人：命令行非本人 user_only，MCP 不提供。
  role_credential_revoke: { id: 'tok_0123456789ab' },
  // 接入密钥编号同样带正则；只给本人。
  source_key_revoke: { key: ['tok', '0123456789ab'].join('_') },
  // 外部调研（add-reviewed-knowledge 第 7 节）：项目带正则。kb_research 只给角色，kb_research_add 只给本人。
  kb_research: {
    workspace: 'ws/product-res',
    title: '一致性调研',
    summary: '一致性',
    body: '正文',
    sources: ['https://example.com/parity'],
  },
  kb_research_add: {
    workspace: 'ws/product-res',
    title: '一致性调研',
    summary: '一致性',
    body: '正文',
    sources: ['https://example.com/parity'],
  },
}

const ACTOR = 'parity-agent'

/** 整个 home 的文件与内容，用来确认被拒绝的调用没有写入。 */
function snapshot(root: string): Record<string, string> {
  const files: Record<string, string> = {}
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else files[relative(root, path)] = readFileSync(path, 'utf8')
    }
  }
  walk(root)
  return files
}

/** 由 JSON Schema 构造一个最小样例值：只填必填字段。 */
function sample(schema: Json): unknown {
  if ('const' in schema) return schema.const
  if (Array.isArray(schema.enum)) return schema.enum[0]
  for (const k of ['anyOf', 'oneOf'] as const) {
    const first = (schema[k] as Json[] | undefined)?.find((s) => s.type !== 'null')
    if (first) return sample(first)
  }
  if ('default' in schema) return schema.default
  switch (schema.type) {
    case 'string':
      return 'parity'.padEnd(Number(schema.minLength ?? 0), 'x')
    case 'integer':
    case 'number':
      return Number(schema.minimum ?? 1)
    case 'boolean':
      return true
    case 'array': {
      const n = Math.max(1, Number(schema.minItems ?? 1))
      return Array.from({ length: n }, () => sample((schema.items as Json) ?? { type: 'string' }))
    }
    case 'object': {
      const props = (schema.properties ?? {}) as Record<string, Json>
      const required = (schema.required ?? []) as string[]
      return Object.fromEntries(required.map((k) => [k, sample(props[k] ?? {})]))
    }
    default:
      return 'parity'
  }
}

function sampleInput(op: Operation<never, unknown>): Json {
  return SAMPLE_INPUTS[op.name] ?? (sample(toolInputSchema(op) as Json) as Json)
}

const kebab = (key: string) => key.replace(/[A-Z_]/g, (c) => `-${c === '_' ? '' : c.toLowerCase()}`)

/** 按 CLI 的映射规则（位置参数 + kebab-case 选项）把输入对象还原成 argv。 */
function toArgv(op: Operation<never, unknown>, input: Json): string[] {
  // 对象字段（例如 task_propose 的 draft）没有对应的命令行选项：经 --file 传入完整 JSON。
  if (
    op.fileInput &&
    Object.values(input).some((v) => v !== null && typeof v === 'object' && !Array.isArray(v))
  ) {
    const file = join(mkdtempSync(join(tmpdir(), 'raindown-parity-input-')), 'input.json')
    writeFileSync(file, JSON.stringify(input))
    return [...op.cli.split(' '), '--file', file, '--json', '--actor', ACTOR]
  }
  const positional = op.positional ?? []
  const args: string[] = []
  for (const key of positional) {
    const v = input[key]
    if (v === undefined) break
    args.push(...(Array.isArray(v) ? v.map(String) : [String(v)]))
  }
  const opts: string[] = []
  for (const [key, v] of Object.entries(input)) {
    if (positional.includes(key) || v === undefined) continue
    if (typeof v === 'boolean') {
      if (v) opts.push(`--${kebab(key)}`)
    } else if (Array.isArray(v)) {
      // 数组字段可能用单数选项名（cliFlags，例如出处 sources → --source），按操作定义取。
      const flag = op.cliFlags?.[key] ?? kebab(key)
      for (const item of v) opts.push(`--${flag}=${String(item)}`)
    } else {
      // 用 --key=value 形式：值以 - 开头（例如 frontmatter 的 ---）时 parseArgs 才不会误判。
      opts.push(`--${kebab(key)}=${String(v)}`)
    }
  }
  return [...op.cli.split(' '), ...args, ...opts, '--json', '--actor', ACTOR]
}

/** 归一化每次执行都不同的部分：十六进制串（sha、随机后缀）→ `<hex>`，其余数字（日期时间）→ 0。 */
function normalize(value: unknown): unknown {
  if (typeof value === 'string') {
    return value
      .replace(/(?<![A-Za-z0-9])[0-9a-f]{6,}(?![A-Za-z0-9])/g, '<hex>')
      .replace(/[0-9]/g, '0')
  }
  if (Array.isArray(value)) return value.map(normalize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v)]))
  }
  return value
}

let saved: string | undefined
beforeEach(() => {
  saved = process.env.RAINDOWN_HOME
})
afterEach(() => {
  if (saved === undefined) delete process.env.RAINDOWN_HOME
  else process.env.RAINDOWN_HOME = saved
})

describe('CLI 与 MCP 结果一致', () => {
  test('operations 非空且每个操作都有 CLI 命令', () => {
    expect(operations.length).toBeGreaterThan(0)
    for (const op of operations) {
      // 只给角色的操作（kb_propose）不生成命令行命令，其余每个都有。
      expect(commands.some((c) => c.name === op.cli)).toBe(op.roleOnly !== true)
    }
  })

  test('只属于角色会话的工具都不生成命令：本人运行必定被拒，不留用不了的命令', () => {
    const generated = operations
      .filter((op) => (ROLE_ONLY_TOOLS as readonly string[]).includes(op.name) && !op.roleOnly)
      .map((op) => `${op.name}：请在操作定义里加 roleOnly: true`)
    expect(generated).toEqual([])
  })

  test('只取真假的字段在命令行都是开关，不用写值（写成固定的 true 也一样）', () => {
    // 命令行按基础类型认开关；`z.literal(true)` 会被当成要写值的文字，传什么都过不了校验。
    const broken = (op: Operation<never, unknown>) => {
      const props = (toolInputSchema(op) as Json).properties as Record<string, Json>
      const command = commandFromOperation(op)
      return Object.entries(props)
        .filter(([, s]) => s.type === 'boolean' || typeof s.const === 'boolean')
        .filter(([key]) => !(op.positional ?? []).includes(key))
        .filter(([key]) => command.options?.[op.cliFlags?.[key] ?? kebab(key)]?.type !== 'boolean')
        .map(([key]) => `${op.name}.${key}：命令行用不了，操作的 input 里请用 z.boolean()`)
    }
    expect(operations.filter((op) => !op.roleOnly).flatMap(broken)).toEqual([])
    // 守卫自证：建议的固定 true 若生成命令就会被认出来。
    const propose = operations.find((op) => op.name === 'task_propose') as Operation<never, unknown>
    expect(broken(propose)).toHaveLength(1)
  })

  for (const op of operations) {
    test(`${op.name}（raindown ${op.cli}）`, async () => {
      const input = sampleInput(op)
      const parsed = op.input.safeParse(input)
      if (!parsed.success) {
        throw new Error(
          `无法为 ${op.name} 自动构造合法输入，请在 SAMPLE_INPUTS 中补充：${parsed.error.message}`,
        )
      }

      const cliHome = await initTempHome('raindown-parity-cli-')
      process.env.RAINDOWN_HOME = cliHome
      const cliBefore = snapshot(cliHome)
      const out = await runCli(toArgv(op, input), commands)
      const cliDoc = out.stdout.trim() === '' ? null : JSON.parse(out.stdout)

      const mcpHome = await initTempHome('raindown-parity-mcp-')
      const mcpBefore = snapshot(mcpHome)
      const client = await connect({
        actor: ACTOR,
        home: mcpHome,
        // 上报工具只在任务绑定中列出；CLI 的 id 也只交给中枢核对。
        ...(op.name === 'raindown_report'
          ? { binding: { kind: 'task' as const, workspace: 'ws/product-res', task: 't-parity' } }
          : op.name === 'event_get'
            ? { binding: { workspace: 'ws/product-res', task: 't-parity' } }
            : {}),
      })
      const { isError, doc: mcpDoc } = await callJson(client, op.name, input)

      if (op.userOnly) {
        // 只给本人的操作（D12）：MCP 不提供这个工具；命令行以非本人身份被拒，两端都不写入。
        expect(cliDoc).toMatchObject({ ok: false, error: { code: 'user_only' } })
        expect(out.exitCode).toBe(1)
        expect(mcpDoc).toMatchObject({ ok: false, error: { code: 'unknown_tool' } })
        expect(isError).toBe(true)
        expect(snapshot(cliHome)).toEqual(cliBefore)
        expect(snapshot(mcpHome)).toEqual(mcpBefore)
        return
      }
      if (op.roleOnly) {
        // 只给角色的操作（add-reviewed-knowledge D15，kb_propose）：命令行没有这个命令（用法错误），
        // 使用者自己的 MCP 会话不列出，两端都不写入。
        expect(out.exitCode).toBe(2)
        expect(mcpDoc).toMatchObject({ ok: false, error: { code: 'unknown_tool' } })
        expect(isError).toBe(true)
        expect(snapshot(cliHome)).toEqual(cliBefore)
        expect(snapshot(mcpHome)).toEqual(mcpBefore)
        return
      }
      expect(isError).toBe(!cliDoc.ok)
      expect(out.exitCode === 0).toBe(cliDoc.ok)
      expect(normalize(mcpDoc)).toEqual(normalize(cliDoc))
      // 同一 home、同一输入的只读操作应逐字节一致；写操作只比较归一化后的结构。
    })
  }

  test('同一 home、同一查询词：kb_search 两端返回同样的多条结果，顺序也相同（中枢未运行）', async () => {
    const op = operations.find((o) => o.name === 'kb_search') as Operation<never, unknown>
    const home = await initTempHome('raindown-parity-search-')
    // 标题命中次数不同，排序有先后；不启动中枢，未绑定的 MCP 会话本地检索照常返回。
    writeKbFile(home, 'internal/ganzhi.md', {
      type: 'note',
      title: '干支日 干支日 概念',
      summary: '干支日 全局概念',
    })
    writeKbFile(home, 'internal/calendar.md', {
      type: 'note',
      title: '干支日 历法',
      summary: '历法说明',
    })
    writeKbFile(home, 'internal/misc.md', {
      type: 'note',
      title: '杂记',
      summary: '提到 干支日 一次',
    })
    process.env.RAINDOWN_HOME = home
    const input = { query: '干支日' }
    const out = await runCli(toArgv(op, input), commands)
    expect(out.exitCode).toBe(0)
    const cliDoc = JSON.parse(out.stdout)
    const client = await connect({ actor: ACTOR, home })
    const { isError, doc: mcpDoc } = await callJson(client, op.name, input)
    expect(isError).toBe(false)
    const ids = (doc: Json) =>
      ((doc.data as { results: { id: string }[] }).results ?? []).map((r) => r.id)
    expect(ids(cliDoc).length).toBeGreaterThanOrEqual(3)
    expect(new Set(ids(cliDoc))).toEqual(
      new Set(['internal/ganzhi', 'internal/calendar', 'internal/misc']),
    )
    expect(ids(mcpDoc)).toEqual(ids(cliDoc))
    expect(mcpDoc).toEqual(cliDoc)
  })

  test('中枢未运行时建任务：task_create 与 task_create_managed 两端都 hub_unavailable 且可重试', async () => {
    const home = await initTempHome('raindown-parity-nohub-')
    process.env.RAINDOWN_HOME = home
    const client = await connect({ actor: ACTOR, home })
    // 托管那次用合法的托管角色，避免先被本地 unknown_role 拒绝。
    const cases: Array<[string, Json]> = [
      ['task_create', { goal: '中枢没开', workspace: 'ws/product-res' }],
      [
        'task_create_managed',
        { goal: '中枢没开', workspace: 'ws/product-res', role: 'dev', executor: 'fake' },
      ],
    ]
    for (const [name, input] of cases) {
      const op = operations.find((o) => o.name === name) as Operation<never, unknown>
      const out = await runCli(toArgv(op, input), commands)
      expect(out.exitCode).toBe(3)
      const cliDoc = JSON.parse(out.stdout)
      expect(cliDoc).toMatchObject({
        ok: false,
        error: { code: 'hub_unavailable', retryable: true },
      })
      const { isError, doc } = await callJson(client, name, input)
      expect(isError).toBe(true)
      expect(doc).toEqual(cliDoc)
    }
  })

  test('非法输入在两端得到同一个用法错误', async () => {
    const op = operations.find((o) => o.name === 'kb_journal') as Operation<never, unknown>
    const home = await initTempHome('raindown-parity-bad-')
    process.env.RAINDOWN_HOME = home
    const out = await runCli(
      [...op.cli.split(' '), '--workspace', 'ws/product-res', '--json', '--actor', ACTOR],
      commands,
    )
    expect(out.exitCode).toBe(2)
    const client = await connect({ actor: ACTOR, home })
    const { isError, doc } = await callJson(client, op.name, { workspace: 'ws/product-res' })
    expect(isError).toBe(true)
    expect(doc).toEqual(JSON.parse(out.stdout))
  })
})
