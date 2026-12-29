import { afterEach, describe, expect, test } from 'bun:test'
import { skillHeaderOf } from '../../core/test/helpers.ts'
import { PLAYBOOK_SAMPLES, type PlaybookSampleKey } from '../src/ui/playbook-samples.ts'
import { WS } from './delivery-fixtures.ts'
import {
  CURATOR,
  commitBrain,
  doc,
  normDoc,
  proposedKb,
  put,
  readBrain,
} from './kb-diff-fixtures.ts'
import {
  block,
  open,
  playbookEnv,
  STAFFED,
  setItems,
  swapPerson,
  TERMS,
  text,
} from './playbook-web-fixtures.ts'
import { formFields, type UiEnv } from './ui-fixtures.ts'

/** 会开成运行的做法页：写、先看一眼、保存、看怎么走，和改了会影响哪里（add-playbook-flows 5.3、5.5）。 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
const setup = async (...a: Parameters<typeof playbookEnv>) => {
  const e = await playbookEnv(...a)
  envs.push(e)
  return e
}
const entry = (name: string) => `/ui/knowledge/entry/skills/${name}`
const sample = (key: PlaybookSampleKey) =>
  `/ui/knowledge/new?tier=skills&kind=playbook&sample=${key}`
const page = (key: PlaybookSampleKey, change: (body: string) => string = (b) => b) => {
  const { name, description, body } = PLAYBOOK_SAMPLES[key]
  return doc(skillHeaderOf(name, { description }), change(body))
}
/** 样例已经在知识库里。 */
async function withPage(e: UiEnv, key: PlaybookSampleKey, change?: (body: string) => string) {
  put(e.e, `skills/${PLAYBOOK_SAMPLES[key].name}/SKILL.md`, page(key, change))
  await commitBrain(e.e)
}
const ON = '2099-01-01T00:00:00+08:00'

