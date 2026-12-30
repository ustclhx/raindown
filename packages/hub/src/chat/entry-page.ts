import {
  fail,
  isBuiltinDeliverable,
  type KnowledgeSnapshot,
  ok,
  type PinnedPlaybook,
  playbookOf,
  type Result,
  type WorkspaceEntry,
} from '@raindown/core'

/** 总入口派出的活按哪一页做法（add-playbook-flows F10）。用不了的不换成自带的，说明写给人看，页面直接显示。 */

const unusable = (message: string): Result<never> => fail('failure', 'invalid_arguments', message)

/** 设置里写的是哪一页；null 是自带的通用约定。升级前写的约定名只认自带的。 */
export function writtenPage(s: WorkspaceEntry): Result<string | null> {
  if (s.deliverable !== undefined && s.playbook !== undefined)
    return unusable('总入口同时写了交付约定和做法，不知道按哪个派活，请到项目页重新选一页做法')
  if (s.deliverable !== undefined && !isBuiltinDeliverable(s.deliverable))
    return unusable(`总入口原来用的交付约定 ${s.deliverable} 没有了，请到项目页选一页做法`)
  return ok(s.playbook ?? null)
}

/** 取出那一页；只有开普通任务的能用。暂时读不到知识库的是可重试的。 */
export function pageForEntry(
  snap: KnowledgeSnapshot,
  name: string,
  workspace: string,
): Result<PinnedPlaybook> {
  if (snap.state === 'ok' && !snap.skills.has(name))
    return unusable(`总入口选的做法 ${name} 不在了，请到项目页换一页`)
  const page = playbookOf(snap, name, workspace)
  if (!page.ok)
    return page.error.kind === 'retryable'
      ? page
      : unusable(`总入口选的做法用不了：${page.error.message}`)
  return page.data.opens === 'task'
    ? ok(page.data)
    : unusable(`总入口选的做法 ${name} 会开成一次运行，派不了单件的活，请到项目页换一页`)
}
