import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { BB, PAY, type TalkEnv, talkEnv } from './talk-fixtures.ts'
import { unescapeHtml } from './ui-fixtures.ts'

/**
 * 任务页上写了没交的字（add-conversation 第 7 块，照对话页的做法）：交别的表单时一起带来，还有地方填就填回原处，
 * 没有的放在页首给他复制；像密钥的一处不留。
 */

let t: TalkEnv
beforeEach(async () => {
  t = await talkEnv()
})
afterEach(() => t.cleanup())

type Draft = { form: string; fields: Record<string, string> }
const act = (id: string, action: string, fields: Record<string, string>, drafts: Draft[]) =>
  t.w.post(
    `/ui/tasks/${id}/${action}`,
    { ...fields, _drafts: JSON.stringify(drafts) },
    { handmade: true },
  )
/** 页面上每张留草稿的表单，按 `data-keep` 的头一个词。 */
const formOf = (html: string, kind: string) =>
  html.match(/<form[\s\S]*?<\/form>/g)?.find((f) => f.includes(`data-keep="${kind}`)) ?? ''
const keepOf = (html: string, kind: string) =>
  new RegExp(`data-keep="(${kind}[^"]*)"`).exec(html)?.[1] ?? ''
const lostOf = (html: string) =>
  [...html.matchAll(/data-undelivered[^>]*>([\s\S]*?)<\/pre>/g)].map((m) =>
    unescapeHtml(m[1] ?? ''),
  )

describe('任务页写了没交的字', () => {
  test('同意之后，补话里写着的还在补话里；没有草稿照常跳回去', async () => {
    const r = await t.running()
    await t.ask(r.id, r.claim)
    const page = await t.w.get(`/ui/tasks/${r.id}`)
    const [asked] = t.talk(r.id).approvals
    const note = { form: keepOf(page.html, 'note'), fields: { _text: '标题再短一点' } }
    const decided = { _approval: asked?.approval_id ?? '', _decision: 'agreed' }
    const ok = await act(r.id, 'approval', decided, [note])
    expect([ok.status, ok.location]).toEqual([200, null])
    expect(formOf(ok.html, 'note')).toContain('标题再短一点</textarea>')
    expect(lostOf(ok.html)).toEqual([])
    const plain = await act(r.id, 'notes', { _text: '只看台湾', _key: 'k-1' }, [])
    expect([plain.status, plain.location]).toEqual([303, `/ui/tasks/${r.id}`])
  })

  test('补话没收下：写着的点头附言也在；换了一件以后附言放到页首', async () => {
    const r = await t.running()
    await t.ask(r.id, r.claim)
    const page = await t.w.get(`/ui/tasks/${r.id}`)
    const saying = { form: keepOf(page.html, 'approval'), fields: { _note: '晚上八点以后再发' } }
    const no = await act(r.id, 'notes', { _text: ' ', _key: 'k-1' }, [saying])
    expect(no.status).toBe(400)
    expect(formOf(no.html, 'approval')).toContain('晚上八点以后再发')
    expect(lostOf(no.html)).toEqual([])
    const old = { form: 'approval a-old', fields: { _note: '晚上八点以后再发' } }
    const other = await act(r.id, 'notes', { _text: '只看台湾', _key: 'k-2' }, [old])
    expect(formOf(other.html, 'approval')).not.toContain('晚上八点以后再发')
    expect(lostOf(other.html)).toEqual(['晚上八点以后再发'])
  })

  test('回答和退回也留：那一问还在就填回去，已经不问了的放到页首', async () => {
    const r = await t.running({ owner_sign_off: true })
    await t.report(r.id, {
      claim_id: r.claim,
      status: 'question',
      summary: '两个都行',
      question: '用哪个？',
      options: [
        { label: 'A', description: '短的' },
        { label: 'B', description: '长的' },
      ],
      recommended: 'A',
    })
    const page = await t.w.get(`/ui/tasks/${r.id}`)
    const reply = { form: keepOf(page.html, 'reply'), fields: { _text: '两个合起来' } }
    const here = await act(r.id, 'notes', { _text: ' ', _key: 'k-1' }, [reply])
    expect(formOf(here.html, 'reply')).toContain('两个合起来')
    const gone = await act(r.id, 'notes', { _text: ' ', _key: 'k-2' }, [
      { form: 'reply 1', fields: { _text: '上一问的回答' } },
      { form: 'decision s-old', fields: { _note: '手机上换行太早' } },
      { form: 'lost', fields: { text: '更早的一份' } },
    ])
    expect(lostOf(gone.html).toSorted()).toEqual(
      ['上一问的回答', '手机上换行太早', '更早的一份'].toSorted(),
    )
  })

  test('像密钥的不留，也不挡这次提交；写法不对的当没有', async () => {
    const r = await t.running()
    const secret = ['sk', 'ant', 'api03', 'Ab1'.repeat(20)].join('-')
    const draft = { form: 'lost', fields: { text: `用这个 ${secret}` } }
    const no = await act(r.id, 'notes', { _text: ' ', _key: 'k-1' }, [draft])
    expect(no.html).not.toContain(secret)
    const bad = await t.w.post(
      `/ui/tasks/${r.id}/notes`,
      { _text: '只看台湾', _key: 'k-2', _drafts: '{不是列表' },
      { handmade: true },
    )
    expect(bad.status).toBe(303)
  })
})

