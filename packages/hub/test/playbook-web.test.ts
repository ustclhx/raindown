import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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
const ONE_STEP = `看一遍。

\`\`\`yaml raindown-run
kind: daily-check
gives:
  - { name: state, label: 情况, type: text, required: true }
\`\`\`
`
/** 有一条规则选了每日检查的角色。 */
const tidier = () => ({
  file: {
    name: '收拾的',
    kind: 'automated' as const,
    workspaces: [WS, 'ws/global'],
    can: [],
    claim_minutes: 60,
    automation: [
      {
        id: 'tidy',
        when: { on: 'schedule', daily_at: '08:00', workspace: WS },
        if: { check: 'knowledge_signals' },
        // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
        then: { open: 'task', goal: '整理昨天的情况', playbook: 'daily-check' },
      },
    ],
  },
  creds: [60],
})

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

  test('先看一眼时名字已经被占用：这时就说，图照样画，不写成会影响原来那一页', async () => {
    const e = await setup()
    await withPage(e, 'daily')
    const fields = formFields((await open(e, sample('daily'))).html)
    const seen = await e.post('/ui/knowledge/new', { ...fields, _preview: '1' })
    expect(text(seen.html)).toContain('这个名字已经被占用了')
    expect(seen.html).toContain('data-step=')
    expect(seen.html).not.toContain('data-section="impact"')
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
  const FILE = 'skills/daily-check/SKILL.md'
  const EDIT = `${entry('daily-check')}/edit`
  const earlier = (body: unknown) => String(body).replace('daily_at: 09:00', 'daily_at: 07:30')
  const shownIn = (html: string) => block(html, 'data-section="impact"')
  /** 每日检查在用：示例项目打开了自己开始，由 aa 做。`off` 是写了那一页、没有地方在用。 */
  async function inUse(off = false) {
    const e = await setup()
    await withPage(e, 'daily')
    if (!off)
      setItems(e, { posts: { checker: ['aa'] }, playbooks: { 'daily-check': { auto: ON } } })
    return e
  }
  const edited = async (e: UiEnv) => {
    const { body, ...fields } = formFields((await open(e, EDIT)).html)
    return { ...fields, body: earlier(body) }
  }

  test('编辑：在用的先不写，写明影响，写好的留着；再点一次就存下', async () => {
    const e = await inUse()
    expect((await open(e, EDIT)).html).not.toContain('data-section="impact"')
    const before = readBrain(e.e, FILE)
    const first = await e.post(EDIT, await edited(e))
    expect([first.status, readBrain(e.e, FILE)]).toEqual([409, before])
    expect(text(first.html)).toContain('这一页有地方在用，还没有保存')
    expect(shownIn(first.html)).toContain('原来每天 09:00，改完每天 07:30')
    expect(shownIn(first.html)).toContain('checker 岗位：写手aa')
    expect(String(formFields(first.html).body)).toContain('daily_at: 07:30')
    expect((await e.post(EDIT, formFields(first.html))).status).toBe(303)
    expect(readBrain(e.e, FILE)).toContain('daily_at: 07:30')
  })

  test('编辑：看过以后换了人、内容又改了、没有地方用了，都要重看一次', async () => {
    const e = await inUse()
    const before = readBrain(e.e, FILE)
    let last = await e.post(EDIT, await edited(e))
    const again = async (change: Record<string, string> = {}) => {
      last = await e.post(EDIT, { ...formFields(last.html), ...change })
      expect([last.status, readBrain(e.e, FILE)]).toEqual([409, before])
      return text(last.html)
    }
    swapPerson(e, 'aa', 'bb')
    expect(await again()).toContain('会影响的地方和你看到的不一样，这次没有保存')
    expect(shownIn(last.html)).toContain('checker 岗位：写手bb')
    const body = String(formFields(last.html).body).replace('07:30', '06:15')
    await again({ body })
    expect(shownIn(last.html)).toContain('改完每天 06:15')
    swapPerson(e, `auto: ${ON}`, 'auto: 2000-01-01T00:00:00+08:00')
    expect(await again()).toContain('现在没有地方在用这一页了，这次没有保存')
    expect(last.html).not.toContain('data-section="impact"')
    expect((await e.post(EDIT, formFields(last.html))).status).toBe(303)
  })

  test('编辑：没有地方在用的一次存好；先看一眼写过影响的也不用再看', async () => {
    const off = await inUse(true)
    expect((await off.post(EDIT, await edited(off))).status).toBe(303)
    const e = await inUse()
    const seen = await e.post(EDIT, { ...(await edited(e)), _preview: '1' })
    expect(shownIn(seen.html)).toContain('改完每天 07:30')
    expect((await e.post(EDIT, formFields(seen.html))).status).toBe(303)
  })

  test('编辑：看过影响以后写坏了，只说哪里要改；原样改回来就能存，换成别的内容要重看', async () => {
    const e = await inUse()
    const before = readBrain(e.e, FILE)
    const first = formFields((await e.post(EDIT, await edited(e))).html)
    const bad = await e.post(EDIT, { ...first, description: '' })
    expect(bad.status).toBe(400)
    expect(bad.html).toContain('data-error-code="validation_failed"')
    expect(bad.html).not.toContain('data-section="impact"')
    const back = formFields(bad.html)
    const other = String(back.body).replace('07:30', '06:15')
    const again = await e.post(EDIT, {
      ...back,
      description: first.description as string,
      body: other,
    })
    expect([again.status, readBrain(e.e, FILE)]).toEqual([409, before])
    expect(shownIn(again.html)).toContain('改完每天 06:15')
    expect((await e.post(EDIT, { ...back, description: first.description as string })).status).toBe(
      303,
    )
    expect(readBrain(e.e, FILE)).toContain('daily_at: 07:30')
  })

  test('先看一眼时正文写坏了：不说这一页没有了，只说哪里要改', async () => {
    const e = await inUse()
    const { body, ...fields } = await edited(e)
    const bad = String(body).replace('type: choice', 'type: pick')
    const r = await e.post(EDIT, { ...fields, body: bad, _preview: '1' })
    expect(r.html).toContain('data-error-code="validation_failed"')
    expect(r.html).not.toContain('data-section="impact"')
  })

  test('新建：规则已经选了这个名字的，先写明影响，再点一次才建；看过以后规则又变了要重看', async () => {
    const e = await setup(undefined, { tidier: tidier() })
    const fields = formFields((await open(e, sample('daily'))).html)
    const plain = { ...fields, body: ONE_STEP }
    const first = await e.post('/ui/knowledge/new', plain)
    expect(first.status).toBe(409)
    expect(shownIn(first.html)).toContain('收拾的 的自动化规则 tidy')
    const role = join(e.home, 'config', 'principals', 'tidier.yaml')
    writeFileSync(role, readFileSync(role, 'utf8').replace('08:00', '10:45'))
    const again = await e.post('/ui/knowledge/new', formFields(first.html))
    expect(again.status).toBe(409)
    expect(existsSync(join(e.home, 'brain', FILE))).toBe(false)
    expect(shownIn(again.html)).toContain('每天 10:45')
    expect(formFields(again.html).body).toBe(formFields(first.html).body as string)
    expect((await e.post('/ui/knowledge/new', formFields(again.html))).status).toBe(303)
  })

  test('规则：写明时刻、条件、哪个项目；改完执行不了的写原因', async () => {
    const e = await setup(undefined, { tidier: tidier() })
    put(e.e, FILE, doc(skillHeaderOf('daily-check', { description: '每日检查' }), ONE_STEP))
    await commitBrain(e.e)
    const { body: _, ...fields } = formFields((await open(e, EDIT)).html)
    const said = shownIn(
      (await e.post(EDIT, { ...fields, body: PLAYBOOK_SAMPLES.daily.body })).html,
    )
    for (const part of ['什么时候：每天 08:00', '满足什么：', '在哪个项目：', '改完执行不了：'])
      expect(said).toContain(part)
  })

  const suggested = async (e: UiEnv) => {
    const id = await proposedKb(e.e, CURATOR, 'skills/daily-check', earlier(readBrain(e.e, FILE)))
    return `/ui/suggestions/${id}`
  }

  for (const off of [false, true])
    test(`批准：${off ? '没有地方在用的不写影响' : '打开就写明影响'}，点一次就生效`, async () => {
      const e = await inUse(off)
      const at = await suggested(e)
      const said = shownIn((await open(e, at)).html)
      if (off) expect(said).toBe('')
      else expect(said).toContain('原来每天 09:00，改完每天 07:30')
      expect((await e.post(`${at}/approve`)).status).toBe(303)
      expect(readBrain(e.e, FILE)).toContain('daily_at: 07:30')
    })

  test('批准：看过以后换了人，没有写入，给出换人后的，再点一次才生效', async () => {
    const e = await inUse()
    const before = readBrain(e.e, FILE)
    const at = await suggested(e)
    await open(e, at)
    swapPerson(e, 'aa', 'bb')
    const refused = await e.post(`${at}/approve`)
    expect([refused.status, readBrain(e.e, FILE)]).toEqual([409, before])
    expect(text(refused.html)).toContain('会影响的地方和你看到的不一样，这次没有批准')
    expect(shownIn(refused.html)).toContain('checker 岗位：写手bb')
    expect((await e.post(`${at}/approve`)).status).toBe(303)
    expect(readBrain(e.e, FILE)).toContain('daily_at: 07:30')
  })

  /** 批准过一次修改，等着退回。 */
  async function approved(off = false) {
    const e = await inUse(off)
    const at = await suggested(e)
    await open(e, at)
    expect((await e.post(`${at}/approve`)).status).toBe(303)
    return { e, at }
  }

  for (const off of [false, true])
    test(`退回：${off ? '没有地方在用的不写影响' : '打开就写明影响'}，点一次就恢复`, async () => {
      const { e, at } = await approved(off)
      const said = shownIn((await open(e, at)).html)
      if (off) expect(said).toBe('')
      else expect(said).toMatch(/退回会影响这些地方.*原来每天 07:30，改完每天 09:00/s)
      expect((await e.post(`${at}/revert`, { verdict: 'wrong' })).status).toBe(303)
      expect(readBrain(e.e, FILE)).toContain('daily_at: 09:00')
    })

  /** 记了退回、文件还没恢复完就停下的。 */
  const stopHalfway = ({ e, at }: Awaited<ReturnType<typeof approved>>) => {
    const id = at.split('/').at(-1) as string
    const wrote = e.store.append(
      {
        type: 'suggestion.reverted',
        workspace: e.store.getSuggestion(id)?.workspace as string,
        payload: { id, kind: 'wrong' },
      },
      { actor: 'user' },
    )
    expect(wrote.ok ? '' : wrote.error.message + JSON.stringify(wrote.error)).toBe('')
    return { e, at }
  }

  for (const off of [false, true])
    test(`接着恢复：${off ? '没有地方在用的不写影响' : '打开就写明影响'}，点一次就恢复`, async () => {
      const { e, at } = stopHalfway(await approved(off))
      const half = await open(e, at)
      expect(half.html).toContain('data-form="kb-resume"')
      expect(shownIn(half.html).includes('改完每天 09:00')).toBe(!off)
      expect((await e.post(`${at}/revert`, { resume: 'true' })).status).toBe(303)
      expect(readBrain(e.e, FILE)).toContain('daily_at: 09:00')
    })

  describe('批准以后又换了人', () => {
    let made: Awaited<ReturnType<typeof approved>>
    beforeEach(async () => {
      made = await approved()
    })

    test('退回：看过以后换了人，没有写入、没记退回，选的原因和理由留着；再点一次才恢复', async () => {
      const { e, at } = made
      await open(e, at)
      swapPerson(e, 'aa', 'bb')
      const refused = await e.post(`${at}/revert`, { verdict: 'wrong', _note: '时间不对' })
      expect(refused.status).toBe(409)
      expect(readBrain(e.e, FILE)).toContain('daily_at: 07:30')
      expect(refused.html).not.toContain('data-revert=')
      expect(text(refused.html)).toContain('会影响的地方和你看到的不一样，这次没有退回')
      expect(shownIn(refused.html)).toContain('checker 岗位：写手bb')
      const again = formFields(refused.html.slice(refused.html.indexOf('data-form="kb-revert"')))
      expect([again.verdict, again._note]).toEqual(['wrong', '时间不对'])
      expect((await e.post(`${at}/revert`, again)).status).toBe(303)
      expect(readBrain(e.e, FILE)).toContain('daily_at: 09:00')
    })

    test('接着恢复：看过以后换了人，先不恢复，给出换人后的；再点一次才恢复', async () => {
      const { e, at } = stopHalfway(made)
      await open(e, at)
      swapPerson(e, 'aa', 'bb')
      const refused = await e.post(`${at}/revert`, { resume: 'true' })
      expect(refused.status).toBe(409)
      expect(readBrain(e.e, FILE)).toContain('daily_at: 07:30')
      expect(text(refused.html)).toContain('再点一次“接着恢复”')
      expect(shownIn(refused.html)).toContain('checker 岗位：写手bb')
      expect((await e.post(`${at}/revert`, { resume: 'true' })).status).toBe(303)
      expect(readBrain(e.e, FILE)).toContain('daily_at: 09:00')
    })
  })
})
