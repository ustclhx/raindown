import { afterEach, describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DECISION_TEXT_MAX, listDeliverables } from '@raindown/core'
import { Hono } from 'hono'
import { readLimitedForm } from '../src/ui/forms.ts'
import { browserForms, encodeForm } from './browser-form.ts'
import { WS } from './delivery-fixtures.ts'
import { fieldHtml, type UiEnv, uiEnv } from './ui-fixtures.ts'

/**
 * 网页表单的边界（add-delivery-tasks 第 7B 节验收后补充）：字段名是对象自带属性名、签收与退回的文字长度与回填、
 * 失效约定不被悄悄换成另一份、数字与重复项的转换、面向使用者的显示文字。
 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
async function setup() {
  const e = await uiEnv()
  envs.push(e)
  return e
}
const deliverableFile = (e: UiEnv, name: string) =>
  join(e.home, 'config', 'deliverables', `${name}.yaml`)
const writeDeliverable = (e: UiEnv, name: string, lines: string[]) =>
  writeFileSync(deliverableFile(e, name), [...lines, ''].join('\n'))

describe('字段名是对象自带的属性名', () => {
  test('字段名 constructor：领取后 200 空表单、漏填 422 且提示在字段旁、补齐后 303、历史保留原值', async () => {
    // 约定字段名只能是小写字母开头的小写字母、数字和下划线：__proto__、toString 不被约定接受，
    // Object.prototype 上能写成合法字段名的只有 constructor。
    const e = await setup()
    writeDeliverable(e, 'ctor', [
      'title: 自带属性名',
      'fields:',
      '  - { name: constructor, label: 构造函数的使用说明, type: text }',
      'checks:',
      '  - checker: required_fields',
      '    params: { fields: [constructor] }',
      '  - checker: human_confirm',
    ])
    const task = await e.create({ deliverable: 'ctor' })
    expect((await e.get(`/ui/tasks/${task.id}`)).status).toBe(200)
    expect((await e.post(`/ui/tasks/${task.id}/claim`)).status).toBe(303)

    const page = await e.get(`/ui/tasks/${task.id}`)
    expect(page.status).toBe(200)
    const field = fieldHtml(page.html, 'constructor')
    expect(field).toContain('name="field.constructor"')
    expect(field).not.toContain('data-problems')
    expect(field).not.toContain('function')

    const form = await e.submitForm(task.id)
    const before = e.eventCount()
    const missing = await e.post(`/ui/tasks/${task.id}/submit`, {
      _claim: form._claim,
      _key: form._key,
      _summary: '好了',
    })
    expect(missing.status).toBe(422)
    expect(fieldHtml(missing.html, 'constructor')).toContain('「构造函数的使用说明」必须填写')
    expect(e.eventCount()).toBe(before)

    const filled = await e.post(`/ui/tasks/${task.id}/submit`, {
      _claim: form._claim,
      _key: form._key,
      _summary: '好了',
      'field.constructor': '先读说明再调用',
    })
    expect(filled.status).toBe(303)
    expect(e.store.taskSubmissions(task.id)[0]?.fields).toEqual([
      { name: 'constructor', type: 'text', text: '先读说明再调用' },
    ])
    const history = await e.get(`/ui/tasks/${task.id}`)
    expect(history.status).toBe(200)
    expect(history.html).toMatch(/<dt[^>]*>构造函数的使用说明<\/dt>/)
    expect(history.html).toContain('先读说明再调用')
  })
})

/** 没填进现在的表单，放在页首给他复制，整页只有这一份。 */
function onlyKept(html: string, text: string) {
  const kept = /data-undelivered[^>]*>[\s\S]*?<\/pre>/.exec(html)?.[0] ?? ''
  expect(kept).toContain(text)
  expect(html.replace(kept, '')).not.toContain(text)
}

