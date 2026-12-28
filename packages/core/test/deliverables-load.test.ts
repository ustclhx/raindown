import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deliverableSpec } from '../src/deliverables/schema.ts'
import {
  CHECKERS,
  type CheckerRegistry,
  checkDeliverableSpec,
  createDeliveryTaskRequest,
  DELIVERABLE_FILE_MAX_BYTES,
  type DeliverableSpecInput,
  deliverableVersion,
  findChecker,
  HUMAN_CONFIRM_DEFAULT_PROMPT,
  inspectDeliverablesDir,
  listDeliverables,
  loadDeliverable,
  NO_REGISTERED_SECRETS,
  type SpecProblem,
} from '../src/index.ts'

/** design D2 里 `raindown init` 写入的默认约定。 */
const GENERAL_YAML = `title: 通用交付
description: 适合大多数一次性的工作，交的时候说清产出在哪，验收的人看一眼。
fields:
  - name: output
    label: 产出在哪
    help: 例如文件位置、页面地址或提交编号，写一句话说清楚
    type: text
    max_length: 2000
  - name: evidence
    label: 证据线索
    help: 能帮验收的人核对的线索，一行一条：网址、commit:<提交编号> 或 path:<相对路径>
    type: evidence
    max_items: 5
checks:
  - checker: required_fields
    params:
      fields: [output]
  - checker: human_confirm
    params:
      prompt: 对照任务目标，看一眼产出是否符合
observation: null
`

/** 一个不匹配任何常见密钥样式的登记值（只能靠登记名单认出来）。 */
const REGISTERED = 'plain-registered-value-7q2'
const registeredSecrets = (text: string) => text.replaceAll(REGISTERED, '[secret:test/value]')

let home: string
let outside: string
const opts = { registeredSecrets: NO_REGISTERED_SECRETS }
const dir = () => join(home, 'config', 'deliverables')
const write = (name: string, content: string) => writeFileSync(join(dir(), name), content)

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'raindown-deliv-'))
  outside = mkdtempSync(join(tmpdir(), 'raindown-deliv-outside-'))
  mkdirSync(dir(), { recursive: true })
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
})

/** 加载失败时的问题列表；期望是 invalid_deliverable。 */
const problemsOf = (name: string, options: Parameters<typeof loadDeliverable>[2] = opts) => {
  const r = loadDeliverable(home, name, options)
  expect(r.ok).toBe(false)
  if (r.ok) return []
  expect(r.error.code).toBe('invalid_deliverable')
  return (r.error.details as { problems: SpecProblem[] }).problems
}

const spec = (patch: Partial<DeliverableSpecInput> = {}): unknown => ({
  title: '测试',
  fields: [{ name: 'output', label: '产出', type: 'text' }],
  checks: [
    { checker: 'required_fields', params: { fields: ['output'] } },
    { checker: 'human_confirm' },
  ],
  ...patch,
})

