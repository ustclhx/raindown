/**
 * 交一张表单时，把同一页别的表单里写了、还没交的字一起带上：整页重新出的时候，服务端才填得回去。
 * 把原来有的清空也是改：表单里的 `data-was` 写着原来是什么，也带上，服务端才看得出来。
 * 只在交给 `data-carry` 写的那个地址下面时带，不发到别处。没有脚本时带不了，由页面写明先复制。
 */

/** 一起带上的那一项叫什么；服务端按 `[{ form, fields }]` 读。 */
export const DRAFTS_FIELD = '_drafts'

interface Control {
  name: string
  value: string
}
interface Form {
  action: string
  dataset: { keep?: string }
  querySelectorAll(selector: string): Iterable<Control>
}
declare const document: {
  querySelector(selector: string): { dataset: { carry?: string } } | null
  querySelectorAll(selector: 'form[data-keep]'): Iterable<Form>
  querySelectorAll(selector: '[data-undelivered]'): Iterable<{ textContent: string | null }>
  addEventListener(
    type: 'formdata',
    listener: (e: { target: unknown; formData: FormData }) => void,
  ): void
}
declare const location: { href: string }

export function keepDrafts() {
  document.addEventListener('formdata', (e) => {
    const form = e.target as Form & { getAttribute(name: string): string | null }
    const within = document.querySelector('[data-carry]')?.dataset.carry
    const to = new URL(form.getAttribute('action') ?? '', location.href).pathname
    if (within === undefined || !to.startsWith(`${within}/`)) return
    const drafts: { form: string; fields: Record<string, string> }[] = []
    for (const other of document.querySelectorAll('form[data-keep]')) {
      if (other === form) continue
      const fields: Record<string, string> = {}
      for (const c of other.querySelectorAll('textarea[name], select[name], input[data-was]'))
        fields[c.name] = c.value
      if (Object.values(fields).some((v) => v !== ''))
        drafts.push({ form: other.dataset.keep ?? '', fields })
    }
    // 上次就没送达、还留在页首的那几份。
    for (const lost of document.querySelectorAll('[data-undelivered]'))
      drafts.push({ form: 'lost', fields: { text: lost.textContent ?? '' } })
    if (drafts.length > 0) e.formData.set(DRAFTS_FIELD, JSON.stringify(drafts))
  })
}
