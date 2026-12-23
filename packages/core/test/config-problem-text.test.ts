import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { parse } from 'yaml'
import { z } from 'zod'
import { parseChannelsConfig } from '../src/channels/config.ts'
import { checkDeliverableSpec, issuesToProblems } from '../src/deliverables/load.ts'
import { NO_REGISTERED_SECRETS } from '../src/deliverables/secrets.ts'
import { parseInboxConfig } from '../src/inbox/config.ts'
import { parseOperationInput } from '../src/interface.ts'
import { describeIssues } from '../src/ledger/issues.ts'
import { loadPoliciesConfig } from '../src/policy/config.ts'
import { checkPrincipalFile } from '../src/principals/load.ts'
import { loadRoles } from '../src/roles.ts'
import { checkSourceFile } from '../src/sources/load.ts'
import {
  formatZodIssues,
  issueText,
  placeText,
  problemsText,
  typeProblemText,
} from '../src/validation-issue.ts'
import { loadWorkspaces } from '../src/workspaces.ts'
import { tempHome, writeText } from './helpers.ts'

test('位置写成人话：序号从 1 数起，其余照原名', () => {
  expect(placeText('fields.0.type')).toBe('fields 第 1 项的 type')
  expect(placeText('automation.0')).toBe('automation 第 1 项')
  expect(placeText('checks.1.params.prompt')).toBe('checks 第 2 项的 params.prompt')
  expect(placeText(['a', 0, 1])).toBe('a 第 1 项的第 2 项')
  expect(placeText('digest.time')).toBe('digest.time')
  expect(placeText('')).toBe('')
})

describe('不认识的设置项：都列出这一层能写哪些，名单取自结构定义', () => {
  const inbox = (text: string) => {
    const r = parseInboxConfig(parse(text))
    if (!r.ok) throw new Error(r.error.message)
    return r.data.errors.map(issueText).join('\n')
  }
  const failure = (r: { ok: boolean; problems?: { path: string; message: string }[] }) =>
    problemsText(r.problems ?? [])

  test('channels.yaml', () => {
    const top = parseChannelsConfig({ telegran: {} })
    expect(top.ok ? '' : top.error.message).toBe(
      'config/channels.yaml 不合法：有不认识的设置项 telegran，请删掉或改对名字；这里能写的设置项：telegram',
    )
    const nested = parseChannelsConfig({ telegram: { chatid: 1 } })
    expect(nested.ok ? '' : nested.error.message).toContain(
      '字段 telegram：有不认识的设置项 chatid，请删掉或改对名字；这里能写的设置项：enabled、bot_token、proxy、chat_id、user_id',
    )
  })

  test('inbox.yaml：顶层、嵌套、二选一的静默时段、分级规则', () => {
    expect(inbox('levls: []')).toBe(
      '字段 levls：不认识的设置项，请删掉或改对名字；这里能写的设置项：levels、quiet_hours、decide、digest、snippet_max_chars',
    )
    expect(inbox('digest: { tme: "08:30" }')).toContain('这里能写的设置项：time（使用默认值）')
    expect(inbox('quiet_hours: { strt: "03:00", end: "04:00" }')).toContain(
      '字段 quiet_hours.strt：不认识的设置项，请删掉或改对名字；这里能写的设置项：start、end',
    )
    expect(inbox('levels: [{ source: task, level: digest, reson: x }]')).toContain(
      '第 1 条分级规则：字段 reson：不认识的设置项，请删掉或改对名字；这里能写的设置项：source、workspace、reason、level',
    )
  })

  test('inbox.yaml 的时间写错：位置只写一遍', () => {
    expect(inbox('digest: { time: "33:88" }')).toBe(
      '字段 digest.time：时间应写成 HH:MM，例如 08:30（使用默认值）',
    )
  })

  test('policies.yaml、执行配置、项目', async () => {
    const home = tempHome('raindown-unknown-keys-')
    writeText(
      join(home, 'config/policies.yaml'),
      '- { scope: "*", action: git.push, level: auto, scop: x }\n',
    )
    writeText(
      join(home, 'config/roles/a.yaml'),
      'name: a\nexecutor: fake\nprompt: 测试\npromt: x\n',
    )
    writeText(
      join(home, 'config/workspaces/demo.yaml'),
      'id: demo\nname: n\ndescription: d\nkind: function\ngithub: { wach: true }\n',
    )
    const policies = await loadPoliciesConfig(home)
    const roles = await loadRoles(home)
    const workspaces = await loadWorkspaces(home)
    if (!policies.ok || !roles.ok || !workspaces.ok) throw new Error('应当能逐条报告')
    const text = (issues: readonly Parameters<typeof issueText>[0][]) =>
      issues.map(issueText).join('\n')
    expect(text(policies.data.errors)).toMatch(/字段 scop：不认识.*能写的设置项：.*scope.*action/)
    expect(roles.data.errors[0]?.code).toBe('invalid_field')
    expect(text(roles.data.errors)).toMatch(/设置项 promt，.*能写的设置项：name、executor、kind/)
    expect(text(workspaces.data.issues)).toMatch(/字段 github：.* wach，.*能写的设置项：watch/)
  })

  test('交付约定、角色（按规则种类）、数据源', () => {
    const spec = checkDeliverableSpec(
      { title: 't', fields: [], checks: [], titel: 'x' },
      { registeredSecrets: NO_REGISTERED_SECRETS },
    )
    expect(failure(spec)).toMatch(/titel：不认识的设置项，.*能写的设置项：title/)
    const role = checkPrincipalFile(
      {
        name: 'n',
        kind: 'automated',
        owner: 'user',
        workspaces: ['ws/demo'],
        can: [],
        claim_minutes: 60,
        automation: [
          {
            id: 'rr',
            when: { on: 'data', source: 'ss', sorce: 'x' },
            if: { check: 'consecutive_failures', n: 3 },
            // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
            then: { open: 'triage', goal: 'g' },
          },
        ],
      },
      ['ws/demo'],
      '/nonexistent',
    )
    expect(failure(role)).toBe(
      'automation 第 1 项的 when.sorce：不认识的设置项，请删掉或改对名字；这里能写的设置项：on、source',
    )
    const source = checkSourceFile(
      { name: 'n', workspace: 'ws/demo', origin: 'internal', probe: { ulr: 'x' } },
      ['ws/demo'],
      '/nonexistent',
    )
    expect(failure(source)).toMatch(
      /probe\.ulr：不认识的设置项，.*能写的设置项：url、every_minutes/,
    )
  })
})