describe('loadDeliverable', () => {
  test('默认约定直接加载，版本与补齐缺省值的结果一致', () => {
    write('general.yaml', GENERAL_YAML)
    const r = loadDeliverable(home, 'general', opts)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.data.name).toBe('general')
    expect(r.data.version).toBe(deliverableVersion(r.data.spec))
    expect(r.data.spec.checks[1]).toEqual({
      checker: 'human_confirm',
      params: { prompt: HUMAN_CONFIRM_DEFAULT_PROMPT },
    })
  })

  test('省略缺省值与写明缺省值得到同一版本', () => {
    write('a.yaml', JSON.stringify(spec({ checks: [{ checker: 'human_confirm' }] })))
    write(
      'b.yaml',
      JSON.stringify(
        spec({
          description: '',
          checks: [{ checker: 'human_confirm', params: { prompt: HUMAN_CONFIRM_DEFAULT_PROMPT } }],
        }),
      ),
    )
    const a = loadDeliverable(home, 'a', opts)
    const b = loadDeliverable(home, 'b', opts)
    expect(a.ok && b.ok && a.data.version === b.data.version).toBe(true)
  })

  test('约定不存在：unknown_deliverable', () => {
    const r = loadDeliverable(home, 'missing', opts)
    expect(!r.ok && r.error.code).toBe('unknown_deliverable')
  })

  test('名字不合法：按不存在处理，不去拼路径', () => {
    write('general.yaml', GENERAL_YAML)
    for (const name of ['../general', 'General', 'a/b', '']) {
      const r = loadDeliverable(home, name, opts)
      expect(!r.ok && r.error.code).toBe('unknown_deliverable')
    }
  })

  test('字段类型不在允许范围内：问题含字段路径', () => {
    write(
      'bad.yaml',
      JSON.stringify(
        spec({ fields: [{ name: 'output', label: '产出', type: 'script' } as never] }),
      ),
    )
    const problems = problemsOf('bad')
    expect(problems).toContainEqual({
      path: 'fields.0.type',
      message: '字段类型只能是 text、choice、number、evidence、doc',
    })
  })

  test('未知键逐个列出路径', () => {
    write('bad.yaml', `${GENERAL_YAML}run: rm -rf /\n`)
    expect(problemsOf('bad')).toContainEqual({
      path: 'run',
      message: `不认识的设置项，请删掉或改对名字；这里能写的设置项：${Object.keys(deliverableSpec.shape).join('、')}`,
    })
  })

  test('引用未登记的检查器', () => {
    write(
      'bad.yaml',
      JSON.stringify(spec({ checks: [{ checker: 'run_shell' }, { checker: 'human_confirm' }] })),
    )
    expect(problemsOf('bad')).toEqual([
      { path: 'checks.0.checker', message: '`run_shell` 不是登记过的检查器' },
    ])
  })

  test('检查器名是对象自带的属性名：同样按未登记拒绝', () => {
    for (const name of ['constructor', 'to_string', 'has_own_property']) {
      write(
        'bad.yaml',
        JSON.stringify(spec({ checks: [{ checker: name }, { checker: 'human_confirm' }] })),
      )
      expect(problemsOf('bad')).toEqual([
        { path: 'checks.0.checker', message: `\`${name}\` 不是登记过的检查器` },
      ])
    }
    expect(findChecker(CHECKERS, 'constructor')).toBeUndefined()
    expect(findChecker(CHECKERS, '__proto__')).toBeUndefined()
  })

  test('检查器参数不合法：指出参数路径', () => {
    write(
      'bad.yaml',
      JSON.stringify(
        spec({
          checks: [
            { checker: 'required_fields', params: { fields: [] } },
            { checker: 'human_confirm' },
          ],
        }),
      ),
    )
    expect(problemsOf('bad').map((p) => p.path)).toEqual(['checks.0.params.fields'])
    write(
      'bad.yaml',
      JSON.stringify(
        spec({ checks: [{ checker: 'human_confirm', params: { prompt: 'x', cmd: 'ls' } }] }),
      ),
    )
    expect(problemsOf('bad')).toEqual([
      {
        path: 'checks.0.params.cmd',
        message: '不认识的设置项，请删掉或改对名字；这里能写的设置项：prompt',
      },
    ])
  })

  test('必填字段引用不存在的字段', () => {
    write(
      'bad.yaml',
      JSON.stringify(
        spec({
          checks: [
            { checker: 'required_fields', params: { fields: ['output', 'report'] } },
            { checker: 'human_confirm' },
          ],
        }),
      ),
    )
    expect(problemsOf('bad')).toEqual([
      { path: 'checks.0.params.fields.1', message: '`report` 不是约定中的字段' },
    ])
  })

  test('没有任何验收检查：一条检查也没有的不合法', () => {
    write('bad.yaml', JSON.stringify(spec({ checks: [] })))
    expect(problemsOf('bad').some((p) => p.path === 'checks')).toBe(true)
  })

  test('只有必填字段检查的约定可以用（查过就完成，不必有人工确认）', () => {
    write(
      'plain.yaml',
      JSON.stringify(
        spec({ checks: [{ checker: 'required_fields', params: { fields: ['output'] } }] }),
      ),
    )
    const r = loadDeliverable(home, 'plain', { registeredSecrets: NO_REGISTERED_SECRETS })
    expect(r.ok && r.data.spec.checks.map((c) => c.checker)).toEqual(['required_fields'])
  })

  test('可注入登记表：只登记 human_confirm 时 required_fields 不认', () => {
    const registry: CheckerRegistry = { human_confirm: CHECKERS.human_confirm }
    write('general.yaml', GENERAL_YAML)
    expect(problemsOf('general', { registeredSecrets: NO_REGISTERED_SECRETS, registry })).toEqual([
      { path: 'checks.0.checker', message: '`required_fields` 不是登记过的检查器' },
    ])
  })

  test('约定里写了登记过的密钥值：拒绝，指出路径，不回显该值', () => {
    write('general.yaml', GENERAL_YAML.replace('写一句话说清楚', `写一句话说清楚 ${REGISTERED}`))
    // 不注入名单时，这个值不像任何密钥，可以加载。
    expect(loadDeliverable(home, 'general', opts).ok).toBe(true)
    const r = loadDeliverable(home, 'general', { registeredSecrets })
    expect(!r.ok && r.error.code).toBe('invalid_deliverable')
    expect(JSON.stringify(r)).not.toContain(REGISTERED)
    if (r.ok) return
    const problems = (r.error.details as { problems: SpecProblem[] }).problems
    expect(problems.map((p) => p.path)).toEqual(['fields.0.help'])
    expect(problems[0]?.message).toContain('疑似含有密钥')
  })

  test('高置信疑似密钥同样拒绝；密钥出现在未知键名里时路径也不回显', () => {
    const token = `ghp_${'a1B2c3D4'.repeat(5)}`
    write('a.yaml', GENERAL_YAML.replace('title: 通用交付', `title: 通用交付 ${token}`))
    const a = loadDeliverable(home, 'a', opts)
    expect(!a.ok && a.error.code).toBe('invalid_deliverable')
    expect(JSON.stringify(a)).not.toContain(token)

    write('b.yaml', `${GENERAL_YAML}${REGISTERED}: 1\n`)
    const b = loadDeliverable(home, 'b', { registeredSecrets })
    expect(!b.ok && b.error.code).toBe('invalid_deliverable')
    expect(JSON.stringify(b)).not.toContain(REGISTERED)
    if (b.ok) return
    const paths = (b.error.details as { problems: SpecProblem[] }).problems.map((p) => p.path)
    expect(paths).toContain('[secret:test/value]')
  })

  test('超过 16 KiB 被拒绝', () => {
    write('big.yaml', `${GENERAL_YAML}#${'x'.repeat(DELIVERABLE_FILE_MAX_BYTES)}\n`)
    const problems = problemsOf('big')
    expect(problems).toHaveLength(1)
    expect(problems[0]?.message).toContain('16 KiB')
  })

  test('YAML 别名被拒绝', () => {
    write(
      'alias.yaml',
      `title: 测试
fields:
  - &f { name: output, label: 产出, type: text }
checks:
  - checker: required_fields
    params: { fields: [output] }
  - checker: human_confirm
observation: null
extra: *f
`,
    )
    const problems = problemsOf('alias')
    expect(problems).toHaveLength(1)
    expect(problems[0]?.message).toContain('别名')
  })

  test('YAML 语法错误只报位置，不带原文', () => {
    write('bad.yaml', `title: "${REGISTERED}\nfields: [`)
    const r = loadDeliverable(home, 'bad', opts)
    expect(!r.ok && r.error.code).toBe('invalid_deliverable')
    expect(JSON.stringify(r)).not.toContain(REGISTERED)
  })
})

