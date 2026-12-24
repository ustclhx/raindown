/** 现在这一问的序号：最近一条 `task.blocked`。回答必须带上它；从没提过问时给 1（只用来测别的拒绝原因）。 */
export const askedSeq = (events: readonly { type: string; seq: number }[]): number =>
  events.findLast((e) => e.type === 'task.blocked')?.seq ?? 1
