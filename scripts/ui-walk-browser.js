/**
 * 走查里在 Ego Lite 那边跑的一段（见 ui-walk.ts）：整段文字交给 `ego-browser nodejs`，前面拼上 `input`。
 * 不能引用仓库里的东西；`page.evaluate` 里的函数在网页里跑。
 */
/* global input, taskSpace */
const task = await taskSpace(`网页走查 ${input.base}`)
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
      await page.goto(input.base + stop.url)
      const found = await page.evaluate(
        ({ phone: onPhone, name }) => {
          const out = [...window.__walk.map((e) => `控制台报错：${e}`)]
          const root = document.documentElement
          if (root.scrollWidth > root.clientWidth) {
            const wide = [...document.querySelectorAll('main *')].find(
              (el) => el.getBoundingClientRect().right > root.clientWidth + 1,
            )
            out.push(
              `整页能左右滚动，多出 ${root.scrollWidth - root.clientWidth} 像素${wide ? `，从 <${wide.tagName.toLowerCase()} class="${wide.className}"> 开始` : ''}`,
            )
          }
          const h1 = [...document.querySelectorAll('h1')].filter((el) =>
            el.checkVisibility(),
          ).length
          if (h1 !== 1) out.push(`看得见的一级标题有 ${h1} 个，应当是 1 个`)
          if (matchMedia('(pointer: coarse)').matches) {
            const small = new Set()
            for (const el of document.querySelectorAll(
              'a, button, input, select, textarea, summary, [role=button], [role=combobox]',
            )) {
              if (
                el.closest('[data-legacy], .sr-only, [inert]') ||
                !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
              )
                continue
              // 句子里的链接不用 44 像素。
              if (getComputedStyle(el).display === 'inline') continue
              // 勾选、单选连同它的文字一起点。
              const box = (el.closest('label') ?? el).getBoundingClientRect()
              const more = ['::before', '::after']
                .map((p) => getComputedStyle(el, p))
                .filter((s) => s.content !== 'none' && s.position === 'absolute')
              const tall = Math.max(
                box.height,
                ...more.map((s) => Number.parseFloat(s.height) || 0),
              )
              if (box.height > 0 && tall < 43.5)
                small.add(
                  `${(el.getAttribute('aria-label') ?? el.textContent ?? el.tagName).trim().slice(0, 20)}（${Math.round(tall)}）`,
                )
            }
            if (small.size > 0)
              out.push(`点击区域矮于 44 像素：${[...small].slice(0, 8).join('、')}`)
          }
          const bar = [...document.querySelectorAll('body nav')].find(
            (el) => getComputedStyle(el).position === 'fixed' && el.checkVisibility(),
          )
          if (onPhone && name !== 'login' && !bar) out.push('手机上没有底部栏')
          if (bar) {
            scrollTo(0, root.scrollHeight)
            const last = document.querySelector('main')?.getBoundingClientRect().bottom ?? 0
            if (last > bar.getBoundingClientRect().top + 1) out.push('滚到底时正文还被底部栏遮着')
            scrollTo(0, 0)
          }
          return out
        },
        { phone, name: stop.name },
      )
      for (const problem of found) findings.push({ page: stop.name, where: `${width}`, problem })
      for (const scheme of input.schemes) {
        await page.cdp('Emulation.setEmulatedMedia', {
          features: [
            { name: 'prefers-color-scheme', value: scheme },
            // 不等过渡动画，截到的就是最后的样子。
            { name: 'prefers-reduced-motion', value: 'reduce' },
          ],
        })
        const { data } = await page.cdp('Page.captureScreenshot', {
          format: 'jpeg',
          quality: 80,
          captureBeyondViewport: false,
        })
        await writeFile(
          `${input.out}/${stop.name}-${width}-${scheme}.jpg`,
          Buffer.from(data, 'base64'),
        )
      }
    }
  }
} finally {
  await task.finish({ keep: [] })
}
console.log(`WALK:${JSON.stringify(findings)}`)