/**
 * 两个窗口：第一个窗口打开之后任务往前走了一次，再从第一个窗口交。写的字只认打开页面时的那一次，
 * 换过了就放到页首给复制，不填进现在这一次的表单。
 */
describe('从旧窗口交的，不套到新的那一次上', () => {
  const OPTIONS = [
    { label: 'A', description: '短的' },
    { label: 'B', description: '长的' },
  ]
  const askOne = (id: string, claim_id: string, question: string) =>
    t.report(id, {
      claim_id,
      status: 'question',
      summary: '要定一件',
      question,
      options: OPTIONS,
      recommended: 'A',
    })
  const post = (id: string, action: string, fields: Record<string, string>) =>
    t.w.post(`/ui/tasks/${id}/${action}`, fields, { handmade: true })
  const field = (html: string, name: string) =>
    new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? ''
  const says = (html: string) =>
    [...html.matchAll(/<noscript>([\s\S]*?)<\/noscript>/g)].map((m) => m[1]).join('')

  test('回答：换了一问，直接交的和随别的表单带来的一样，都不填进新的一问；没换就填回去', async () => {
    const r = await t.running()
    await askOne(r.id, r.claim, '标题用哪个？')
    const old = (await t.w.get(`/ui/tasks/${r.id}`)).html
    const same = await post(r.id, 'reply', { _block: field(old, '_block'), _text: ' ' })
    expect(same.status).toBe(400)
    const long = '长'.repeat(20_000)
    const refused = await post(r.id, 'reply', { _block: field(old, '_block'), _text: long })
    expect(refused.status).toBeGreaterThanOrEqual(400)
    expect(formOf(refused.html, 'reply')).toContain(long)
    expect(lostOf(refused.html)).toEqual([])

    await askOne(r.id, r.claim, '配图用哪张？')
    const direct = await post(r.id, 'reply', { _block: field(old, '_block'), _text: '用短的' })
    const along = await act(r.id, 'notes', { _text: ' ', _key: 'k-1' }, [
      { form: keepOf(old, 'reply'), fields: { _text: '用短的' } },
    ])
    const unknown = await post(r.id, 'reply', { _text: '用短的' })
    for (const { html } of [direct, along, unknown]) {
      expect(html).toContain('配图用哪张？')
      expect(formOf(html, 'reply')).not.toContain('用短的')
      expect(lostOf(html)).toEqual(['用短的'])
    }
  })

  test('点头：换了一件，附的话不填进新的那一件', async () => {
    const r = await t.running()
    await t.ask(r.id, r.claim)
    const old = (await t.w.get(`/ui/tasks/${r.id}`)).html
    await t.decide(r.id, field(old, '_approval'))
    const next = await t.claim(r.id)
    await t.ask(r.id, next.claim, PAY)
    const no = await t.decide(r.id, field(old, '_approval'), 'agreed', '晚上八点以后再发')
    expect(no.status).toBeGreaterThanOrEqual(400)
    expect(field(no.html, '_approval')).not.toBe(field(old, '_approval'))
    expect(formOf(no.html, 'approval')).not.toContain('晚上八点以后再发')
    expect(lostOf(no.html)).toEqual(['晚上八点以后再发'])
  })

  test('补话：任务结束了收不下，写的话给复制；还收得下的，换了人也填回去', async () => {
    const r = await t.running()
    await t.handoff(r.id, 'reassign', 'bb')
    const long = '补'.repeat(2001)
    const kept = await post(r.id, 'notes', { _text: long, _key: 'k-1' })
    expect(formOf(kept.html, 'note')).toContain(long)
    expect(lostOf(kept.html)).toEqual([])
    await post(r.id, 'cancel', {})
    const over = await post(r.id, 'notes', { _text: '只看台湾', _key: 'k-2' })
    expect(over.status).toBeGreaterThanOrEqual(400)
    expect(lostOf(over.html)).toEqual(['只看台湾'])
  })

  test('签收和退回：换了一份结果，写的字不填到新的上；任务页和看板清单都给复制', async () => {
    const r = await t.running({ owner_sign_off: true })
    await t.submit(r.id, r.claim)
    const old = field((await t.w.get(`/ui/tasks/${r.id}`)).html, '_submission')
    await post(r.id, 'return', { _submission: old, _note: '标题不对' })
    const next = await t.claim(r.id)
    await t.submit(r.id, next.claim)
    for (const action of ['accept', 'return'])
      for (const back of [{}, { _back: 'list' }]) {
        const no = await post(r.id, action, { _submission: old, _note: '换行太早', ...back })
        expect(no.status).toBe(409)
        expect(formOf(no.html, 'decision')).not.toBe('')
        expect(formOf(no.html, 'decision')).not.toContain('换行太早')
        expect(lostOf(no.html)).toEqual(['换行太早'])
      }
  })

  test('换手：已经换过人，留言和选的人都不带到这一次；没换过就填回去', async () => {
    const r = await t.running()
    const old = (await t.w.get(`/ui/tasks/${r.id}`)).html
    const fields = {
      seen_claim_id: field(old, 'seen_claim_id'),
      mode: 'reassign',
      to: 'aa',
      note: '接着第三节写',
    }
    const same = await post(r.id, 'handoff', fields)
    expect(same.status).toBe(409)
    expect(formOf(same.html, 'handoff')).toContain('接着第三节写')
    expect(formOf(same.html, 'handoff')).toMatch(/<option value="aa" selected/)
    expect(lostOf(same.html)).toEqual([])

    await t.handoff(r.id, 'reassign', 'bb')
    await t.claim(r.id, BB)
    const direct = await post(r.id, 'handoff', { ...fields, stop_confirmed: 'yes' })
    const along = await act(r.id, 'notes', { _text: ' ', _key: 'k-1' }, [
      { form: keepOf(old, 'handoff'), fields: { note: fields.note, to: fields.to } },
    ])
    // 没选人的那一种失败也认当时那一次。
    const none = await post(r.id, 'handoff', { ...fields, to: '' })
    for (const { html } of [direct, along, none]) {
      expect(formOf(html, 'handoff')).not.toContain('接着第三节写')
      expect(formOf(html, 'handoff')).not.toMatch(/<option value="aa" selected/)
      expect(lostOf(html)).toEqual(['接着第三节写'])
    }
  })

  test('没有脚本带不了：页面上有没送出去的字就写明先复制，没有就不写', async () => {
    const r = await t.running()
    expect(says((await t.w.get(`/ui/tasks/${r.id}`)).html)).not.toContain('先复制')
    const kept = await post(r.id, 'notes', { _text: '补'.repeat(2001), _key: 'k-1' })
    expect(says(kept.html)).toContain('请先复制')
    await post(r.id, 'cancel', {})
    const gone = await post(r.id, 'notes', { _text: '只看台湾', _key: 'k-2' })
    expect(says(gone.html)).toContain('请先复制')
  })
})