describe('约定是指向别处的链接', () => {
  test('链接文件：按不存在处理，不读取目标', () => {
    // 目标内容不合法；若被读取会返回 invalid_deliverable 而不是 unknown_deliverable。
    writeFileSync(join(outside, 'target.yaml'), 'not: [valid')
    symlinkSync(join(outside, 'target.yaml'), join(dir(), 'general.yaml'))
    const r = loadDeliverable(home, 'general', opts)
    expect(!r.ok && r.error.code).toBe('unknown_deliverable')
    // 指向合法约定也一样不读。
    writeFileSync(join(outside, 'target.yaml'), GENERAL_YAML)
    expect(!loadDeliverable(home, 'general', opts).ok).toBe(true)
  })

  test('链接目录：config/deliverables 本身指向数据目录外', () => {
    rmSync(dir(), { recursive: true })
    writeFileSync(join(outside, 'general.yaml'), GENERAL_YAML)
    symlinkSync(outside, dir())
    expect(inspectDeliverablesDir(home).state).toBe('unsafe')
    const r = loadDeliverable(home, 'general', opts)
    expect(!r.ok && r.error.code).toBe('unknown_deliverable')
    expect(listDeliverables(home, opts).entries).toEqual([])
  })

  test('config 本身是链接：真实位置越出数据目录，同样不安全', () => {
    rmSync(join(home, 'config'), { recursive: true })
    mkdirSync(join(outside, 'deliverables'))
    writeFileSync(join(outside, 'deliverables', 'general.yaml'), GENERAL_YAML)
    symlinkSync(outside, join(home, 'config'))
    expect(inspectDeliverablesDir(home).state).toBe('unsafe')
    expect(loadDeliverable(home, 'general', opts).ok).toBe(false)
  })

  test('约定名对应的是子目录：按不存在处理', () => {
    mkdirSync(join(dir(), 'general.yaml'))
    const r = loadDeliverable(home, 'general', opts)
    expect(!r.ok && r.error.code).toBe('unknown_deliverable')
  })

  test('目录状况：正常、缺失', () => {
    expect(inspectDeliverablesDir(home)).toEqual({ state: 'ok', path: dir() })
    rmSync(dir(), { recursive: true })
    expect(inspectDeliverablesDir(home)).toEqual({ state: 'missing', path: dir() })
    rmSync(join(home, 'config'), { recursive: true })
    expect(inspectDeliverablesDir(home).state).toBe('missing')
  })
})