describe('签收备注与退回原因', () => {
  test(`退回原因上限与服务一致（${DECISION_TEXT_MAX} 字）：超出 400、不写入、文字回填并用中文提示`, async () => {
    const e = await setup()
    const { task, submissionId } = await e.verifying()
    const page = await e.get(`/ui/tasks/${task.id}`)
    expect(page.html).toMatch(
      new RegExp(`<textarea(?=[^>]*name="_note")(?=[^>]*maxlength="${DECISION_TEXT_MAX}")[^>]*>`),
    )

    expect(page.html).toContain(`placeholder="备注（退回时写原因），最多 ${DECISION_TEXT_MAX} 字"`)

    const tooLong = `${'改'.repeat(DECISION_TEXT_MAX)}多`
    const before = e.eventCount()
    const r = await e.post(`/ui/tasks/${task.id}/return`, {
      _submission: submissionId,
      _note: tooLong,
    })
    expect(r.status).toBe(400)
    expect(e.eventCount()).toBe(before)
    expect(e.store.getTask(task.id)?.status).toBe('verifying')
    expect(r.html).toContain(tooLong)
    expect(r.html).toContain(
      `退回原因最多 ${DECISION_TEXT_MAX} 字，现在 ${DECISION_TEXT_MAX + 1} 字`,
    )
    expect(r.html).not.toContain('Too big')

    const ok = await e.post(`/ui/tasks/${task.id}/return`, {
      _submission: submissionId,
      _note: '改'.repeat(DECISION_TEXT_MAX),
    })
    expect(ok.status).toBe(303)
    expect(e.store.taskSubmissions(task.id)[0]?.decision?.text).toBe('改'.repeat(DECISION_TEXT_MAX))
  })

  test('回填的文字先遮蔽；对着已被替换的旧结果单，旧意见不填进新的表单、给复制', async () => {
    const e = await setup()
    const { task, submissionId: first } = await e.verifying()
    const secret = `${['access', 'token'].join('_')}=${'k3'.repeat(12)}`
    const long = `${'改'.repeat(DECISION_TEXT_MAX)} ${secret}`
    const masked = await e.post(`/ui/tasks/${task.id}/return`, {
      _submission: first,
      _note: long,
    })
    expect(masked.status).toBe(400)
    expect(masked.html).not.toContain('k3'.repeat(12))
    expect(masked.html).toContain('改'.repeat(100))

    expect(
      (await e.post(`/ui/tasks/${task.id}/return`, { _submission: first, _note: '再看看' })).status,
    ).toBe(303)
    expect((await e.webSubmit(task.id, { 'field.output': '第二版' })).status).toBe(303)
    const before = e.eventCount()
    const stale = await e.post(`/ui/tasks/${task.id}/return`, {
      _submission: first,
      _note: '这是针对第一份的旧意见',
    })
    expect(stale.status).toBe(409)
    expect(stale.html).toContain('stale_submission')
    onlyKept(stale.html, '这是针对第一份的旧意见')
    expect(e.eventCount()).toBe(before)
    const staleAccept = await e.post(`/ui/tasks/${task.id}/accept`, {
      _submission: first,
      _note: '旧单的签收备注',
    })
    expect(staleAccept.status).toBe(409)
    onlyKept(staleAccept.html, '旧单的签收备注')
  })

  test('签收备注可不填；超长时 400、回填并提示，写了就记进签收', async () => {
    const e = await setup()
    const { task, submissionId } = await e.verifying()
    const long = '备'.repeat(DECISION_TEXT_MAX + 1)
    const r = await e.post(`/ui/tasks/${task.id}/accept`, {
      _submission: submissionId,
      _note: long,
    })
    expect(r.status).toBe(400)
    expect(r.html).toContain(long)
    expect(r.html).toContain(`签收备注最多 ${DECISION_TEXT_MAX} 字`)
    const ok = await e.post(`/ui/tasks/${task.id}/accept`, {
      _submission: submissionId,
      _note: '看过了',
    })
    expect(ok.status).toBe(303)
    expect(e.store.taskSubmissions(task.id)[0]?.decision?.text).toBe('看过了')
    const b = await e.verifying()
    expect(
      (await e.post(`/ui/tasks/${b.task.id}/accept`, { _submission: b.submissionId, _note: '  ' }))
        .status,
    ).toBe(303)
  })
})

