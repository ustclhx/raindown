// @ts-expect-error 这个包没有类型
import { JSDOM } from 'jsdom'

/**
 * 由 `live.test.ts` 另起进程运行：模拟的浏览器里跑真正的入口，取新内容由这里给，时间拨快。
 * 每一步看一眼页面上还剩什么，结果写到标准输出。真的键盘和光标由 `bun scripts/ui-walk.ts --typing` 验。
 */
const { window: w } = new JSDOM('<!doctype html><body></body>', {
  url: 'http://127.0.0.1/',
  pretendToBeVisual: true,
})
const { document } = w
for (const key of Object.getOwnPropertyNames(w))
  if (!(key in globalThis) || /Event$|^EventTarget$|^navigator$/.test(key))
    Object.defineProperty(globalThis, key, { value: w[key], configurable: true, writable: true })
w.scrollTo = () => {}

const { renderToStaticMarkup } = await import('react-dom/server')
const {
  Checkbox,
  DraftScope,
  LiveItem,
  LiveList,
  LiveMark,
  LiveNow,
  OnceKey,
  Select,
  VersionLink,
} = await import('../src/index.ts')

interface Row {
  id: string
  text: string
  /** 没送达、由服务端填回来的。 */
  draft?: string
}
let serial = 0
/** 服务端出的那一段；每次出的重发号都不一样。 */
const part = (rows: Row[], on: boolean) => (
  <>
    <LiveMark src="/live" on={on} />
    <LiveList name="log">
      {rows.map((r) => (
        <LiveItem key={r.id} id={r.id}>
          <p>{r.text}</p>
          <details>
            <summary>展开</summary>里面
          </details>
          <form>
            <OnceKey name="_key" value={`k${serial++}`} />
            <textarea name="t" />
          </form>
          <VersionLink id={r.id} href={`/pick?seen=${serial}`}>
            转成任务
          </VersionLink>
          {r.draft === undefined ? null : (
            <form data-draft="">
              <textarea name="d" defaultValue={r.draft} />
            </form>
          )}
        </LiveItem>
      ))}
    </LiveList>
    <LiveNow href={`/?${serial}`}>看看有没有新回复</LiveNow>
  </>
)
const html = (rows: Row[], on: boolean) => renderToStaticMarkup(part(rows, on))
document.body.innerHTML = `${html(
  [
    { id: 'a', text: '一' },
    { id: 'b', text: '二' },
  ],
  true,
)}<textarea id="composer"></textarea>${renderToStaticMarkup(
  <>
    <DraftScope within="/chats/x" />
    <form id="一" action="/chats/x/one" data-keep="one">
      <textarea name="_text" />
    </form>
    <form id="二" action="/chats/x/two" data-keep="two">
      <textarea name="_text" />
      <Select
        name="_to"
        options={[
          { value: 'aa', label: '甲' },
          { value: 'bb', label: '乙' },
        ]}
      />
    </form>
    <form id="清空的" action="/chats/x/four" data-keep="four">
      <input type="hidden" name="was" value="aa" data-was="" />
      <Select name="who" options={[{ value: '', label: '不选' }]} />
    </form>
    <form id="空的" action="/chats/x/three" data-keep="three">
      <textarea name="_text" />
    </form>
    <form id="别处的" action="/logout" />
    <pre data-undelivered="">上次的</pre>
    <form id="选人">
      <Checkbox name="m" label="自己的" />
      <Checkbox name="m" label="外部的" mark="external" />
      <Select
        name="who"
        placeholder="请选"
        defaultValue="aa"
        options={[
          { value: 'aa', label: '不能读', offWith: 'external' },
          { value: 'bb', label: '能读' },
        ]}
      />
    </form>
  </>,
)}`

let answer: () => Response = () => new Response('')
let asked = 0
globalThis.fetch = (async () => {
  asked++
  return answer()
}) as unknown as typeof fetch
/** 只把那 5 秒拨成马上，别的计时照旧。 */
const real = globalThis.setTimeout
const waits: number[] = []
globalThis.setTimeout = ((f: () => void, ms?: number) => {
  if (ms !== 5000) return real(f, ms)
  waits.push(ms)
  return real(f, 30)
}) as typeof setTimeout
await import('../src/client.ts')

