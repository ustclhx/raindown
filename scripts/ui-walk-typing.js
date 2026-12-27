/**
 * `ui-walk.ts --typing` 在 Ego Lite 里跑的一段：真的打字，边打边等新回话，看打了一半的字、光标、选中的文字、
 * 展开的卡片丢没丢；再把手机屏幕压矮（键盘弹出来的高度），看输入框还在不在眼前。前面拼上 `input`。
 */
/* global input, taskSpace */
const task = await taskSpace(`边打字边等回话 ${input.base} ${input.where}`)
const page = task.page('p1')
const { writeFile } = await import('node:fs/promises')
const findings = []
const say = (where, problem) => findings.push({ page: '对话', where, problem })
const shot = async (name) => {
  const { data } = await page.cdp('Page.captureScreenshot', { format: 'jpeg', quality: 80 })
  await writeFile(`${input.out}/typing-${name}.jpg`, Buffer.from(data, 'base64'))
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const type = async (text) => {
  for (const ch of text) {
    await page.cdp('Input.insertText', { text: ch })
    await sleep(60)
  }
}
/** 现在页面上是什么样。 */
const look = () => {
  const box = document.getElementById('composer')
  const list = document.querySelector('main')
  return {
    text: box.value,
    at: box.selectionStart,
    to: box.selectionEnd,
    focused: document.activeElement === box,
    picked: String(getSelection()),
    open: document.querySelectorAll('main details[open]').length,
    same: window.__box === box,
    arrived: list.textContent.split('这是新来的一句回话。').length - 1,
    polling: document.documentElement.hasAttribute('data-live-polling'),
  }
}
const until = async (what, ms = 20_000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await page.evaluate(what)) return true
    await sleep(200)
  }
  return false
}
const ask = (path) => page.evaluate((p) => fetch(p).then((r) => r.status), path)
const arrived = (n) =>
  `document.querySelector('main').textContent.split('这是新来的一句回话。').length - 1 >= ${n}`
/** 发一句给总管；整页会重新打开。 */
const send = async (text) => {
  await page.evaluate(() => document.getElementById('composer').focus())
  await type(text)
  await page.evaluate(() => document.getElementById('composer').form.requestSubmit())
  await sleep(1500)
}

try {
  {
    const { where, width } = input
    const phone = width < 768
    const height = phone ? 844 : 900
    await page.cdp('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: phone,
    })
    await page.goto(`${input.base}/ui/chats/${input.chat}`)
    await send(`${where}先问一句`)
    const before = await page.evaluate(look)
    if (!before.polling) say(where, '有人在等回话，页面却没有在看新回复')
    // 展开一张卡片里收着的一块，再去打字，光标停在中间。
    await page.evaluate(() => {
      document.querySelector('main [data-live-item] details:not([open]) > summary').click()
      window.__box = document.getElementById('composer')
      window.__box.focus()
    })
    await type('写到一半的话')
    await page.evaluate(() => window.__box.setSelectionRange(2, 4))
    const typed = await page.evaluate(look)
    await ask('/ui/walk-do/reply')
    if (!(await until(arrived(before.arrived + 1)))) say(where, '新回话没有自己出现')
    const after = await page.evaluate(look)
    if (!after.same) say(where, '输入框被换掉了')
    if (after.text !== '写到一半的话') say(where, `打了一半的字变成了“${after.text}”`)
    if (!after.focused) say(where, '光标不在输入框里了')
    if (after.at !== 2 || after.to !== 4)
      say(where, `选中的字从 2–4 变成了 ${after.at}–${after.to}`)
    if (after.open < typed.open) say(where, '展开的卡片被收起来了')
    await shot(`${phone ? 'phone' : 'desktop'}-after`)
    await sleep(6000)
    if (await page.evaluate(() => document.documentElement.hasAttribute('data-live-polling')))
      say(where, '没人在等了，还在看新回复')

    // 选中对话里的一句话，新回话来了还选着。
    await page.evaluate(() => {
      window.__box.value = ''
    })
    await send(`${where}再问一句`)
    const count = (await page.evaluate(look)).arrived
    await page.evaluate(() => {
      const p = [...document.querySelectorAll('main [data-live-item] p')].at(-1)
      const range = document.createRange()
      range.selectNodeContents(p)
      getSelection().removeAllRanges()
      getSelection().addRange(range)
    })
    const picked = (await page.evaluate(look)).picked
    await ask('/ui/walk-do/reply')
    if (!(await until(arrived(count + 1)))) say(where, '选着文字时，新回话没有出现')
    const kept = (await page.evaluate(look)).picked
    if (picked === '' || kept !== picked) say(where, `选中的文字丢了：“${picked}”→“${kept}”`)
    if (phone) {
      // 键盘弹出来时，能看见的只剩上半截。
      await page.cdp('Emulation.setDeviceMetricsOverride', {
        width,
        height: 844 - 336,
        deviceScaleFactor: 1,
        mobile: true,
      })
      await page.evaluate(() => {
        const box = document.getElementById('composer')
        box.focus()
        box.scrollIntoView({ block: 'nearest' })
      })
      await sleep(300)
      const hidden = await page.evaluate(() => {
        const form = document.getElementById('composer').form
        const send = [...form.querySelectorAll('button')].at(-1)
        return [
          [document.getElementById('composer'), '输入框'],
          [send, '发送'],
        ]
          .filter(([el]) => {
            const b = el.getBoundingClientRect()
            return (
              !el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)) ||
              b.top < 0 ||
              b.bottom > innerHeight
            )
          })
          .map(([, name]) => name)
      })
      if (hidden.length > 0) say(where, `键盘弹出来时看不全：${hidden.join('、')}`)
      await shot('phone-keyboard')
    }
  }
} finally {
  await task.finish({ keep: [] })
}
console.log(`WALK:${JSON.stringify(findings)}`)