describe('建任务时约定与项目必须由使用者选定', () => {
  const monthly = [
    'title: 月报',
    'fields:',
    '  - { name: report, label: 月报位置, type: text }',
    'checks:',
    '  - checker: human_confirm',
  ]

  test('原选的约定失效：占位项选中、没有约定被选中、原样重发不建任务；重新选好后固定的名字和版本正确', async () => {
    const e = await setup()
    writeDeliverable(e, 'monthly', monthly)
    const page = await e.get('/ui/tasks/new')
    expect(page.html).toContain('<option value="monthly">')
    const key = e.hidden(page.html, '_key')
    // 打开页面后 monthly 被改坏（检查列表变空）。
    writeDeliverable(e, 'monthly', ['title: 月报', 'fields: []', 'checks: []'])
    const form = { _key: key, workspace: WS, goal: '写十二月的月报', deliverable: 'monthly' }
    const bad = await e.post('/ui/tasks', form)
    expect(bad.status).toBe(422)
    expect(bad.html).toContain('invalid_deliverable')
    const select = bad.html.slice(
      bad.html.indexOf('name="deliverable"'),
      bad.html.indexOf('</select>', bad.html.indexOf('name="deliverable"')),
    )
    expect(select).toMatch(
      /<option value=""[^>]* selected=""[^>]*>请重新选一页做法或交付约定<\/option>/,
    )
    expect(select).toContain('<option value="general">')
    expect(select.match(/selected=""/g)).toHaveLength(1)
    expect(bad.html).toContain('原来选的交付约定「monthly」现在不可用')
    expect(e.store.listTasks({ limit: -1 })).toHaveLength(0)

    // 必填，浏览器不让空着提交；绕过去时这个字段缺失或为空都按缺字段拒绝，不落到 general。
    for (const deliverable of [undefined, '', '  ']) {
      const { deliverable: _, ...rest } = form
      const resent = await e.post('/ui/tasks', {
        ...rest,
        _key: e.hidden(bad.html, '_key'),
        ...(deliverable === undefined ? {} : { deliverable }),
      })
      expect(resent.status).toBe(400)
      expect(resent.html).toContain('请选一页做法或交付约定')
      expect(resent.html).toContain('写十二月的月报')
    }
    expect(e.store.listTasks({ limit: -1 })).toHaveLength(0)

    writeDeliverable(e, 'monthly', monthly)
    const fixed = await e.post('/ui/tasks', { ...form, _key: e.hidden(bad.html, '_key') })
    expect(fixed.status).toBe(303)
    const [task] = e.store.listTasks({ limit: -1 })
    expect(task?.deliverable?.name).toBe('monthly')
    const current = listDeliverables(e.home, { registeredSecrets: (t) => t }).entries.find(
      (d) => d.name === 'monthly',
    )
    expect(current?.ok === true ? current.version : null).toBe(task?.deliverable?.version ?? '')
  })

  test('原选的约定文件被删、项目被删：两个下拉框都放占位项并提示，不建任务', async () => {
    const e = await setup()
    writeDeliverable(e, 'monthly', monthly)
    const page = await e.get('/ui/tasks/new')
    rmSync(deliverableFile(e, 'monthly'))
    const r = await e.post('/ui/tasks', {
      _key: e.hidden(page.html, '_key'),
      workspace: 'ws/gone',
      goal: '一件事',
      deliverable: 'monthly',
    })
    expect(r.status).toBeGreaterThanOrEqual(400)
    expect(r.html).toContain('请重新选择项目')
    expect(r.html).toContain('原来选的项目「gone」现在不可用')
    expect(r.html).toContain('请重新选一页做法或交付约定')
    expect(e.store.listTasks({ limit: -1 })).toHaveLength(0)
    const noWs = await e.post('/ui/tasks', {
      _key: e.hidden(r.html, '_key'),
      goal: '一件事',
      deliverable: 'general',
    })
    expect(noWs.status).toBe(400)
    expect(noWs.html).toContain('请选择项目')
    expect(e.store.listTasks({ limit: -1 })).toHaveLength(0)
  })
})

