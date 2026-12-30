import {
  FLOW_NAME_MAX,
  type KnowledgeSnapshot,
  type KnowledgeSnapshots,
  shownLine,
} from '@raindown/core'

/**
 * 做法页的标题：没开成、和预期不同这些写给本人看的提醒里用，和运行里固定的名字是同一个。页写坏了、岗位空着也读得到；
 * 知识库此刻读不到的用上次见过的。
 */
export interface PageTitles {
  /** 见到一份新的快照。 */
  see(snap: KnowledgeSnapshot): void
  /** 见过的标题；从没读到过是 undefined，由写的一方退回文件名。 */
  of(page: string): string | undefined
  /** 按此刻的知识库读一遍再给。 */
  fresh(): Promise<(page: string) => string | undefined>
}

export function pageTitles(knowledge: KnowledgeSnapshots): PageTitles {
  const seen = new Map<string, string>()
  let last: KnowledgeSnapshot | null = null
  function see(snap: KnowledgeSnapshot) {
    if (snap.state !== 'ok' || snap === last) return
    last = snap
    for (const [page, { run, pin }] of snap.skills) {
      // 先遮密钥再截短，截断的地方不会露出半截。
      const title = shownLine(pin?.description ?? run?.graph?.name ?? '', FLOW_NAME_MAX)
      if (title !== '') seen.set(page, title)
    }
  }
  const of = (page: string) => seen.get(page)
  return {
    see,
    of,
    async fresh() {
      see(await knowledge.take())
      return of
    },
  }
}
