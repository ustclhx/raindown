/**
 * 网页上出错提示的中文说明：按错误码换成"发生了什么、接下来做什么"的句子，集中在这一张表里。
 * 查不到的错误码沿用服务返回的说明。说明里不出现文件路径、英文状态名和命令行用法。
 */

interface ErrorLike {
  code: string
  message: string
  details?: unknown
}

const STATE_CHANGED = '任务的状态已经变了，现在不能做这个操作。请看下面的最新状态。'

const BY_CODE: Record<string, (e: ErrorLike) => string> = {
  unknown_deliverable: () => '所选的交付约定已经不能用了，请重新选择后再创建。',
  invalid_deliverable: () => '所选的交付约定写得有问题，暂时不能用。请换一个，或先改好约定文件。',
  submission_rejected: (e) => {
    const n = (e.details as { problems?: unknown[] } | undefined)?.problems?.length
    return n ? `结果单有 ${n} 个问题，还没有提交。请按下面的红字改好后再提交。` : e.message
  },
  stale_submission: () => '这份结果单已经不是当前待验收的那份了，请先看下面最新的结果单再操作。',
  not_verifying: () => STATE_CHANGED,
  not_claimable: () => STATE_CHANGED,
  not_running: () => STATE_CHANGED,
  not_blocked: () => STATE_CHANGED,
  claim_inactive: () => STATE_CHANGED,
  claim_not_found: () => STATE_CHANGED,
  invalid_transition: () => STATE_CHANGED,
  already_claimed: () => '这张任务已经被别人领取了。',
  parent_not_found: () => '填的上级任务不存在，请核对任务编号，或者留空。',
  origin_denied: () => '为了安全，这次操作没有生效。请回到页面刷新后再试。',
}

/** 返回中文说明；这个错误码没有登记时返回 null，由调用方沿用服务返回的说明。 */
export function friendlyMessage(e: ErrorLike): string | null {
  if (e.code === 'workspace_mismatch') {
    const field = (e.details as { field?: string } | undefined)?.field
    return field === 'parent'
      ? '填的上级任务属于另一个项目，请改填同项目的任务编号，或者留空。'
      : null
  }
  if (e.code === 'invalid_arguments') {
    const reason = (e.details as { reason?: string } | undefined)?.reason
    return reason === 'too_large' ? '填写的内容太多，超过了一次能提交的上限，请精简后再试。' : null
  }
  const f = Object.hasOwn(BY_CODE, e.code) ? BY_CODE[e.code] : undefined
  return f ? f(e) : null
}