describe('表单转换', () => {
  const scored = [
    'title: 打分',
    'fields:',
    '  - { name: note, label: 说明, type: text }',
    '  - { name: score, label: 评分, type: number, max: 5 }',
    '  - { name: refs, label: 线索, type: evidence }',
    'checks:',
    '  - checker: human_confirm',
  ]

  test('数字读不成有限数（1e309）时原样交给服务，提示出现在评分旁', async () => {
    const e = await setup()
    writeDeliverable(e, 'scored', scored)
    const task = await e.create({ deliverable: 'scored' })
    await e.claim(task.id)
    const form = await e.submitForm(task.id)
    for (const score of ['1e309', '七', '7']) {
      const r = await e.post(`/ui/tasks/${task.id}/submit`, {
        _claim: form._claim,
        _key: form._key,
        _summary: '好了',
        'field.score': score,
      })
      expect(r.status).toBe(422)
      expect(fieldHtml(r.html, 'score')).toContain('data-problems')
      expect(r.html).not.toContain('字段值应为文本、数字或文本列表')
    }
    expect(e.store.taskSubmissions(task.id)).toHaveLength(0)
  })

  test('重复项：控制字段重复整张表单被拒，文本字段重复被拒且提示在字段旁，证据重复各算一条', async () => {
    const e = await setup()
    writeDeliverable(e, 'scored', scored)
    const task = await e.create({ deliverable: 'scored' })
    await e.claim(task.id)
    const form = await e.submitForm(task.id)
    const dupText = await e.post(`/ui/tasks/${task.id}/submit`, {
      _claim: form._claim,
      _key: form._key,
      _summary: '好了',
      'field.note': ['第一段', '第二段'],
    })
    expect(dupText.status).toBe(422)
    expect(fieldHtml(dupText.html, 'note')).toContain('「说明」应填写文本')
    expect(e.store.taskSubmissions(task.id)).toHaveLength(0)

    // 领取编号、防重键、结论各自重复：不按出现顺序挑一个，整张表单拒绝，不交结果单。
    const dupStatus: number[] = []
    for (const dup of [
      { _claim: [form._claim, 'c-0000000000000000'] },
      { _key: [form._key, 'web-other'] },
      { _summary: ['第一份结论', '第二份结论'] },
    ]) {
      const res = await e.post(`/ui/tasks/${task.id}/submit`, {
        _claim: form._claim,
        _key: form._key,
        _summary: '第一份结论',
        'field.refs': ['commit:abc1234', 'path:docs/a.md'],
        ...dup,
      })
      dupStatus.push(res.status)
    }
    expect(dupStatus).toEqual([400, 400, 400])
    expect(e.store.taskSubmissions(task.id)).toHaveLength(0)

    const r = await e.post(`/ui/tasks/${task.id}/submit`, {
      _claim: form._claim,
      _key: form._key,
      _summary: '第一份结论',
      'field.refs': ['commit:abc1234', 'path:docs/a.md'],
    })
    expect(r.status).toBe(303)
    const sub = e.store.taskSubmissions(task.id)[0]
    expect(sub?.summary).toBe('第一份结论')
    expect(sub?.claim_id).toBe(form._claim)
    expect(sub?.fields).toEqual([
      {
        name: 'refs',
        type: 'evidence',
        refs: [
          { kind: 'commit', ref: 'abc1234' },
          { kind: 'path', ref: 'docs/a.md' },
        ],
      },
    ])
  })
})

