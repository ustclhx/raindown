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
  // 角色与换手（add-role-claims D17）。只给角色凭据的错误（角色不可用、角色不符）不会出现在网页上。
  role_not_found: () => '这个角色不存在，可能已经被删除了。请回到角色列表看看现在有哪些角色。',
  role_exists: () => '已经有一个同样标识的角色了。请换一个标识，或者去修改已有的那个角色。',
  invalid_role: (e) => {
    const n = (e.details as { problems?: unknown[] } | undefined)?.problems?.length
    return n
      ? `角色设置有 ${n} 个问题，还没有保存，也不能签发凭据。请按红字改好后再保存。`
      : '角色文件有问题，还没有保存，也不能签发凭据。请先把角色改好。'
  },
  role_kind_immutable: () =>
    '这个角色已经按另一种类别发过凭据或用凭据做过任务，类别不能再改。要换类别，请另建一个角色；如果是角色文件里的类别被改了，请改回原来的类别。',
  credential_not_issued: (e) => {
    const left = (e.details as { files_not_removed?: unknown[] } | undefined)?.files_not_removed
    return left && left.length > 0
      ? '凭据没有签发，登记里没有新增。下面这些文件没能删掉，请先手动删除它们，再回到角色页重新签发。'
      : '凭据没有签发，也没有留下任何记录。可以在角色页重新签发。'
  },
  role_not_authorized: () =>
    '这个角色不能进这张任务所在的项目，所以不能把任务交给它。请先在角色页给它加上这个项目，或者换一个角色。',
  not_handoffable: () => '这张任务现在不能换人处理。请看下面的最新状态。',
  stop_unconfirmed: () => '上一位可能还在做这张任务。请先确认它已经停下，勾选停手确认后再提交。',
  handoff_stale: () => '这张任务在你打开页面之后变了，请刷新后重新确认。',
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
