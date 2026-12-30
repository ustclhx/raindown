import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deliverableSpec } from '../src/deliverables/schema.ts'
import { leftoverDeliverables } from '../src/doctor-playbooks.ts'
import {
  BUILTIN_DELIVERABLES,
  builtinDeliverable,
  CHECKERS,
  type CheckerRegistry,
  checkDeliverableSpec,
  type DeliverableLoadOptions,
  type DeliverableSpecInput,
  deliverableVersion,
  findChecker,
  HUMAN_CONFIRM_DEFAULT_PROMPT,
  listDeliverables,
  loadDeliverable,
  NO_REGISTERED_SECRETS,
  parseYaml,
  type SpecProblem,
  writtenDeliverable,
} from '../src/index.ts'

/** 早先随程序发过、带人工确认的那一版 `general`。 */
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
/** 解析一段 YAML 再按约定的格式查：做法页编出来的、体检读旧文件的都走这两步。 */
const load = (name: string, options: DeliverableLoadOptions = opts) => {
  const yaml = parseYaml(readFileSync(join(dir(), `${name}.yaml`), 'utf8'))
  return yaml.ok ? checkDeliverableSpec(yaml.value, options) : yaml
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'raindown-deliv-'))
  outside = mkdtempSync(join(tmpdir(), 'raindown-deliv-outside-'))
  mkdirSync(dir(), { recursive: true })
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
})

const problemsOf = (name: string, options?: DeliverableLoadOptions): SpecProblem[] => {
  const r = load(name, options)
  expect(r.ok).toBe(false)
  return r.ok ? [] : r.problems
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

describe('约定的格式', () => {
  test('合格的约定补齐缺省值', () => {
    write('general.yaml', GENERAL_YAML)
    const r = load('general', opts)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.spec.checks[1]).toEqual({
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
    const a = load('a', opts)
    const b = load('b', opts)
    expect(a.ok && b.ok && deliverableVersion(a.spec) === deliverableVersion(b.spec)).toBe(true)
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
    const r = load('plain', { registeredSecrets: NO_REGISTERED_SECRETS })
    expect(r.ok && r.spec.checks.map((c) => c.checker)).toEqual(['required_fields'])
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
    expect(load('general', opts).ok).toBe(true)
    const r = load('general', { registeredSecrets })
    expect(r.ok).toBe(false)
    expect(JSON.stringify(r)).not.toContain(REGISTERED)
    if (r.ok) return
    const problems = r.problems
    expect(problems.map((p) => p.path)).toEqual(['fields.0.help'])
    expect(problems[0]?.message).toContain('疑似含有密钥')
  })

  test('高置信疑似密钥同样拒绝；密钥出现在未知键名里时路径也不回显', () => {
    const token = `ghp_${'a1B2c3D4'.repeat(5)}`
    write('a.yaml', GENERAL_YAML.replace('title: 通用交付', `title: 通用交付 ${token}`))
    const a = load('a', opts)
    expect(a.ok).toBe(false)
    expect(JSON.stringify(a)).not.toContain(token)

    write('b.yaml', `${GENERAL_YAML}${REGISTERED}: 1\n`)
    const b = load('b', { registeredSecrets })
    expect(b.ok).toBe(false)
    expect(JSON.stringify(b)).not.toContain(REGISTERED)
    if (b.ok) return
    const paths = b.problems.map((p) => p.path)
    expect(paths).toContain('[secret:test/value]')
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
    const r = load('bad', opts)
    expect(r.ok).toBe(false)
    expect(JSON.stringify(r)).not.toContain(REGISTERED)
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
  test('人工确认的缺省提示语被登记：省略提示的约定也被拒绝', () => {
    write('a.yaml', JSON.stringify(spec({ checks: [{ checker: 'human_confirm' }] })))
    const r = load('a', {
      registeredSecrets: (t) => t.replaceAll(HUMAN_CONFIRM_DEFAULT_PROMPT, '[secret:p]'),
    })
    expect(r.ok).toBe(false)
    if (r.ok) return
    const problems = r.problems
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

describe('自带的三份', () => {
  test('目录里写了什么都不影响：改过的同名文件、自定义的都读不到', () => {
    write('general.yaml', GENERAL_YAML)
    write('mine.yaml', GENERAL_YAML)
    const { entries } = listDeliverables(home, opts)
    expect(entries.map((e) => e.name)).toEqual([...BUILTIN_DELIVERABLES])
    const general = loadDeliverable(home, 'general', opts)
    expect(general.ok && general.data).toEqual(builtinDeliverable('general'))
    expect(general.ok && general.data.spec.checks.map((c) => c.checker)).toEqual([
      'required_fields',
    ])
    const mine = loadDeliverable(home, 'mine', opts)
    expect(!mine.ok && mine.error.code).toBe('unknown_deliverable')
  })

  test('旧的写法：自带的名字等同没写，别的名字不悄悄换成自带的', () => {
    for (const name of [undefined, ...BUILTIN_DELIVERABLES]) {
      const r = writtenDeliverable(name, 'review')
      expect(r.ok && r.data.name).toBe('review')
    }
    const r = writtenDeliverable('mine', 'general')
    expect(r.ok ? '' : r.error.message).toContain('交付约定 mine 没有了')
    expect(r.ok ? '' : r.error.message).toContain('写成一页做法')
  })
})

describe('体检看旧目录', () => {
  const builtinText = (name: (typeof BUILTIN_DELIVERABLES)[number]) =>
    JSON.stringify(builtinDeliverable(name).spec)

  test('内容和自带的一样的不算，多了注释也不算；带人工确认的旧 general、自定义的、写坏的算', () => {
    for (const name of BUILTIN_DELIVERABLES) write(`${name}.yaml`, builtinText(name))
    write('triage.yaml', `# 我的备注\n${builtinText('triage')}\n`)
    write('notes.txt', '不是约定')
    expect(leftoverDeliverables(home)).toEqual({ dir: { state: 'ok', path: dir() }, files: [] })
    write('general.yaml', GENERAL_YAML)
    write('mine.yaml', builtinText('general'))
    write('review.yaml', 'title: [')
    expect(leftoverDeliverables(home).files).toEqual(['general.yaml', 'mine.yaml', 'review.yaml'])
  })

  test('链接不跟：文件是链接的列出来但不读，目录是链接、指向自己的不看里面，也不出错', () => {
    writeFileSync(join(outside, 'general.yaml'), builtinText('general'))
    symlinkSync(join(outside, 'general.yaml'), join(dir(), 'general.yaml'))
    expect(leftoverDeliverables(home).files).toEqual(['general.yaml'])
    rmSync(dir(), { recursive: true })
    for (const target of [outside, dir(), join(outside, 'nowhere')]) {
      symlinkSync(target, dir())
      const { dir: state, files } = leftoverDeliverables(home)
      expect([state.state, files]).toEqual(['unsafe', []])
      rmSync(dir())
    }
    expect(leftoverDeliverables(home).dir.state).toBe('missing')
    rmSync(join(home, 'config'), { recursive: true })
    symlinkSync(outside, join(home, 'config'))
    expect(leftoverDeliverables(home).dir.state).toBe('unsafe')
  })
})
