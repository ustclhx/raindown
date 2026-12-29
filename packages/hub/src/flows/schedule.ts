/** 自己开始的一页此刻怎样（add-playbook-flows F5）。都是现算的，只给使用者本人的页面。 */
export interface EveryState {
  /** 下次的计划时刻；没登记上为 null。 */
  next: string | null
  /** 没登记上的原因，给人看的一句。 */
  unregistered: string | null
  /** 最近一次计划时刻怎样了；`planned` 是这台电脑的本地时间，到分钟。还没到过第一次是 null。 */
  last:
    | null
    | { planned: string; state: 'started'; run_id: string }
    /** `id` 是 `miss-<事件序号>`，和总入口按编号读的是同一个。 */
    | { planned: string; state: 'missed'; why: string; id: string }
    /** 时刻过了却没有记录：开没开说不准，不能写成正常。 */
    | { planned: string; state: 'unknown' }
}

export interface FlowSchedule {
  /** 项目没打开这一页、或者这一页没写什么时候开始的，是 null。同步返回，用的是最近一次核对的结果。 */
  everyState(workspace: string, page: string): EveryState | null
  /**
   * 立即核对一次：改了岗位、开关或做法页以后由写入的一方调用并等它，之后 `everyState` 就是新的。手改的由 30 秒清扫核对。
   */
  sync(): Promise<void>
}