test.each([0, -5, 7, 1.5])('探测间隔写成 %p：只报间隔，不去算保留条数', (every_minutes) => {
  const checked = checkSourceFile(
    {
      name: 'n',
      workspace: 'ws/demo',
      origin: 'internal',
      max_samples: 100,
      probe: { url: 'https://example.com/', every_minutes },
    },
    ['ws/demo'],
    '/nonexistent',
  )
  if (checked.ok) throw new Error('应当报错')
  expect(new Set(checked.problems.map((p) => p.path))).toEqual(new Set(['probe.every_minutes']))
  if (!Number.isInteger(every_minutes)) expect(problemsText(checked.problems)).toContain('整数分钟')
  expect(problemsText(checked.problems)).not.toMatch(/Infinity|NaN|两天就是/)
})

describe('类型写错：说中文，不露 zod 的英文类型名', () => {
  const schema = z.strictObject({
    s: z.string(),
    n: z.number(),
    i: z.number().int(),
    b: z.boolean(),
    l: z.array(z.string()),
    o: z.object({}),
    r: z.record(z.string(), z.string()),
    d: z.date(),
    m: z.map(z.string(), z.string()),
    f: z.file(),
    u: z.union([z.string(), z.number()]),
    never: z.never(),
    nothing: z.null(),
  })
  const wrong = {
    ...{ s: 1, n: 'x', i: 1.5, b: 'x', l: 'x', o: 'x', r: 'x', d: 'x', m: 'x', f: 'x' },
    ...{ u: true, never: 1, nothing: 1 },
  }
  const parsed = schema.safeParse(wrong)
  const issues = parsed.success ? [] : parsed.error.issues
  /** 去掉字段名和 true、false 以后不该再有英文单词。 */
  const noEnglish = (texts: string[]) => {
    expect(texts).toHaveLength(Object.keys(wrong).length)
    for (const t of texts)
      expect(t.replace(/^(字段 )?\w+(：|: )/, '').replace(/true|false/g, '')).not.toMatch(
        /[a-z]{2,}/i,
      )
  }

  test('设置文件、请求、命令行参数、交付约定', () => {
    noEnglish(formatZodIssues(issues, wrong, { file: 'x.yaml', schema }).map((i) => i.message))
    noEnglish(describeIssues(issues, wrong).map((i) => i.message))
    noEnglish(issuesToProblems(issues, wrong, schema).map((i) => i.message))
    const args = parseOperationInput({ input: schema }, wrong)
    noEnglish(args.ok ? [] : args.error.message.replace('参数不合法：', '').split('；'))
  })

  test('常见类型各有说法；设置文件附上怎么写；认不出的只说类型不对', () => {
    expect(typeProblemText('string', false)).toBe('类型不对，应为文字')
    expect(typeProblemText('boolean', false)).toBe('类型不对，应为是或否（写 true 或 false）')
    expect(typeProblemText('array', false)).toBe('类型不对，应为列表')
    expect(typeProblemText('array', true)).toBe('类型不对，应为列表（每行一项，以 "- " 开头）')
    expect(typeProblemText('object', true)).toBe('类型不对，应为一组设置（每行一个"名字: 值"）')
    for (const name of ['symbol', 'constructor', '以后新加的'])
      expect(typeProblemText(name, true)).toBe('类型不对')
  })
})

/**
 * 守卫：带位置的问题一律经 `validation-issue.ts` 的 `problemText`／`issueText` 写成人话。
 * 网页（`hub/src/ui`）按字段分别显示，不拼路径，同样在扫描范围里。
 */
test('源码里没有别处直接拼 `fields.0` 这样的原始位置，或直接写 zod 的类型名', () => {
  const root = join(import.meta.dir, '../..')
  const bad: string[] = []
  const types: string[] = []
  const walk = (dir: string) => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, item.name)
      if (item.isDirectory()) walk(path)
      else if (/\.tsx?$/.test(item.name) && item.name !== 'validation-issue.ts') {
        // `${x.path}`／`${x.field}` 后面（可以隔着标点）紧跟着 `${x.message}`。
        const text = readFileSync(path, 'utf8')
        for (const m of text.matchAll(
          /(\w+)\.(path|field)\s*\+\s*['"][^'"\n]*['"]\s*\+\s*\1\.message/g,
        ))
          bad.push(`${relative(root, path)}：${m[0]}`)
        for (const m of text.matchAll(/\$\{(\w+)\.(path|field)\}[^`$]*\$\{\1\.message\}/g))
          bad.push(`${relative(root, path)}：${m[0]}`)
        for (const m of text.matchAll(/\$\{(?:issue|iss|i)\.expected\}/g))
          types.push(`${relative(root, path)}：${m[0]}`)
      }
    }
  }
  for (const pkg of readdirSync(root)) walk(join(root, pkg, 'src'))
  expect(bad, '改用 @raindown/core 的 problemText／problemsText／issueText').toEqual([])
  expect(types, '类型名改用 validation-issue.ts 的 typeProblemText').toEqual([])
})
