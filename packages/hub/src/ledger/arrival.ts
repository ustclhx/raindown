/**
 * bot 的请求到没到期，按到达的时刻判（add-conversation D2），对话和任务同一种记法：事件自己的时间是写下的那一刻，
 * 到达的另记 `arrived_at`，没写就是写下那一刻。写入和重放都从这里读。
 */
type Arrived = { arrived_at?: string | undefined }

export const arrivalOf = (p: Arrived, ts: string): number => Date.parse(p.arrived_at ?? ts)

/** 到达的时刻写得不对时的说明；对的为 null。 */
export const arrivalProblem = (p: Arrived, ts: string): string | null =>
  arrivalOf(p, ts) > Date.parse(ts) ? '到达的时刻不能在写下之后' : null
