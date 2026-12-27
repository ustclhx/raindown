// "全部提醒"页面（/ui/inbox，add-m1-inbox 6.1，design D5）：接过每条提醒的表单，提交到同一个地址
// （/ui/items/:id/act），页面不离开；做完重新取 /ui/items 片段，定时也取。没有脚本时表单照常提交。
// 只用 textContent 写入文字；片段由服务端渲染并已转义。样子由 data-busy、data-done、data-error 决定。
;(() => {
  const board = document.getElementById('board')
  if (!board) return
  const sync = document.getElementById('sync')
  const refreshButton = document.getElementById('refresh')
  const expiredNote = document.getElementById('expired')

  const DONE = { reply: '已回复', dismiss: '已收起' }
  const AUTO_REFRESH_MS = 30_000

  let inflight = 0
  let refreshQueued = false
  let refreshTimer = 0
  let refreshing = false
  /** 登录失效了：不再自动刷新，等重新登录后再提交或点刷新成功。 */
  let expired = false

  const setSync = (text) => {
    if (sync) sync.textContent = text
  }
  const itemOf = (el) => el.closest('article[data-id]')
  const draftOf = (item) => item.querySelector('textarea[name="text"]')

  function setBusy(item, busy) {
    item.toggleAttribute('data-busy', busy)
    for (const b of item.querySelectorAll('button')) b.disabled = busy
  }

  function setProgress(item, text, kind) {
    const line = item.querySelector('[data-progress]')
    for (const el of [item, line]) {
      el?.toggleAttribute('data-error', kind === 'error')
      el?.toggleAttribute('data-done', kind === 'done')
    }
    if (line) line.textContent = text
  }

  /** 正在输入回复时不打断：刷新推迟到焦点离开输入框。 */
  const typing = () => {
    const el = document.activeElement
    return Boolean(el && el.tagName === 'TEXTAREA' && board.contains(el))
  }

  const drafting = () =>
    [...board.querySelectorAll('textarea[name="text"]')].some((el) => el.value.trim() !== '')

  function setExpired(on) {
    expired = on
    if (expiredNote) expiredNote.hidden = !on
    if (!on) return
    window.clearTimeout(refreshTimer)
    setSync('')
  }

  function scheduleRefresh(delay) {
    window.clearTimeout(refreshTimer)
    if (expired) return
    refreshTimer = window.setTimeout(() => {
      void refresh()
    }, delay)
  }

  /** 换成新片段；没变的提醒里有草稿、出错说明或展开着内容的，留着原来的。变了的，草稿抄过去。 */
  function reconcile(markup) {
    const template = document.createElement('template')
    template.innerHTML = markup
    const next = template.content
    for (const fresh of next.querySelectorAll('article[data-id]')) {
      const old = board.querySelector(`article[data-id="${CSS.escape(fresh.dataset.id)}"]`)
      if (!old || old.hasAttribute('data-done')) continue
      const draft = draftOf(old)?.value
      if (
        old.dataset.state === fresh.dataset.state &&
        old.dataset.updated === fresh.dataset.updated
      ) {
        if (
          draft ||
          old.hasAttribute('data-error') ||
          old.hasAttribute('data-busy') ||
          old.querySelector('details[open]')
        )
          fresh.replaceWith(old)
        continue
      }
      const area = draftOf(fresh)
      if (!draft || !area) continue
      area.value = draft
      const fold = area.closest('details')
      if (fold) fold.open = true
    }
    board.replaceChildren(next)
    const urgent = Number(board.querySelector('[data-urgent]')?.dataset.urgent ?? 0)
    document.title = `${urgent > 0 ? `(${urgent}) ` : ''}全部提醒 · Raindown`
  }

  async function refresh() {
    if (inflight > 0 || refreshing || typing()) {
      refreshQueued = true
      return
    }
    refreshing = true
    refreshQueued = false
    try {
      const res = await fetch('/ui/items', {
        credentials: 'same-origin',
        headers: { Accept: 'text/html' },
        cache: 'no-store',
      })
      if (res.status === 401) {
        // 有没发出去的字、没说完的操作：留在这一页；什么都没有才换成登录页。
        if (expired || inflight > 0 || typing() || drafting()) setExpired(true)
        else window.location.reload()
        return
      }
      if (!res.ok) throw new Error(String(res.status))
      setExpired(false)
      const markup = await res.text()
      // 取的时候又开始打字或又点了操作：这一份不用，等空下来再取。
      if (inflight > 0 || typing()) {
        refreshQueued = true
        return
      }
      reconcile(markup)
      const t = new Date()
      setSync(
        `已更新 ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`,
      )
    } catch {
      setSync('没刷新成功，稍后会再试')
    } finally {
      refreshing = false
      if (refreshQueued && !typing()) scheduleRefresh(300)
    }
  }

  async function act(item, url, action, text) {
    setBusy(item, true)
    setProgress(item, '正在提交…')
    inflight++
    try {
      const res = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ action, ...(text ? { text } : {}) }),
      })
      setExpired(res.status === 401)
      const doc = await res.json().catch(() => null)
      if (res.ok && doc?.ok) {
        setProgress(item, DONE[action], 'done')
      } else {
        setProgress(item, doc?.error?.message || `没有生效（${res.status}），请再试一次`, 'error')
        // 别处已经处理过了：刷新后这一条会消失，不留着。
        if (doc?.error?.code === 'item_closed') item.setAttribute('data-done', '')
      }
    } catch {
      setProgress(item, '没有连上 Raindown，不能确定有没有生效。连上后会刷新成最新的状态', 'error')
    } finally {
      setBusy(item, false)
      inflight--
      // 合并连续操作：最后一个请求结束后再刷新。
      scheduleRefresh(500)
    }
  }

  board.addEventListener('submit', (event) => {
    const item = itemOf(event.target)
    if (!item) return
    event.preventDefault()
    if (item.hasAttribute('data-busy')) return
    const fields = new FormData(event.target, event.submitter)
    const action = fields.get('action')
    const text = String(fields.get('text') ?? '').trim()
    if (action === 'reply' && !text) {
      setProgress(item, '回复是空的，写好再发送', 'error')
      draftOf(item)?.focus()
      return
    }
    if (typing()) document.activeElement.blur()
    // 表单里有叫 action 的字段，不能用 form.action 取地址。
    void act(item, event.target.getAttribute('action'), action, text)
  })

  board.addEventListener('keydown', (event) => {
    if (!(event.target instanceof HTMLTextAreaElement)) return
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      event.target.form?.requestSubmit()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      const fold = event.target.closest('details')
      event.target.blur()
      if (fold) fold.open = false
    }
  })

  board.addEventListener('focusout', () => {
    if (refreshQueued) scheduleRefresh(200)
  })

  refreshButton?.addEventListener('click', (event) => {
    event.preventDefault()
    void refresh()
  })

  window.setInterval(() => {
    if (!expired && document.visibilityState === 'visible') void refresh()
  }, AUTO_REFRESH_MS)
  document.addEventListener('visibilitychange', () => {
    if (!expired && document.visibilityState === 'visible') void refresh()
  })
})()