test('显示给人看的文字：本人、证据种类用中文，错误码只留在标记上、不显示给人，总说明不重复逐项问题', async () => {
  const e = await setup()
  const task = await e.create()
  await e.claim(task.id)
  expect(
    (
      await e.webSubmit(task.id, {
        'field.evidence': 'https://example.test/a\ncommit:abc1234\npath:docs/a.md',
      })
    ).status,
  ).toBe(303)
  const page = await e.get(`/ui/tasks/${task.id}`)
  expect(page.html).toContain('<span data-record="handled">你本人</span>')
  expect(page.html).toMatch(/data-claim-id="[^"]+" data-state="active">你本人 · /)
  // 谁交的只写在“经过”里；结果单下面只写什么时候交的。
  const by = /<p class="[^"]*" data-submitted-by="[^"]+">[\s\S]*?<\/p>/.exec(page.html)?.[0] ?? ''
  expect(page.html).toContain('<span data-record="submitted">你本人</span>')
  expect(by).not.toContain('你本人')
  expect(by).toContain('<time')
  expect(page.html).toMatch(/<a [^>]*>https:\/\/example\.test\/a<\/a>/)
  expect(page.html).toContain('提交记录：abc1234')
  expect(page.html).toContain('文件路径：docs/a.md')
  expect(page.html).not.toContain('>user<')

  writeDeliverable(e, 'general', ['title: 坏了', 'fields: []', 'checks: []'])
  const newPage = await e.get('/ui/tasks/new')
  const r = await e.post('/ui/tasks', {
    _key: e.hidden(newPage.html, '_key'),
    workspace: WS,
    goal: '一件事',
    deliverable: 'general',
  })
  expect(r.status).toBe(422)
  const start = r.html.indexOf('data-error-code="invalid_deliverable"')
  const banner = r.html.slice(start, r.html.indexOf('</ul>', start))
  expect(banner).toContain(
    '>所选的交付约定写得有问题，暂时不能用。请换一个，或先改好约定文件。</p>',
  )
  expect(banner).not.toContain('general')
  expect(banner.match(/至少要有 1 项/g)).toHaveLength(1)
  expect(banner).toContain('data-error-code="invalid_deliverable"')
  expect(banner).not.toContain('错误码')
})

describe('网页测试照浏览器的样子交表单（browser-form.ts）', () => {
  test('一项内容都没有的普通表单正文是空的；这样的提交照空表单处理，不是出错', async () => {
    expect(encodeForm([], false)).toMatchObject({ body: undefined })
    const app = new Hono().post('/', async (c) => {
      const r = await readLimitedForm(c, 1000)
      return c.json(r.ok ? [...r.data] : r.error.code)
    })
    const send = async (type: string | null, body?: string) =>
      (
        await app.request('/', {
          method: 'POST',
          headers: type === null ? {} : { 'Content-Type': type },
          ...(body === undefined ? {} : { body }),
        })
      ).json()
    const plain = 'application/x-www-form-urlencoded'
    expect(await send(plain)).toEqual([])
    expect(await send(plain, '')).toEqual([])
    expect(await send(plain, 'a=1')).toEqual([['a', ['1']]])
    // 类型照查：没有正文也要写明是表单。
    expect(await send(null)).toBe('invalid_arguments')
    expect(await send('application/json')).toBe('invalid_arguments')
  })

  test('照页面上那张表单取编码、隐藏项和按下的按钮；页面上填不出来的不许交', async () => {
    const forms = browserForms(async () => {})
    forms.see(
      '/ui/a',
      '<form method="post" action="/ui/a/go"><input type="hidden" name="key" value="k1"/><input name="text"/><button name="do" value="save">存</button></form>',
    )
    expect((await forms.fill('/ui/a/go', { text: '字' })).body).toBe(
      `${new URLSearchParams({ key: 'k1', text: '字', do: 'save' })}`,
    )
    await expect(forms.fill('/ui/a/go', { other: '1' })).rejects.toThrow('没有 other 这一项')
    await expect(forms.fill('/ui/none')).rejects.toThrow('没有提交到 /ui/none 的表单')
  })

  test('别的测试和走查脚本都不自己拼 FormData', () => {
    const root = join(import.meta.dir, '../../..')
    const own = ['packages/hub/test/browser-form.ts', 'packages/hub/test/ui-forms.test.ts']
    const bad = ['packages/hub/test', 'scripts'].flatMap((dir) =>
      readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
        .map((f) => `${dir}/${f}`)
        .filter((f) => /\.tsx?$/.test(f) && !own.includes(f))
        .filter((f) => readFileSync(join(root, f), 'utf8').includes('new FormData(')),
    )
    expect(
      bad,
      '交网页表单用 browser-form.ts 的 browserForms（或 uiEnv 的 post）：直接拼 FormData 和浏览器发的不一样，会漏掉点不通的按钮',
    ).toEqual([])
  })
})
