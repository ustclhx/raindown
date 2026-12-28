import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { type TalkEnv, talkEnv } from './talk-fixtures.ts'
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