// 决策表单的成效目标：改观察天数，最早可选的判定日跟着变（下一次算日报的日期 + 1 + 观察天数）。
// 判定日还是新建页预填的那个时一起换；手填过的、修改已有决策时的不动。
;(() => {
  const fields = document.querySelector('fieldset[data-next-batch]')
  const days = document.getElementById('kb-m_observe_days')
  const judge = document.getElementById('kb-judge_on')
  const earliest = fields?.querySelector('[data-earliest]')
  if (!fields || !days || !judge || !earliest) return
  let prefilled = fields.dataset.mode === 'new' && judge.value === earliest.dataset.earliest
  const sync = () => {
    const n = Number(days.value)
    if (!Number.isInteger(n) || n < 1 || n > 90) return
    const [y, m, d] = fields.dataset.nextBatch.split('-').map(Number)
    const date = new Date(Date.UTC(y, m - 1, d + 1 + n))
    earliest.dataset.earliest = date.toISOString().slice(0, 10)
    earliest.textContent = `${date.getUTCMonth() + 1} 月 ${date.getUTCDate()} 日`
    if (prefilled) judge.value = earliest.dataset.earliest
  }
  judge.addEventListener('input', () => {
    prefilled = false
  })
  days.addEventListener('input', sync)
  sync()
})()

// 批准接入：点了以后要等一会儿才有回应。这段时间再点一次，浏览器会丢掉第一次的回应，bot 就接不上了，
// 所以挡住再次提交，按钮写"正在批准"；这一页上的"拒绝"也一起挡住。从别的页退回来时恢复。
;(() => {
  const form = document.querySelector('form[data-busy-text]')
  if (!form) return
  const buttons = () => [...document.querySelectorAll('main button[type="submit"]')]
  let sent = null
  document.addEventListener('submit', (event) => {
    if (sent) {
      event.preventDefault()
      return
    }
    if (event.target !== form) return
    const main = buttons().find((b) => b.form === form)
    sent = { main, label: main?.textContent ?? '' }
    if (main) main.textContent = form.dataset.busyText
    for (const b of buttons()) b.disabled = true
  })
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted || !sent) return
    if (sent.main) sent.main.textContent = sent.label
    for (const b of buttons()) b.disabled = false
    sent = null
  })
})()

// 工作流的运行页：没跑完时每 15 秒刷新整页，浏览器会停在原来的位置。正在填、填过还没交、选着字、开着弹窗、
// 展开着在看、刚交了在等回应的时候不刷；从别的页退回来时恢复。没有脚本时自己刷新。
;(() => {
  if (!document.querySelector('[data-refresh]')) return
  const REFRESH_MS = 15_000
  const folded = new Set(document.querySelectorAll('main details:not([open])'))
  const changed = (el) => {
    if (el.type === 'hidden') return false
    if (el.type === 'checkbox' || el.type === 'radio') return el.checked !== el.defaultChecked
    if (el.tagName !== 'SELECT') return el.value !== el.defaultValue
    const first = [...el.options].findIndex((o) => o.defaultSelected)
    return el.selectedIndex !== Math.max(0, first)
  }
  let sent = false
  document.addEventListener('submit', (event) => {
    if (!event.defaultPrevented) sent = true
  })
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) sent = false
  })
  const busy = () =>
    sent ||
    window.getSelection()?.isCollapsed === false ||
    Boolean(document.activeElement?.matches('input, textarea, select')) ||
    document.querySelector('[role="alertdialog"], [role="listbox"]') !== null ||
    [...document.querySelectorAll('main details[open]')].some((d) => folded.has(d)) ||
    [...document.querySelectorAll('main :is(input, textarea, select)')].some(changed)
  window.setInterval(() => {
    if (document.visibilityState === 'visible' && !busy()) window.location.reload()
  }, REFRESH_MS)
})()
