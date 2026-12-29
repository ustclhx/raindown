import { UNRECORDED_CHECK, unrecordedOutcome } from '@raindown/core'

/**
 * 网页上出错提示的中文说明：按错误码换成"发生了什么、接下来做什么"的句子，集中在这一张表里。
 * 查不到的错误码沿用服务返回的说明。说明里不出现文件路径、英文状态名和命令行用法，只有 `raindown doctor`
 * 真能说清原因时才请人去终端运行它；
 * 同一个错误码在不同操作里含义不同的（例如保存失败时是没生效还是已生效但没保存），说明要写清这次操作到底生效了没有，分不清场景的在调用处给专门的话。
 */

interface ErrorLike {
  code: string
  message: string
  details?: unknown
}

const STATE_CHANGED = '任务的状态已经变了，现在不能做这个操作。请看下面的最新状态。'

/** 有人直接改过设置文件、还没存进历史（`raindown doctor` 不报这种情况，只能写明在哪、找谁）。 */
const unsavedEdit = (result: string, what: string) =>
  `这次${result}：这个${what}的设置文件被人直接改过，改动还没存进历史，Raindown 不会覆盖它。文件在 Raindown 数据文件夹的 config 文件夹里，请让改它的人或工具先存好或撤掉这处改动，再回来试。`

/** 设置没能记进历史（core 的 `unrecorded`）：生效了、撤回了、没撤干净，照实分开写。 */
const UNRECORDED = {
  applied: `这次操作已经生效，只是没能记进 Raindown 的历史。${UNRECORDED_CHECK}。`,
  undone: `这次没有生效：没能记进 Raindown 的历史，改动已经撤回，和原来一样。${UNRECORDED_CHECK}，处理好再试。`,
  partial: `这次没有做完：没能记进 Raindown 的历史，改动也没能完整撤回，现在的设置可能和原来不一样。请先看一眼设置对不对。${UNRECORDED_CHECK}。`,
} as const

