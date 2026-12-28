import type { FlowProblem } from '@raindown/core'

/**
 * 定义里有没有密钥（add-flows D1）：整份的每一处文字都查，键也算，保存和开跑同一个判断。还没核过写法的也能查：
 * 有密钥就只说这一件，别的问题里可能引了原文。报错只写是哪一项。
 */

/** 文件里的写法 → 使用者看得懂的叫法。 */
const LABELS: Readonly<Record<string, string>> = {
  id: '标识',
  name: '名字',
  use_when: '什么时候用',
  places: '位置',
  who: '人选',
  backup: '候补',
  by: '由谁做',
  goal: '要做什么',
  gives: '要交什么',
  after: '接在哪几步后面',
  not_by: '不能和谁是同一个 bot',
  other_model: '不能和谁是同一个模型',
  when: '什么时候才做',
  back: '什么时候退回',
  shows: '给使用者看哪一项',
}

export function secretProblems(def: unknown, secret: (text: string) => boolean): FlowProblem[] {
  const found = new Map<string, FlowProblem>()
  const add = (path: readonly string[]) => {
    const step = path[0] === 'steps' && path[1] !== undefined ? `“${path[1]}”这一步的` : ''
    const what = path.findLast((p) => Object.hasOwn(LABELS, p) && LABELS[p])
    const label = what === undefined ? '' : `「${LABELS[what]}」`
    const at = path.join('.')
    found.set(at, {
      at,
      code: 'format',
      message: `${step === '' && label === '' ? '这份工作流' : `${step}${label}`}里像是有密钥，去掉再来`,
    })
  }
  const walk = (value: unknown, path: readonly string[]): void => {
    if (typeof value === 'string') {
      if (secret(value)) add(path)
    } else if (Array.isArray(value)) {
      value.forEach((x, i) => {
        // 步骤写它的标识；标识本身就像密钥的写第几个。
        const id = path.length === 1 && path[0] === 'steps' ? (x as { id?: unknown } | null)?.id : 0
        const name = typeof id === 'string' && id !== '' && !secret(id) ? id : String(i + 1)
        walk(x, id === 0 ? path : [...path, name])
      })
    } else if (value !== null && typeof value === 'object') {
      for (const [key, x] of Object.entries(value)) {
        const bad = secret(key)
        if (bad) add(path)
        walk(x, bad ? path : [...path, key])
      }
    }
  }
  walk(def, [])
  return [...found.values()]
}