describe('写一页做法', () => {
  for (const key of ['one', 'daily', 'several'] as const) {
    test(`样例“${PLAYBOOK_SAMPLES[key].label}”原样能先看，什么都没写`, async () => {
      const e = await setup()
      const form = await open(e, sample(key))
      const seen = await e.post('/ui/knowledge/new', { ...formFields(form.html), _preview: '1' })
      expect([seen.status, seen.html.includes('data-error-code')]).toEqual([200, false])
      expect(seen.html).toContain('data-preview')
      expect(seen.html.includes('data-canvas')).toBe(key !== 'one')
      expect((await e.get(entry(PLAYBOOK_SAMPLES[key].name))).status).toBe(404)
    })
    test(`样例“${PLAYBOOK_SAMPLES[key].label}”原样能保存`, async () => {
      const e = await setup()
      const form = await open(e, sample(key))
      const saved = await e.post('/ui/knowledge/new', formFields(form.html))
      expect([saved.status, saved.location]).toEqual([
        303,
        `${entry(PLAYBOOK_SAMPLES[key].name)}?saved=1`,
      ])
      const shown = await open(e, entry(PLAYBOOK_SAMPLES[key].name))
      // 还没有哪个项目配齐人的几步做法，先不放按钮。
      expect(shown.html.includes('data-action="open-task"')).toBe(key === 'one')
    })
  }

  test('先看一眼：每一步并排写实际要守的规范；名字没写也能看，写好的都在', async () => {
    const e = await setup()
    const norm = (title: string, over = {}) =>
      normDoc(1, '照着写。\n', { title, effective_on: '2026-10-01', ...over })
    put(e.e, 'norms/all.md', norm('每件都写出处'))
    put(e.e, 'norms/check.md', norm('复核逐条写', { deliverables: ['plan-check'] }))
    await commitBrain(e.e)
    const fields = formFields((await open(e, sample('several'))).html)
    const body = String(fields.body).replace(
      '    do: 复核这一稿',
      '    kind: plan-check\n    do: 复核这一稿',
    )
    const seen = await e.post('/ui/knowledge/new', { ...fields, name: '', body, _preview: '1' })
    const step = (id: string) => block(seen.html, `data-step="${id}"`, '</dl>')
    expect(step('draft')).toContain('每件都写出处')
    expect(step('draft')).not.toContain('复核逐条写')
    expect(step('check')).toContain('复核逐条写')
    expect(step('check')).toContain('每件都写出处')
    expect(step('draft')).toContain('writer 岗位的 2 个 bot 各做一份，互相看不到，模型各不相同')
    expect(step('check')).toContain('“结论”选了“要改”就退回第 2 步重做，最多 2 次')
    expect(String(formFields(seen.html).body)).toContain('kind: plan-check')
  })

  test('写错的按行说，写好的都在', async () => {
    const e = await setup()
    const fields = formFields((await open(e, sample('several'))).html)
    const wrong = String(fields.body).replace('type: text }', 'type: note }')
    const line =
      wrong
        .replaceAll('\r\n', '\n')
        .split('\n')
        .findIndex((l) => l.includes('type: note')) + 1
    for (const extra of [{ _preview: '1' }, {}]) {
      const r = await e.post('/ui/knowledge/new', { ...fields, body: wrong, ...extra })
      expect(text(r.html)).toContain(`正文第 ${line} 行`)
      expect(r.html).not.toContain('data-canvas')
      expect(r.html).toContain('type: note }')
    }
  })

  test('改成有两个最后一步的，写明怎么接；接好就能存', async () => {
    const e = await setup()
    const fields = formFields((await open(e, sample('several'))).html)
    const more = (after: string) =>
      String(fields.body).replace(
        /^result: merge/m,
        `  - { id: translate, post: lead, do: 译一稿, after: [${after}], gives: [{ name: plan, label: 译稿, type: doc, required: true }] }\nresult: merge`,
      )
    const two = await e.post('/ui/knowledge/new', { ...fields, body: more('merge') })
    expect(two.status).toBe(400)
    expect(text(two.html)).toContain('最后一步只能有一个')
    const ok = await e.post('/ui/knowledge/new', { ...formFields(two.html), body: more('check') })
    expect(ok.status).toBe(303)
    const shown = await open(e, entry('feature-plan'))
    expect(
      new Set([...shown.html.matchAll(/data-canvas-step="([^"]+)"/g)].map((m) => m[1])),
    ).toEqual(new Set(['draft', 'merge', 'check', 'translate']))
  })
})

describe('做法页', () => {
  test('写明要读多少字；人配齐了写能开始', async () => {
    const e = await setup()
    await withPage(e, 'several', (b) =>
      b.replace('# reads: [internal/product-scope]', `reads: [${TERMS}]`),
    )
    setItems(e, STAFFED)
    const shown = await open(e, entry('feature-plan'))
    const own = readBrain(e.e, 'skills/feature-plan/SKILL.md').split('\n---\n')[1] as string
    const count = (s: string) => [...s.replace(/\s/g, '')].length
    expect(shown.html).toContain(`data-words="${count(own) + count('活跃七天内登录过')}"`)
    expect(block(shown.html, `data-use="${WS}"`, '</li>')).toContain('能开始')
  })

  test('要由角色核的规范写在那一步，这时不能开始', async () => {
    const e = await setup()
    put(
      e.e,
      'norms/look.md',
      normDoc(1, '要核。\n', {
        title: '有人核过',
        effective_on: '2026-10-01',
        deliverables: ['feature-plan'],
        check: { reviewer: 'dd' },
      }),
    )
    await withPage(e, 'several')
    setItems(e, STAFFED)
    const after = await open(e, entry('feature-plan'))
    expect(block(after.html, 'data-step="draft"', '</dl>')).toContain(
      '这条规范设为由 写手dd 核，分几步的做法不支持',
    )
    expect(block(after.html, `data-use="${WS}"`, '</li>')).toContain('还不能开始')
  })

  test('全局的按项目写：谁还缺人、开没开', async () => {
    const e = await setup()
    await withPage(e, 'daily')
    setItems(e, { posts: { checker: ['aa'] }, playbooks: { 'daily-check': { auto: ON } } })
    const shown = await open(e, entry('daily-check'))
    const uses = [...shown.html.matchAll(/data-use="([^"]+)"/g)].map((m) => m[1] as string)
    expect(uses.length).toBeGreaterThan(1)
    const mine = block(shown.html, `data-use="${WS}"`, '</li>')
    expect(mine).toContain('会自己开始')
    expect(mine).not.toContain('总入口')
    const other = block(shown.html, `data-use="${uses.find((u) => u !== WS)}"`, '</li>')
    expect(other).toContain('checker 岗位还没有人')
    expect(other).toContain('没有打开自己开始')
  })

  test('写坏的只写问题，不画图', async () => {
    const e = await setup()
    await withPage(e, 'daily', (b) => b.replace('type: choice', 'type: pick'))
    const broken = await open(e, entry('daily-check'))
    expect(broken.html).toContain('data-playbook-unusable')
    expect(broken.html).not.toContain('data-canvas')
  })
})

describe('改了会影响哪里', () => {
  test('写明哪个项目开着、谁来做；看过以后岗位变了就不写入，写好的留着，再点一次就存下', async () => {
    const e = await setup()
    await withPage(e, 'daily')
    setItems(e, { posts: { checker: ['aa'] }, playbooks: { 'daily-check': { auto: ON } } })
    const file = 'skills/daily-check/SKILL.md'
    const form = await open(e, `${entry('daily-check')}/edit`)
    expect(block(form.html, 'data-section="impact"')).toContain('checker 岗位：写手aa')
    const fields = { ...formFields(form.html) }
    fields.body = String(fields.body).replace('daily_at: 09:00', 'daily_at: 07:30')
    const before = readBrain(e.e, file)

    swapPerson(e, 'aa', 'bb')
    const refused = await e.post(`${entry('daily-check')}/edit`, fields)
    expect(refused.status).toBe(409)
    expect(readBrain(e.e, file)).toBe(before)
    const said = block(refused.html, 'data-section="impact"')
    expect(said).toContain('原来每天 09:00，改完每天 07:30')
    expect(said).toContain('checker 岗位：写手bb')
    expect(String(formFields(refused.html).body)).toContain('daily_at: 07:30')

    const saved = await e.post(`${entry('daily-check')}/edit`, formFields(refused.html))
    expect(saved.status).toBe(303)
    expect(readBrain(e.e, file)).toContain('daily_at: 07:30')
  })

  test('没变就一次存下；先看一眼写出改完的样子；没有哪里在用的不写', async () => {
    const e = await setup()
    await withPage(e, 'daily')
    expect((await open(e, `${entry('daily-check')}/edit`)).html).not.toContain(
      'data-section="impact"',
    )
    setItems(e, { posts: { checker: ['aa'] }, playbooks: { 'daily-check': { auto: ON } } })
    const fields = { ...formFields((await open(e, `${entry('daily-check')}/edit`)).html) }
    fields.body = String(fields.body).replace('label: 看到了什么', 'label: 看到的')
    const seen = await e.post(`${entry('daily-check')}/edit`, { ...fields, _preview: '1' })
    expect(block(seen.html, 'data-changes', '</ul>')).toContain('“看到的”的要求改了')
    expect((await e.post(`${entry('daily-check')}/edit`, fields)).status).toBe(303)
  })

  test('批准别人提的修改：写明影响；换了人再点没有写入，给出换人后的，再点一次才生效', async () => {
    const e = await setup()
    await withPage(e, 'daily')
    setItems(e, { posts: { checker: ['aa'] }, playbooks: { 'daily-check': { auto: ON } } })
    const file = 'skills/daily-check/SKILL.md'
    const before = readBrain(e.e, file)
    const id = await proposedKb(
      e.e,
      CURATOR,
      'skills/daily-check',
      before.replace('daily_at: 09:00', 'daily_at: 07:30'),
    )
    const at = `/ui/suggestions/${id}`
    const shown = await open(e, at)
    const said = block(shown.html, 'data-section="impact"')
    expect(said).toContain('原来每天 09:00，改完每天 07:30')
    expect(said).toContain('checker 岗位：写手aa')

    swapPerson(e, 'aa', 'bb')
    const refused = await e.post(`${at}/approve`, {})
    expect([refused.status, readBrain(e.e, file)]).toEqual([409, before])
    expect(text(refused.html)).toContain('会影响的地方和你看到的不一样，这次没有批准')
    expect(block(refused.html, 'data-section="impact"')).toContain('checker 岗位：写手bb')
    expect((await e.post(`${at}/approve`, {})).status).toBe(303)
    expect(readBrain(e.e, file)).toContain('daily_at: 07:30')
  })
})