const BY_CODE: Record<string, (e: ErrorLike) => string | null> = {
  connect_address_invalid: () => '这段话不能用了，请重新生成一段。',
  connect_request_gone: () => '这个申请不在了。',
  unknown_deliverable: () => '所选的交付约定已经不能用了，请重新选择后再创建。',
  invalid_deliverable: () => '所选的交付约定写得有问题，暂时不能用。请换一个，或先改好约定文件。',
  norms_unclear: () => '这次没有生效：有规范要先改好。',
  submission_rejected: (e) => {
    const n = (e.details as { problems?: unknown[] } | undefined)?.problems?.length
    return n ? `结果单有 ${n} 个问题，还没有提交。请按下面的红字改好后再提交。` : e.message
  },
  stale_submission: () => '这份结果单已经不是当前的那份了，请先看下面最新的结果单再操作。',
  stale_question: () => '它又问了新的问题，刚才的回答没有发出去。请看过下面现在这一问再答。',
  not_verifying: () => STATE_CHANGED,
  not_claimable: () => STATE_CHANGED,
  not_running: () => STATE_CHANGED,
  not_blocked: () => STATE_CHANGED,
  claim_inactive: () => STATE_CHANGED,
  claim_not_found: () => STATE_CHANGED,
  invalid_transition: () => STATE_CHANGED,
  already_claimed: () => '这张任务已经被别人领取了，这次没有领到。请刷新页面看最新状态。',
  parent_not_found: () => '填的上级任务不存在，请核对任务编号，或者留空。',
  origin_denied: () => '为了安全，这次操作没有生效。请回到页面刷新后再试。',
  // 角色与换手（add-role-claims D17）。只给角色凭据的错误（角色不可用、角色不符）不会出现在网页上。
  role_not_found: () => '这个角色不存在，可能已经被删除了。请到“bot 和角色”看看现在有哪些。',
  role_exists: () => '已经有一个同样标识的角色了。请换一个标识，或者去修改已有的那个角色。',
  invalid_role: (e) => {
    const n = (e.details as { problems?: unknown[] } | undefined)?.problems?.length
    return n
      ? `角色设置有 ${n} 个问题，这次操作没有生效。请按下面的红字改好后再试。`
      : '这个角色的设置有问题，这次操作没有生效。请先把角色设置改好。'
  },
  role_kind_immutable: () =>
    '这次没有保存：这个角色已经按原来的类别签发过凭据或做过任务，类别不能再改。要换类别，请另建一个角色；如果是你自己改过角色文件里的类别，请改回原来的类别。',
  credential_not_issued: (e) => {
    const left = (e.details as { files_not_removed?: unknown[] } | undefined)?.files_not_removed
    return left && left.length > 0
      ? '凭据签发失败，没有生效。下面这些残留的凭据文件没能自动删掉，请先手动删除，再重新签发：'
      : '凭据签发失败，没有生效，也没有留下记录。请再点一次“签发一份凭据”。'
  },
  role_not_authorized: () =>
    '没有交给这个角色。它可能已被删除、暂时不能用，或没有这个项目的权限。请刷新后另选角色，或到角色页检查设置。',
  not_handoffable: () => '这张任务当前状态不能换手，这次没有换手。请看下面的最新状态。',
  stop_unconfirmed: () =>
    '上一位可能还在做这张任务，这次没有换手。请先确认它已经停下，再勾选“我已确认它停下了”后提交。',
  handoff_stale: () =>
    '这张任务在你打开页面之后变了，这次没有换手。请刷新页面，看清最新状态后再操作。',
  // 保存角色设置、撤销凭据时的存储失败。网页上这几个码出现在哪个操作里，说明就按那个操作写，并说清这次生效了没有。
  hub_tokens_write_failed: () =>
    '凭据已经暂时停用，但停用还没有保存下来：Raindown 重启后它可能又能用。请再试一次。',
  role_write_failed: () =>
    '这次没有保存：角色设置没能写进 Raindown 数据文件夹，原来的设置没有变。请检查磁盘空间和这个文件夹能不能写入，然后再试。',
  role_remove_failed: () =>
    '这个角色的凭据已经全部撤销，但角色本身没能删掉。请检查 Raindown 数据文件夹能不能写入，然后再点一次删除。',
  // 不知道撤回了没有时，按没撤干净写，请人看一眼。
  config_commit_failed: (e) => UNRECORDED[unrecordedOutcome(e.details) ?? 'partial'],
  config_check_failed: () =>
    `没能读出这项设置的历史，这次没有生效，什么都没有改。${UNRECORDED_CHECK}，处理好再试。`,
  unknown_workspace: () =>
    '所选的项目不存在或已被移除，这次没有生效。请刷新页面，重新选择项目后再试。',
  workspace_exists: () =>
    '已经有一个同样标识的项目了，这次没有新建。请换一个标识，或到项目列表里打开已有的那个。',
  invalid_workspace: () => '有几项没填对，项目还没有建。请按下面的红字改好后再试。',
  workspace_file_staged: () => unsavedEdit('没有新建', '项目'),
  source_file_staged: () => unsavedEdit('没有保存', '数据源'),
  role_file_staged: () => unsavedEdit('没有保存', '角色'),
  workspace_write_failed: () =>
    '项目没能写进 Raindown 数据文件夹，这次没有新建。请检查磁盘空间和这个文件夹能不能写入，然后再试。',
  // 监测与分诊（add-observations-and-triage D17）。只会回给角色的几个码见 ROLE_ONLY_CODES。
  invalid_data_source: (e) => {
    const n = (e.details as { problems?: unknown[] } | undefined)?.problems?.length
    return n
      ? `数据源设置有 ${n} 个问题，这次没有保存。请按下面的红字改好后再试。`
      : '这个数据源的设置有问题，这次没有生效。请先把数据源设置改好。'
  },
  // 凭据已撤销、文件没删掉的其余原因（例如还有规则在用），服务的说明里写着。
  source_remove_failed: (e) => {
    const outcome = unrecordedOutcome(e.details)
    if (outcome === null) return null
    return outcome === 'undone'
      ? `接入密钥已全部撤销，但数据源没有删掉：没能记进 Raindown 的历史，数据源已经放回原处。${UNRECORDED_CHECK}，处理好再删一次。`
      : `接入密钥已全部撤销，但删除没有做完：没能记进 Raindown 的历史，也没能完整撤回。请先看一眼数据源还在不在。${UNRECORDED_CHECK}。`
  },
  source_in_use: () =>
    '这个数据源还有自动化规则在用，这次没有删除。请先到相关角色里去掉引用它的规则，再删除。',
  probe_not_configured: () =>
    '这个数据源没有设置要检查的地址，所以没法再查一次。请先在数据源设置里填好地址。',
  suggestion_changed: () =>
    '这条建议或你选的执行方式在你打开页面之后变了，这次没有批准。请刷新页面，看清最新内容后再批。',
  impact_changed: () =>
    '会影响的地方和你看到的不一样，这次没有写进知识库。请看过最新的影响，再保存或批准一次。',
  suggestion_closed: () =>
    '这条建议已经处理过了（批准、驳回或被新建议取代），这次没有生效。请刷新页面。',
  group_busy: () => '同一件事已经有一张任务在处理，这次没有新开。请先看那张任务。',
  readonly_task: () => '这张任务只读，请换一个没有建任务权限的角色，或由你自己接手。',
  review_conflict: () => '提交结果的人不能审查自己的结果，请换一个人审查。',
  source_not_writable: () => '这个数据源不接受这次上传，请检查数据源和允许写入的名单。',
  evidence_not_passed: () =>
    '自动检查还没通过，或检查结果已更新。这次没有签收，请刷新后查看最新结果，再确认签收。',
  external_task: () =>
    '这件事带有外部来的内容，只能交给能读外部内容的角色，这次没有生效。请换一个这样的角色，或者不指定。',
  external_reader_limit: () =>
    '能读外部内容的角色只能做只读任务，这次没有生效。请勾选“只读”，或换一个角色。',
}