const rows = () => [...document.querySelectorAll('[data-live-item]')]
const item = (id: string) => document.querySelector(`[data-live-item="${id}"]`)
const texts = () => rows().map((r) => r.querySelector('p')?.textContent)
const polling = () => document.documentElement.hasAttribute('data-live-polling')
/** 给一次新内容，等它看过两轮。 */
const give = async (next: Row[], on: boolean) => {
  answer = () => new Response(html(next, on))
  const from = asked
  while (asked < from + 2 && polling()) await new Promise((d) => real(d, 10))
  await new Promise((d) => real(d, 20))
}
const out: Record<string, unknown> = {}
const version = (id: string) =>
  Number(/seen=(\d+)/.exec(item(id)?.querySelector('a[data-once]').getAttribute('href'))?.[1])
const first = version('a')

const composer = document.getElementById('composer')
composer.value = '打到一半'
composer.focus()
composer.setSelectionRange(1, 3)
const [a, b] = rows()
b.querySelector('details').open = true
await give(
  [
    { id: 'a', text: '一' },
    { id: 'b', text: '二改' },
    { id: 'c', text: '三' },
  ],
  true,
)
out.打字 = [
  composer.value,
  composer.selectionStart,
  composer.selectionEnd,
  document.activeElement === composer,
]
out.没变的不碰 = item('a') === a
out.版本跟到最新 = version('a') > first
out.新的 = texts()
out.展开的还展开 = item('b')?.querySelector('details').open

// 在卡片里填了字：这一项先不换，填的交掉以后再换。
const field = item('a')?.querySelector('textarea')
field.value = '补一句'
await give(
  [
    { id: 'a', text: '一改' },
    { id: 'b', text: '二改' },
    { id: 'c', text: '三' },
  ],
  false,
)
const held = version('b')
await give(
  [
    { id: 'a', text: '一改' },
    { id: 'b', text: '二改' },
    { id: 'c', text: '三' },
  ],
  false,
)
// 有一项还没换给他看，别处的链接也不能说看过最新的。
out.留着时版本不动 = version('b') === held
out.填着的不换 = [texts()[0], item('a')?.querySelector('textarea').value]
out.留着就接着看 = polling()
field.value = ''
await give(
  [
    { id: 'a', text: '一改' },
    { id: 'c', text: '三' },
  ],
  false,
)
out.空出来就换 = texts()
out.没人等就停 = polling()

// 停了以后点链接看一次。
answer = () => new Response(html([{ id: 'c', text: '三改' }], true))
document.querySelector('[data-live-now] a').click()
await new Promise((d) => real(d, 20))
out.点了就看 = [texts(), polling()]
// 服务端填回来的字没有人动过，也留着；清空了才换。
await give([{ id: 'e', text: '一', draft: '长长的一段' }], true)
await give([{ id: 'e', text: '一改' }], true)
const back = item('e').querySelector('[data-draft] textarea')
out.填回来的 = [back.value, ...texts()]
back.value = ''
await give([{ id: 'e', text: '一改' }], true)
out.处理完就换 = texts()
// 交一张表单时，别的表单里写了的一起带上；自己的、空着的不带，交到别处的一项不多。
const form = (id: string) => document.getElementById(id)
form('一').querySelector('textarea').value = '第一份'
form('二').querySelector('textarea').value = '第二份\n两行'
form('二').querySelector('select').value = 'bb'
const sent = (id: string) => {
  const data = new w.FormData(form(id))
  // 浏览器提交时会发这个事件，模拟的没有发就补上。
  if (!data.has('_drafts')) {
    const e = new w.Event('formdata', { bubbles: true })
    Object.defineProperty(e, 'formData', { value: data })
    form(id).dispatchEvent(e)
  }
  return data.has('_drafts') ? JSON.parse(data.get('_drafts')) : null
}
out.带上草稿 = [sent('一'), sent('二').map((d: { form: string }) => d.form), sent('别处的')]

// 勾上外部的，读不了的就选不了，正选着的空出来；取消了又能选，不替人选回去。
const who = form('选人').querySelector('select')
const mark = form('选人').querySelector('[data-mark]')
const state = () => [who.value, who.querySelector('[value=aa]').disabled]
const steps = [state()]
for (const _ of [1, 2]) {
  mark.click()
  await new Promise((d) => real(d, 20))
  steps.push(state())
}
out.跟着勾选 = steps

// 要重新登录、对话删了：停下来，原来的内容还在。
answer = () => new Response('', { status: 401 })
await new Promise((d) => real(d, 80))
out.看不了就停 = [texts(), polling()]
// 这时点“看看有没有新回复”照平常打开，才看得到要登录还是已经删了。
const go = new w.MouseEvent('click', { bubbles: true, cancelable: true })
document.querySelector('[data-live-now] a').dispatchEvent(go)
out.看不了时照常打开 = !go.defaultPrevented
out.隔多久 = [...new Set(waits)]

process.stdout.write(JSON.stringify(out))
process.exit(0)
