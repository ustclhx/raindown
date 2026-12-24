import type { BotRestoreFile } from './types.ts'

// 用单字节字符串做分行和比较，只有预览文字按 UTF-8 解码。
function split(bytes: Buffer) {
  const rows = bytes.toString('latin1').split('\n')
  if (rows.at(-1) === '') rows.pop()
  return rows
}
const content = (row: string) => (row.endsWith('\r') ? row.slice(0, -1) : row)

function plan(now: string[], old: string[]) {
  const positions = new Map<string, number[]>()
  now.forEach((row, i) => {
    const text = content(row)
    const found = positions.get(text)
    if (found) found.push(i + 1)
    else positions.set(text, [i + 1])
  })
  const occurrences = new Map<string, number>()
  const lines: BotRestoreFile['lines'] = []
  let after: number | null = null
  old.forEach((row, i) => {
    const text = content(row)
    if (!text) return
    const found = positions.get(text)
    if (found) {
      const index = occurrences.get(text) ?? 0
      occurrences.set(text, index + 1)
      after = found[Math.min(index, found.length - 1)] as number
    } else lines.push({ line: i + 1, text: Buffer.from(text, 'latin1').toString(), after })
  })
  return lines
}

export function planLines(current: Buffer, old: Buffer): BotRestoreFile['lines'] {
  return plan(split(current), split(old))
}

export function addLines(current: Buffer, old: Buffer, lines: readonly number[]): Buffer {
  const now = split(current),
    past = split(old)
  const selected = new Set(lines)
  const additions = new Map<number, string[]>()
  for (const { line, after } of plan(now, past)) {
    if (!selected.has(line)) continue
    const position = after ?? now.length
    const group = additions.get(position) ?? []
    group.push(content(past[line - 1] as string))
    additions.set(position, group)
  }
  if (!additions.size) return current
  const first = current.indexOf(10)
  const newline = first > 0 && current[first - 1] === 13 ? '\r\n' : '\n'
  const trailing = current.at(-1) === 10
  const result: string[] = []
  for (let i = 0; i <= now.length; i++) {
    const group = additions.get(i)
    if (i > 0) {
      result.push(now[i - 1] as string)
      if (i < now.length || trailing) result.push('\n')
      else if (group) result.push(newline)
    }
    if (group) {
      result.push(group.join(newline))
      if (i < now.length || trailing) result.push(newline)
    }
  }
  return Buffer.from(result.join(''), 'latin1')
}
