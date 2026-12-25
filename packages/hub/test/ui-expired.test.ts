import { afterEach, expect, test } from 'bun:test'
// @ts-expect-error 这个包没有类型
import { JSDOM } from 'jsdom'
import { type UiEnv, uiEnv } from './ui-fixtures.ts'
import { remind } from './ui-pages-inbox.ts'

/** 全部提醒开着时登录失效：在模拟的浏览器里跑真正的 `app.js`，看草稿和提示还在不在。 */

const envs: UiEnv[] = []
const windows: { close(): void }[] = []
afterEach(() => {
  for (const w of windows.splice(0)) w.close()
  for (const e of envs.splice(0)) e.cleanup()
})

const script = await Bun.file(new URL('../src/ui/static/app.js', import.meta.url)).text()

async function open(actions: ('approve' | 'deny' | 'reply')[] = ['reply']) {
  const e = await uiEnv()
  envs.push(e)
  remind(e, 'ask.a', { actions })
  const { html } = await e.get('/ui/inbox')
  const { window } = new JSDOM(html, {
    url: 'http://127.0.0.1/ui/inbox',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  })
  windows.push(window)
  let status = 401
  const calls: string[] = []
  const sent: unknown[] = []
  /** 页面自己排的事：定时刷新和提交后的那次刷新，由测试决定什么时候跑。 */
  let every = () => {}
  const later = new Map<number, () => void>()
  let next = 1
  window.fetch = async (url: string, init?: { body?: string }) => {
    calls.push(url)
    if (init?.body) sent.push(JSON.parse(init.body))
    const data = url.endsWith('/act') ? { item: { state: 'closed' } } : null
    return {
      ok: status === 200,
      status,
      json: async () =>
        status === 200 ? { ok: true, data } : { ok: false, error: { message: '这次操作没有生效' } },
      text: async () => window.document.getElementById('board').innerHTML,
    }
  }
  window.setInterval = (run: () => void) => {
    every = run
  }
  window.setTimeout = (run: () => void) => {
    later.set(next, run)
    return next++
  }
  window.clearTimeout = (id: number) => later.delete(id)
  // 模拟的浏览器不会真的重新打开页面，只报一声"没有实现"。
  let reloads = 0
  window._virtualConsole.removeAllListeners('jsdomError')
  window._virtualConsole.on('jsdomError', (error: Error) => {
    if (/navigation/i.test(error.message)) reloads++
    else throw error
  })
  window.eval(script)
  const $ = (selector: string) => window.document.querySelector(selector)
  const settle = async () => {
    await Bun.sleep(5)
    for (const [id, run] of [...later]) {
      later.delete(id)
      run()
    }
    await Bun.sleep(5)
  }
  return {
    calls,
    sent,
    $,
    settle,
    login: () => {
      status = 200
    },
    tick: async () => {
      every()
      await settle()
    },
    send: async () => {
      $('textarea').form.requestSubmit()
      await settle()
    },
    reloads: () => reloads,
  }
}

test('提交时登录失效：提示和草稿一直在，不再自动刷新；重新登录后再发一次就成', async () => {
  const p = await open()
  p.$('textarea').value = '先只改一处'
  await p.send()
  await p.tick()
  expect(p.calls).toEqual(['/ui/items/ask.a/act'])
  expect(p.reloads()).toBe(0)
  expect(p.$('#expired').hidden).toBe(false)
  expect(p.$('#expired').textContent).toContain('raindown ui')
  expect(p.$('[data-progress]').textContent).toBe('这次操作没有生效')
  expect(p.$('textarea').value).toBe('先只改一处')

  p.login()
  await p.send()
  expect(p.calls.slice(1)).toEqual(['/ui/items/ask.a/act', '/ui/items'])
  expect(p.$('#expired').hidden).toBe(true)
  await p.tick()
  expect(p.calls.at(-1)).toBe('/ui/items')
})

test('自动刷新时登录失效：写着回复就留在这一页，什么都没写才换成登录页', async () => {
  const writing = await open()
  writing.$('textarea').value = '写到一半'
  await writing.tick()
  await writing.tick()
  expect([writing.reloads(), writing.calls.length]).toEqual([0, 1])
  expect(writing.$('#expired').hidden).toBe(false)
  expect(writing.$('textarea').value).toBe('写到一半')

  const idle = await open()
  await idle.tick()
  expect(idle.reloads()).toBe(1)
})

test('驳回：理由随驳回一起交，不填也能驳回；登录失效时写的理由还在', async () => {
  const p = await open(['approve', 'deny', 'reply'])
  p.$('textarea').value = '先别动线上'
  await p.send()
  expect(p.$('#expired').hidden).toBe(false)
  expect(p.$('textarea').value).toBe('先别动线上')

  p.login()
  await p.send()
  expect(p.sent).toEqual(Array(2).fill({ action: 'deny', text: '先别动线上' }))
  expect(p.$('[data-progress]').textContent).toBe('已驳回')

  const plain = await open(['approve', 'deny', 'reply'])
  plain.login()
  await plain.send()
  expect(plain.sent).toEqual([{ action: 'deny' }])
})
