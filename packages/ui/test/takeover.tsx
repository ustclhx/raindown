/** @jsxImportSource react */
// @ts-expect-error 这个包没有类型
import { JSDOM } from 'jsdom'

/** 由 `components.test.tsx` 另起进程运行：把服务端的输出放进模拟的浏览器，跑真正的入口，结果写到标准输出。 */

const { window: w } = new JSDOM('<!doctype html><body></body>', {
  url: 'http://127.0.0.1/',
  pretendToBeVisual: true,
})
const { document } = w
for (const key of Object.getOwnPropertyNames(w))
  if (!(key in globalThis) || /Event$|^EventTarget$|^navigator$/.test(key))
    Object.defineProperty(globalThis, key, { value: w[key], configurable: true, writable: true })

// 组件加载时会看有没有浏览器，所以先有浏览器再加载。
const { renderToStaticMarkup } = await import('react-dom/server')
const { AlertDialog, Field, Select } = await import('../src/index.ts')
const confirm = (trigger: string) => (
  <AlertDialog trigger={trigger} title="取消这张任务？" confirm="取消" action="/cancel" />
)
const html = renderToStaticMarkup(
  <main>
    <form id="f">
      <Field id="contract" label="交付约定">
        <Select
          name="contract"
          defaultValue="ok"
          options={[
            { value: 'off', label: '停用的', disabled: true },
            { value: 'ok', label: '停用的之后第一项' },
            { value: 'x\ny', label: '两行' },
          ]}
        />
      </Field>
      <Select
        name="who"
        id="who"
        placeholder="请选择"
        required
        options={[{ value: 'a', label: '甲' }]}
      />
    </form>
    {confirm('取消任务')}
    {confirm('展开着')}
    <Select name="broken" options={[]} />
  </main>,
)
document.body.innerHTML = html

const islands = [...document.querySelectorAll('[data-island]')]
const [contract, who, dialog, opened, broken] = islands
opened.querySelector('details').open = true
broken.dataset.props = '{'
const errors: unknown[] = []
console.error = (e: unknown) => errors.push(e)
const wait = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const on = (host: { dataset: Record<string, string> }) => 'enhanced' in host.dataset

await import('../src/client.ts')
await wait()

const native = contract.querySelector('select')
const trigger = contract.querySelector('[role=combobox]')
const shown = () => trigger.textContent
const out: Record<string, unknown> = {
  接管: [contract, who, dialog].map(on),
  坏数据的没接管: on(broken),
  展开着的没接管: on(opened),
  原生的不进次序: [native.tabIndex, native.getAttribute('aria-hidden')],
  初始: shown(),
  名字取自标签: document.getElementById(trigger.getAttribute('aria-labelledby'))?.textContent,
}

const events: string[] = []
for (const type of ['input', 'change']) native.addEventListener(type, () => events.push(type))
const press = (key: string) => {
  for (const type of ['keydown', 'keyup'])
    document.activeElement.dispatchEvent(
      new w.KeyboardEvent(type, { key, bubbles: true, cancelable: true }),
    )
}
trigger.focus()
press('ArrowDown')
await wait()
const option = [...document.querySelectorAll('[role=option]')].find((o) => o.textContent === '两行')
option.focus()
await wait()
press('Enter')
await wait()
out.选中后 = { value: native.value, shown: shown(), events: [...events] }

native.selectedIndex = 1
native.dispatchEvent(new w.Event('change', { bubbles: true }))
await wait()
out.外面改了选中 = shown()
native.options[2].remove()
await wait()
trigger.focus()
press('ArrowDown')
await wait()
out.外面改了选项 = [...document.querySelectorAll('[role=option]')].some(
  (o) => o.textContent === '两行',
)
press('Escape')
await wait()

const required = who.querySelector('select')
required.dispatchEvent(new w.Event('invalid', { cancelable: true }))
required.focus()
await wait()
out.必填没选 = who.querySelector('[role=combobox]').getAttribute('aria-invalid')
out.提示后焦点 = document.activeElement === who.querySelector('[role=combobox]')

dialog.querySelector('button[aria-haspopup]').click()
await wait()
const popup = document.querySelector('[role=alertdialog]')
out.弹窗 = [
  popup?.querySelector('h2')?.textContent,
  popup?.querySelector('form').getAttribute('action'),
]

// 接管之后，某次重新显示时才出错。
native.getAttribute = () => {
  throw new Error('坏了')
}
native.dispatchEvent(new w.Event('change'))
await wait()
delete native.getAttribute
out.后来出错 = {
  enhanced: on(contract),
  tabIndex: native.tabIndex,
  hidden: native.getAttribute('aria-hidden'),
}
process.stdout.write(JSON.stringify(out))
process.exit(0)
