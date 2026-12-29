import { normWords } from './kb-words.ts'
import { readKbSnapshot } from './knowledge-read.ts'
import { kbEntryHref } from './page.tsx'
import type { PageError } from './task-shared.tsx'

/** `norms_unclear`：适用却带不上的规范，逐条写标题、怎么改，点标题去改。别的错误没有。 */
export async function normLinks(
  o: { home: string; today: string; hide: (text: string) => string },
  error: { code: string; details?: unknown },
): Promise<Pick<PageError, 'links'>> {
  if (error.code !== 'norms_unclear') return {}
  const { norms } = error.details as { norms: { id: string; problem: string }[] }
  const snap = await readKbSnapshot(o.home, o.today)
  const titles = new Map(
    snap.ok
      ? snap.entries.flatMap((e) => (e.tier === 'norm' ? [[e.id, e.header.title] as const] : []))
      : [],
  )
  return {
    links: norms.map(({ id, problem }) => ({
      href: kbEntryHref(id),
      title: o.hide(titles.get(id) ?? id),
      text: o.hide(normWords(problem)),
    })),
  }
}