/**
 * 只会回给角色、不会出现在网页上的错误码（add-observations-and-triage D11、D13）：
 * 只有角色能提建议，待批建议已满只会回给角色。
 * 网页的错误说明测试按这份清单与 BY_CODE 一起核：新增的错误码必须落在其中一处。
 */
export const ROLE_ONLY_CODES = ['too_many_suggestions'] as const

/**
 * 使用者在网页上自己填的内容：接口字段名 → 页面上的叫法。
 * 和表单标签对不上时 `test/ui-pages.test.ts` 会报。
 */
export const FILLED: Readonly<Record<string, string>> = {
  text: '回复',
  reason: '驳回理由',
  note: '备注',
  goal: '目标',
  context: '参考资料',
  parent: '上级任务',
  summary: '结论',
  skills: '另外要参考的技能',
}

/** 只留原因：去掉接口说明里的字段名（"summary：不能为空" → "不能为空"），写在输入框旁边用。 */
export const issueReason = (message: string): string =>
  message.startsWith('缺少必填字段') ? '不能为空' : message.replace(/^(?:字段 )?[\w.]+：/, '')

/**
 * 接口按字段核对没通过（"X 不合法：字段 y：……"）：自己填的写明哪里要改；页面带上的编号这类改不了，
 * 只请人刷新，不露出接口的字段名。
 */
function argumentsText(details: unknown): string {
  const issues = Array.isArray(details) ? (details as { field?: string; message?: string }[]) : []
  const lines = issues.flatMap(({ field = '', message = '' }) => {
    const key = field.split('.')[0] ?? ''
    const label = Object.hasOwn(FILLED, key) ? FILLED[key] : undefined
    if (!label) return []
    const detail = issueReason(message)
    return [detail.includes(label) ? detail : `${label}：${detail}`]
  })
  return lines.length > 0 && lines.length === issues.length
    ? `这次没有生效：${lines.join('；')}。`
    : '提交的内容格式不对，这次没有生效。请刷新页面后再试。'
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
    if (reason === 'too_large') return '填写的内容太多，超过了一次能提交的上限，请精简后再试。'
    return e.message.includes('不合法') ? argumentsText(e.details) : null
  }
  const f = Object.hasOwn(BY_CODE, e.code) ? BY_CODE[e.code] : undefined
  return f ? f(e) : null
}
