import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { parse } from 'yaml'
import { parseChannelsConfig } from '../src/channels/config.ts'
import { checkDeliverableSpec } from '../src/deliverables/load.ts'
import { NO_REGISTERED_SECRETS } from '../src/deliverables/secrets.ts'
import { parseInboxConfig } from '../src/inbox/config.ts'
import { loadPoliciesConfig } from '../src/policy/config.ts'
import { checkPrincipalFile } from '../src/principals/load.ts'
import { loadRoles } from '../src/roles.ts'
import { checkSourceFile } from '../src/sources/load.ts'
import { issueText, placeText, problemsText } from '../src/validation-issue.ts'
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

/**
 * 守卫：带位置的问题一律经 `validation-issue.ts` 的 `problemText`／`issueText` 写成人话。
 * 网页（`hub/src/ui`）按字段分别显示，不拼路径，同样在扫描范围里。
 */
test('源码里没有别处直接拼 `fields.0` 这样的原始位置', () => {
  const root = join(import.meta.dir, '../..')
  const bad: string[] = []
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
      }
    }
  }
  for (const pkg of readdirSync(root)) walk(join(root, pkg, 'src'))
  expect(bad, '改用 @raindown/core 的 problemText／problemsText／issueText').toEqual([])
})
