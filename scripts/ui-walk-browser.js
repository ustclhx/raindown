/**
 * 走查里在 Ego Lite 那边跑的一段（见 ui-walk.ts）：整段文字交给 `ego-browser nodejs`，前面拼上 `input`。
 * 不能引用仓库里的东西；`page.evaluate` 里的函数在网页里跑。
 */
/* global input, taskSpace */
/** 在网页里查一遍，返回问题。配色由外面设好。 */
const check = ({ phone, name }) => {
  const out = []
  const root = document.documentElement
  // 浏览器插件的浮标挂在 body 外面，会压住页面上的按钮，也会拍进截图。
  for (const el of root.children)
    if (el !== document.head && el !== document.body)
      el.style.setProperty('display', 'none', 'important')
  if (root.scrollWidth > root.clientWidth) {
    const wide = [...document.querySelectorAll('main *')].find(
      (el) => el.getBoundingClientRect().right > root.clientWidth + 1,
    )
    out.push(
      `整页能左右滚动，多出 ${root.scrollWidth - root.clientWidth} 像素${wide ? `，从 <${wide.tagName.toLowerCase()} class="${wide.className}"> 开始` : ''}`,
    )
  }
  const h1 = [...document.querySelectorAll('h1')].filter((el) => el.checkVisibility()).length
  if (h1 !== 1) out.push(`看得见的一级标题有 ${h1} 个，应当是 1 个`)
  if (matchMedia('(pointer: coarse)').matches) {
    const small = new Set()
    for (const el of document.querySelectorAll(
      'a, button, input, select, textarea, summary, [role=button], [role=combobox]',
    )) {
      if (
        el.closest('.sr-only, [inert]') ||
        el.disabled ||
        !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
      )
        continue
      // 句子里的链接不用 44 像素。
      if (getComputedStyle(el).display === 'inline') continue
      // 勾选、单选连同它的文字一起点。
      const target = el.closest('label') ?? el
      target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
      const box = target.getBoundingClientRect()
      if (box.height === 0) continue
      // 从正中往四边一个像素一个像素地试，点上去真的是它才算：被裁掉的、被别的盖住的都不算。
      const x = box.x + box.width / 2
      const y = box.y + box.height / 2
      const hits = (dx, dy) => target.contains(document.elementFromPoint(x + dx, y + dy))
      const reach = (dx, dy) => {
        let n = 0
        while (n < 44 && hits(dx * (n + 0.5), dy * (n + 0.5))) n++
        return n
      }
      const wide = reach(-1, 0) + reach(1, 0)
      const tall = reach(0, -1) + reach(0, 1)
      if (wide < 43 || tall < 43)
        small.add(
          `${(el.getAttribute('aria-label') ?? el.textContent ?? el.tagName).trim().slice(0, 20)}（宽 ${Math.min(wide, 44)}、高 ${Math.min(tall, 44)}）`,
        )
    }
    if (small.size > 0)
      out.push(`点得到的范围不到 44 像素见方：${[...small].slice(0, 8).join('、')}`)
  }
  const bar = [...document.querySelectorAll('body nav')].find(
    (el) => getComputedStyle(el).position === 'fixed' && el.checkVisibility(),
  )
  if (phone && !name.startsWith('login') && !bar) out.push('手机上没有底部栏')
  if (bar) {
    scrollTo(0, root.scrollHeight)
    const last = document.querySelector('main')?.getBoundingClientRect().bottom ?? 0
    if (last > bar.getBoundingClientRect().top + 1) out.push('滚到底时正文还被底部栏遮着')
  }
  scrollTo(0, 0)
  // 地址带锚点的停在那一块，截图才拍得到。
  if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView()
  return out
}

const task = await taskSpace(`网页走查 ${input.base} ${input.widths.join('、')}`)
const page = task.page('p1')
const { writeFile } = await import('node:fs/promises')
const findings = []
try {
  // 报错、没加载到的文件、被内容安全策略拦下的东西都记下来。
  await page.cdp('Page.enable')
  await page.cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.__walk = [];
      const say = (x) => window.__walk.push(String(x).slice(0, 300));
      const error = console.error; console.error = (...a) => { say(a.join(' ')); error(...a) };
      addEventListener('error', (e) => say(e.message || '没加载到 ' + (e.target.src || e.target.href)), true);
      addEventListener('unhandledrejection', (e) => say(e.reason));
      document.addEventListener('securitypolicyviolation', (e) => say('被内容安全策略拦下：' + e.violatedDirective + ' ' + e.blockedURI));`,
  })
  for (const width of input.widths) {
    const phone = width < 768
    const height = phone ? 844 : width < 1024 ? 1024 : 900
    await page.cdp('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: phone,
    })
    await page.cdp('Emulation.setTouchEmulationEnabled', {
      enabled: width < 1024,
      maxTouchPoints: 1,
    })
    for (const stop of input.stops) {
      await page.goto(stop.url)
      /** 问题 → 在哪几种配色下出现。 */
      const seen = new Map()
      for (const scheme of input.schemes) {
        await page.cdp('Emulation.setEmulatedMedia', {
          features: [
            { name: 'prefers-color-scheme', value: scheme },
            // 不等过渡动画，量到、截到的就是最后的样子。
            { name: 'prefers-reduced-motion', value: 'reduce' },
          ],
        })
        const found = await page.evaluate(check, { phone, name: stop.name })
        const { data } = await page.cdp('Page.captureScreenshot', {
          format: 'jpeg',
          quality: 80,
          captureBeyondViewport: false,
        })
        await writeFile(
          `${input.out}/${stop.name}-${width}-${scheme}.jpg`,
          Buffer.from(data, 'base64'),
        )
        // 最后才收报错：检查和截图期间才冒出来的也算。
        const errors = await page.evaluate(() => window.__walk.splice(0))
        for (const problem of [...found, ...errors.map((e) => `控制台报错：${e}`)])
          seen.set(problem, [...(seen.get(problem) ?? []), scheme])
      }
      for (const [problem, schemes] of seen) {
        const where = schemes.map((s) => (s === 'dark' ? '深色' : '浅色')).join('、')
        findings.push({ page: stop.name, where: `${width}，${where}`, problem })
      }
    }
  }
} finally {
  await task.finish({ keep: [] })
}
console.log(`WALK:${JSON.stringify(findings)}`)