describe('listDeliverables', () => {
  test('坏文件报告文件名与原因，合法的照常列出', () => {
    write('general.yaml', GENERAL_YAML)
    write(
      'broken.yaml',
      JSON.stringify(spec({ checks: [{ checker: 'human_confirm', params: { prompt: 3 } }] })),
    )
    write('Bad_Name.yaml', GENERAL_YAML)
    write('notes.txt', 'ignored')
    symlinkSync(join(outside, 'x.yaml'), join(dir(), 'linked.yaml'))
    const { dir: state, entries } = listDeliverables(home, opts)
    expect(state.state).toBe('ok')
    expect(entries.map((e) => [e.file, e.ok])).toEqual([
      ['Bad_Name.yaml', false],
      ['broken.yaml', false],
      ['general.yaml', true],
      ['linked.yaml', false],
    ])
    const broken = entries.find((e) => e.file === 'broken.yaml')
    expect(broken?.ok === false && broken.problems.map((p) => p.path)).toEqual([
      'checks.0.params.prompt',
    ])
    const general = entries.find((e) => e.file === 'general.yaml')
    expect(general?.ok === true && general.title).toBe('通用交付')
  })
})

describe('checkDeliverableSpec', () => {
  test('前一步不过不往下走：schema 错误时不报检查器问题', () => {
    const r = checkDeliverableSpec(spec({ title: '', checks: [{ checker: 'run_shell' }] }), opts)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(new Set(r.problems.map((p) => p.path))).toEqual(new Set(['title']))
  })
})

