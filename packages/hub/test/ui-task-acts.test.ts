import { afterEach, describe, expect, test } from 'bun:test'
import { PUBLISH, releasing, type TalkEnv, talkEnv } from './talk-fixtures.ts'
import { visibleText as visible } from './web-wording.ts'

/** 会做重要的事的任务，页面说的和实际怎么走对得上（add-playbook-pages 第 4 组，action-approval 规格）。 */

let t: TalkEnv
afterEach(() => t.cleanup())
const about = async (id: string) => {
  const { html } = await t.w.get(`/ui/tasks/${id}`)
  const at = html.indexOf('data-sign-off=')
  return { html, after: visible(html.slice(html.lastIndexOf('<', at), html.indexOf('</', at))) }
}
const why = (html: string) => {
  const at = html.indexOf('data-why="')
  return at < 0 ? null : visible(html.slice(html.lastIndexOf('<', at), html.indexOf('</p>', at)))
}

describe('会发布的活', () => {
  test('勾了我要亲自看，动手前点过头、交的时候都写了：页面先说好不用再签，实际直接完成', async () => {
    t = await talkEnv()
    releasing(t.e.home)
    const r = await t.running({ deliverable: 'release', owner_sign_off: true })
    expect((await about(r.id)).after).toContain('都点过头')
    const { approval_id, claim } = await t.agree(r.id, r.claim, PUBLISH)
    expect((await t.submit(r.id, claim, { did: [{ approval_id }] })).status).toBe(200)
    expect(t.status(r.id)).toBe('done')
  })

  test('没勾，交的时候一件也没写：等你签收，原因照实写，不说检查没通过', async () => {
    t = await talkEnv()
    releasing(t.e.home)
    const r = await t.running({ deliverable: 'release' })
    expect((await about(r.id)).after).toContain('等你签收')
    expect((await t.submit(r.id, r.claim, { did: [] })).status).toBe(200)
    expect(t.status(r.id)).toBe('verifying')
    const { html, after } = await about(r.id)
    expect(html).toContain('data-why="acts"')
    expect(why(html)).toContain('重要的事')
    expect(why(html)).not.toContain('检查')
    expect(after).toContain('重要的事')
    // 看板清单右边那一栏是同一句。
    const list = await t.w.get(`/ui/board?layout=list&item=${r.id}`)
    expect(why(list.html)).toBe(why(html))
  })
})
