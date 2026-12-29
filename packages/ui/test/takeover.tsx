// @ts-expect-error 这个包没有类型
import { JSDOM } from 'jsdom'
import type { ReactNode } from 'react'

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
const { AlertDialog, Chosen, CopyBlock, Disclosure, Field, Select } = await import(
  '../src/index.ts'
)
const confirm = (trigger: string) => (
  <AlertDialog trigger={trigger} title="取消这张任务？" confirm="取消" action="/cancel" />
)

/** 每种下拉和手写的原生写法成对放：原生的就是标准答案。 */
const PAIRS: Record<string, [ReactNode, string]> = {
  首项禁用: [
    <Select
      key="v"
      name="v"
      options={[
        { value: 'off', label: '停用的', disabled: true },
        { value: 'ok', label: '可用的' },
        { label: '一组', options: [{ value: 'in', label: '组里"的"' }] },
      ]}
    />,
    `<select name="v"><option value="off" disabled>停用的</option><option value="ok">可用的</option>
      <optgroup label="一组"><option value="in">组里"的"</option></optgroup></select>`,
  ],
  没有选项: [<Select key="v" name="v" options={[]} />, '<select name="v"></select>'],
  默认值不存在: [
    <Select
      key="v"
      name="v"
      defaultValue="none"
      options={[
        { value: 'a', label: '甲' },
        { value: 'b', label: '乙' },
      ]}
    />,
    '<select name="v"><option value="a">甲</option><option value="b">乙</option></select>',
  ],
  带换行: [
    <Select
      key="v"
      name="v"
      defaultValue={'x\ny'}
      options={[
        { value: 'a', label: '甲' },
        { value: 'x\ny', label: '两行' },
        { value: 'p\nq', label: '另外两行' },
      ]}
    />,
    '<select name="v"><option value="a">甲</option><option value="x\ny" selected>两行</option><option value="p\nq">另外两行</option></select>',
  ],
  空字符串: [
    <Select
      key="v"
      name="v"
      defaultValue=""
      options={[
        { value: 'a', label: '甲' },
        { value: '', label: '不指定' },
        { value: 'b', label: '乙' },
      ]}
    />,
    '<select name="v"><option value="a">甲</option><option value="" selected>不指定</option><option value="b">乙</option></select>',
  ],
  必填: [
    <Select
      key="v"
      name="v"
      required
      placeholder="请选择"
      options={[{ value: 'a', label: '甲' }]}
    />,
    '<select name="v" required><option value="" hidden>请选择</option><option value="a">甲</option></select>',
  ],
}
/** 签收和取消，同样各配一份手写的表单。 */
const ACTIONS: Record<string, [ReactNode, string]> = {
  签收: [
    <AlertDialog
      key="a"
      trigger="签收"
      title="签收这次交付？"
      confirm="确认签收"
      action="/accept"
      fields={{ seq: '3' }}
    />,
    '<form method="post" action="/accept"><input type="hidden" name="seq" value="3"><button>确认签收</button></form>',
  ],
  取消: [
    <AlertDialog
      key="a"
      trigger="取消"
      title="取消这张任务？"
      confirm="确认取消"
      action="/cancel"
      fields={{ seq: '4' }}
      note={{ name: 'why', label: '原因', required: true }}
    />,
    '<form method="post" action="/cancel"><input type="hidden" name="seq" value="4"><textarea name="why" required></textarea><button>确认取消</button></form>',
  ],
}
const paired = (id: string, [ours, raw]: [ReactNode, string], form: boolean) => {
  const markup = renderToStaticMarkup(ours)
  return `<section id="${id}">${form ? `<form>${markup}</form><form>${raw}</form>` : `${markup}<div class="raw">${raw}</div>`}</section>`
}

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
document.body.innerHTML =
  html +
  Object.entries(PAIRS)
    .map(([name, pair]) => paired(name, pair, true))
    .join('') +
  Object.entries(ACTIONS)
    .map(([name, pair]) => paired(name, pair, false))
    .join('') +
  renderToStaticMarkup(
    <>
      <div id="失败的">
        <Select name="v" options={[{ value: 'a', label: '甲' }]} />
      </div>
      <div id="有焦点的">
        <Select name="v" options={[{ value: 'a', label: '甲' }]} />
      </div>
      <div id="填过的">{ACTIONS.取消?.[0]}</div>
      <form id="跟着变">
        <Select
          name="project"
          defaultValue="a"
          options={[
            { value: 'a', label: '甲项目' },
            { value: 'b', label: '乙项目' },
          ]}
        />
        <Select
          name="who"
          defaultValue="both"
          dependsOn="project"
          options={[
            { value: '', label: '不指定' },
            {
              label: '甲项目的人',
              when: 'a',
              options: [
                { value: 'one', label: '小一' },
                { value: 'both', label: '都在（甲）' },
              ],
            },
            {
              label: '乙项目的人',
              when: 'b',
              options: [
                { value: 'both', label: '都在（乙）' },
                { value: 'two', label: '小二' },
              ],
            },
          ]}
        />
      </form>
      <form id="随选项展开">
        <Select
          name="kind"
          options={[
            { value: 'x', label: '普通' },
            { value: 'y', label: '特别', mark: 'external' },
          ]}
        />
        <Disclosure summary="更多" openWith="external">
          里面
        </Disclosure>
      </form>
      <form id="随所选显示">
        <Select
          name="project"
          defaultValue="a"
          options={[
            { value: 'a', label: '甲项目' },
            { value: 'b', label: '乙项目' },
          ]}
        />
        <Select
          name="way"
          defaultValue=""
          placeholder="请选择"
          dependsOn="project"
          options={[
            { label: '甲能用的', when: 'a', options: [{ value: 'week', label: '周报' }] },
            { label: '都能用的', options: [{ value: 'plain', label: '普通' }] },
          ]}
        />
        <Chosen of="way" value="week" now="">
          要交周报
        </Chosen>
      </form>
      <div id="复制的">
        <CopyBlock copy="复制命令">{'第一行 "引号"\n  第二行 <尖括号>'}</CopyBlock>
      </div>
    </>,
  )