describe('验收补充', () => {
  test('config 是悬空链接或指向自己的链接：不安全，加载为不存在，列表为空', () => {
    rmSync(join(home, 'config'), { recursive: true })
    for (const target of [join(outside, 'nowhere'), join(home, 'config')]) {
      rmSync(join(home, 'config'), { force: true })
      symlinkSync(target, join(home, 'config'))
      expect(inspectDeliverablesDir(home).state).toBe('unsafe')
      const r = loadDeliverable(home, 'general', opts)
      expect(!r.ok && r.error.code).toBe('unknown_deliverable')
      expect(listDeliverables(home, opts).entries).toEqual([])
    }
  })

  test('约定名是登记值：文件缺失与存在两种情况都不回显', () => {
    const NAME = 'late-registered-name'
    const late = { registeredSecrets: (t: string) => t.replaceAll(NAME, '[secret:n]') }
    const missing = loadDeliverable(home, NAME, late)
    expect(!missing.ok && missing.error.code).toBe('unknown_deliverable')
    expect(JSON.stringify(missing)).not.toContain(NAME)

    write(`${NAME}.yaml`, GENERAL_YAML)
    const present = loadDeliverable(home, NAME, late)
    expect(!present.ok && present.error.code).toBe('invalid_deliverable')
    expect(JSON.stringify(present)).not.toContain(NAME)
    const listed = listDeliverables(home, late)
    expect(listed.entries).toHaveLength(1)
    expect(listed.entries[0]?.ok).toBe(false)
    expect(JSON.stringify(listed)).not.toContain(NAME)
  })

  test('人工确认的缺省提示语被登记：省略提示的约定也被拒绝', () => {
    write('a.yaml', JSON.stringify(spec({ checks: [{ checker: 'human_confirm' }] })))
    const r = loadDeliverable(home, 'a', {
      registeredSecrets: (t) => t.replaceAll(HUMAN_CONFIRM_DEFAULT_PROMPT, '[secret:p]'),
    })
    expect(!r.ok && r.error.code).toBe('invalid_deliverable')
    if (r.ok) return
    const problems = (r.error.details as { problems: SpecProblem[] }).problems
    expect(problems.map((p) => p.path)).toEqual(['checks.0.params.prompt'])
    expect(JSON.stringify(r)).not.toContain(HUMAN_CONFIRM_DEFAULT_PROMPT)
  })

  test('YAML 语法错误给出行列位置，不含原文', () => {
    write('bad.yaml', `title: 测试\nfields: [${REGISTERED}\n`)
    const problems = problemsOf('bad')
    expect(problems.length).toBeGreaterThan(0)
    expect(problems[0]?.message).toMatch(/第 \d+ 行第 \d+ 列/)
    expect(JSON.stringify(problems)).not.toContain(REGISTERED)
  })
})

describe('第二轮验收：列表里的名字能直接用来建任务', () => {
  test('两份名字只命中低置信规则的合法约定：各自列出真实名字，通过建任务校验并能按名重新加载', () => {
    const names: [string, string] = [
      'sk-learn-classification-report',
      'sk-learn-classification-review',
    ]
    write(`${names[0]}.yaml`, GENERAL_YAML)
    write(`${names[1]}.yaml`, GENERAL_YAML.replace('title: 通用交付', 'title: 评审交付'))
    const { entries } = listDeliverables(home, opts)
    expect(entries.map((e): [string | null, boolean] => [e.name, e.ok])).toEqual([
      [names[0], true],
      [names[1], true],
    ])
    for (const entry of entries) {
      const name = entry.name as string
      expect(
        createDeliveryTaskRequest.safeParse({
          goal: '测试',
          workspace: 'ws/demo',
          deliverable: name,
        }).success,
      ).toBe(true)
      const reloaded = loadDeliverable(home, name, opts)
      expect(reloaded.ok && reloaded.data.name).toBe(name)
      expect(entry.ok && reloaded.ok && reloaded.data.spec.title).toBe(entry.ok ? entry.title : '')
    }
    expect(entries.map((e) => (e.ok ? e.title : ''))).toEqual(['通用交付', '评审交付'])
  })
})
