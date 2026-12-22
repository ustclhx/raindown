/**
 * 交付约定在网页上的叫法：只写中文标题；同一份列表里有两份标题相同时，才在后面带名字区分。
 * 不显示版本串（建议页、新建任务页、任务页共用）。
 */
export function deliverableLabels(
  list: readonly { name: string; title: string }[],
): Map<string, string> {
  const count = new Map<string, number>()
  for (const d of list) count.set(d.title, (count.get(d.title) ?? 0) + 1)
  return new Map(
    list.map((d) => [d.name, (count.get(d.title) ?? 0) > 1 ? `${d.title}（${d.name}）` : d.title]),
  )
}