const at = (id: string, selector: string) => document.getElementById(id).querySelector(selector)

const islands = [...document.querySelectorAll('[data-island]')]
const [contract, who, dialog, opened, broken] = islands
opened.querySelector('details').open = true
broken.dataset.props = '{'
const errors: unknown[] = []
console.error = (e: unknown) => errors.push(e)
const wait = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const on = (host: { dataset: Record<string, string> }) => 'enhanced' in host.dataset

const press = (key: string) => {
  for (const type of ['keydown', 'keyup'])
    document.activeElement.dispatchEvent(
      new w.KeyboardEvent(type, { key, bubbles: true, cancelable: true }),
    )
}

type Results = Record<string, unknown[]>
/** 两张表单现在会提交什么、校验过不过。 */
const empty = (of: object): Results => Object.fromEntries(Object.keys(of).map((k) => [k, []]))
const compared = { ours: empty(PAIRS), raw: empty(PAIRS) }
const formsOf = (name: string) => [...document.getElementById(name).querySelectorAll('form')]
const state = (form: unknown) => ({
  entries: [...new w.FormData(form)],
  valid: (form as { checkValidity(): boolean }).checkValidity(),
})
const compare = (name: string) => {
  const [ours, raw] = formsOf(name)
  compared.ours[name]?.push(state(ours))
  compared.raw[name]?.push(state(raw))
}

let sent: unknown
document.addEventListener('submit', (e: SubmitEvent) => {
  e.preventDefault()
  const form = e.target as unknown as { action: string; method: string }
  sent = { action: form.action, method: form.method, entries: [...new w.FormData(form)] }
})
/** 填上原因，点确认，看交到哪、交了什么；校验没过就是没交。 */
const submit = (form: ReturnType<typeof at>, why?: string) => {
  const note = form.querySelector('textarea')
  if (note && why !== undefined) note.value = why
  sent = undefined
  form.querySelector('button:not([type=button])').click()
  return sent
}
const same = (name: string) => [
  submit(at(name, '.raw form'), ''),
  submit(at(name, '.raw form'), '原因'),
]
const actions: { ours: Results; raw: Results } = { ours: {}, raw: {} }

// 脚本没加载时：下拉、签收、取消都照原生的走。
for (const name of Object.keys(PAIRS)) compare(name)
for (const name of Object.keys(ACTIONS)) {
  at(name, 'summary').click()
  const details = at(name, 'details')
  const form = details.querySelector('form')
  actions.ours[name] = [details.open, submit(form, ''), submit(form, '原因')]
  actions.raw[name] = [true, ...same(name)]
  // 收起、清空，下面看接管后的。
  details.open = false
  if (form.querySelector('textarea')) form.querySelector('textarea').value = ''
}

at('填过的', 'summary').click()
at('填过的', 'textarea').value = '草稿'
at('填过的', 'summary').click()
at('有焦点的', 'select').focus()
const failing = at('失败的', 'select')
const observe = w.MutationObserver.prototype.observe
w.MutationObserver.prototype.observe = function (target: unknown, options: object) {
  if (target === failing) throw new Error('接管到一半出错')
  return observe.call(this, target, options)
}

await import('../src/client.ts')
await wait()
const early = {
  接管时有焦点的: document.activeElement === at('有焦点的', '[role=combobox]'),
  接管到一半出错: [
    on(at('失败的', '[data-island]')),
    failing.tabIndex,
    failing.getAttribute('aria-hidden'),
  ],
}

const native = contract.querySelector('select')
const trigger = contract.querySelector('[role=combobox]')
const shown = () => trigger.textContent
const out: Record<string, unknown> = {
  ...early,
  接管: [contract, who, dialog].map(on),
  坏数据的没接管: on(broken),
  展开着的没接管: on(opened),
  原生的不进次序: [native.tabIndex, native.getAttribute('aria-hidden')],
  初始: shown(),
  名字取自标签: document.getElementById(trigger.getAttribute('aria-labelledby'))?.textContent,
}

const events: string[] = []
for (const type of ['input', 'change']) native.addEventListener(type, () => events.push(type))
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
press('Escape')
await wait()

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

/** 按钮自己打开的那一层：关掉的在模拟浏览器里可能还留着。 */
const popupOf = (opener: ReturnType<typeof at>) =>
  document.getElementById(opener.getAttribute('aria-controls'))

// 接管后：没动过、选了最后一项、重置，都和原生的一样；列表里的也一样。
for (const name of Object.keys(PAIRS)) {
  const [ours, raw] = formsOf(name)
  const answer = raw.querySelector('select')
  compare(name)
  const labels = [...answer.options]
    .filter((o: { hidden: boolean }) => !o.hidden)
    .map((o: { text: string }) => o.text)
  const opener = ours.querySelector('[role=combobox]')
  opener.focus()
  press('ArrowDown')
  await wait()
  const listed = [...popupOf(opener).querySelectorAll('[role=option]')]
  compared.ours[name]?.push(listed.map((o) => o.textContent))
  compared.raw[name]?.push(labels)
  if (listed.length > 0) {
    listed.at(-1).focus()
    await wait()
    press('Enter')
    answer.selectedIndex = answer.options.length - 1
  } else press('Escape')
  await wait()
  compare(name)
  ours.reset()
  raw.reset()
  await wait()
  compare(name)
}
for (const name of Object.keys(ACTIONS)) {
  const opener = at(name, 'button[aria-haspopup]')
  opener.click()
  await wait()
  const form = popupOf(opener).querySelector('form')
  actions.ours[name]?.push(submit(form, ''), submit(form, '原因'))
  actions.raw[name]?.push(...same(name))
  press('Escape')
  await wait()
}
at('填过的', 'summary').click()
out.填过又收起的 = [
  on(at('填过的', '[data-island]')),
  (submit(at('填过的', 'form')) as { entries: unknown }).entries,
]

// 选项跟着另一项变：列表里只有所选项目的人；提交的值跟着对，选的人进不了新项目就回到"不指定"。
const following = document.getElementById('跟着变')
const [project, person] = following.querySelectorAll('select')
const personBox = following.querySelectorAll('[role=combobox]')[1]
const now = () => [...new w.FormData(following).values(), personBox.textContent].join(' ')
const pick = async (select: { value: string; dispatchEvent(e: unknown): void }, value: string) => {
  select.value = value
  select.dispatchEvent(new w.Event('change', { bubbles: true }))
  await wait()
  return now()
}
const listed = async () => {
  personBox.focus()
  press('ArrowDown')
  await wait()
  const names = [...popupOf(personBox).querySelectorAll('[role=option]')].map((o) => o.textContent)
  press('Escape')
  await wait()
  return names.join(' ')
}
out.跟着变 = [now(), await listed(), await pick(project, 'b'), await listed()]
out.选的人进不了新项目 = [await pick(person, 'two'), await pick(project, 'a')]
following.reset()
await wait()
out.跟着变的重置 = now()

// 选中带记号的就展开；换回去不替人收起。
const kind = at('随选项展开', 'select')
const more = at('随选项展开', 'details')
const opens = [more.open]
for (const value of ['x', 'y', 'x']) {
  kind.value = value
  kind.dispatchEvent(new w.Event('change', { bubbles: true }))
  opens.push(more.open)
}
out.随选项展开 = opens

// 选了哪一项就显示哪一项的；换了项目选的退回没选，说明跟着收起。
const [where, way] = document.getElementById('随所选显示').querySelectorAll('select')
const notes = () =>
  [...document.querySelectorAll('#随所选显示 [data-slot=chosen]')]
    .filter((el) => el.hasAttribute('data-on'))
    .map((el) => el.textContent)
    .join(' ')
const shownWith = [[way.value, notes()]]
for (const [select, value] of [
  [way, 'week'],
  [where, 'b'],
  [way, 'plain'],
  [where, 'a'],
]) {
  select.value = value
  select.dispatchEvent(new w.Event('change', { bubbles: true }))
  await wait()
  shownWith.push([way.value, notes()])
}
out.随所选显示 = shownWith

// 复制：写进剪贴板的和页面上的一字不差；浏览器不让写时选中文字，请人自己复制。
const copied: string[] = []
const clipboard = (writeText: (text: string) => Promise<void>) =>
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
const copyAndRead = async () => {
  at('复制的', 'button').click()
  await wait()
  return at('复制的', '[role=status]').textContent
}
clipboard(async (text) => void copied.push(text))
out.复制 = [at('复制的', 'button').textContent, await copyAndRead(), ...copied]
clipboard(() => Promise.reject(new Error('不让写')))
out.复制不了 = [await copyAndRead(), w.getSelection().toString()]
out.下拉 = compared
out.确认 = actions
process.stdout.write(JSON.stringify(out))
process.exit(0)
