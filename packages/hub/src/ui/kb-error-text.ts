/**
 * 知识页保存、开关自动生效，审知识修改批准、驳回与退回没成时，网页上的说法（按错误码，add-reviewed-knowledge 8B.5）。
 *
 * 每句都说清：这次没有保存（批准、驳回）、知识库变没变、现在做什么。不透传写入函数面向命令行的原话
 * （里面有 `.gitleaks.toml`、"暂存区"这类词）。写入与批准会返回的每个错误码都要在这里有一句：
 * `kb-error-text.test.ts` 从写入与批准的源码里收集错误码逐个核对，漏一个就失败。
 */

/** `resume` 是接着恢复，`on`、`off` 是开启和关闭自动生效。 */
export type KbAction = 'save' | 'approve' | 'reject' | 'revert' | 'resume' | 'on' | 'off'

const VERB: Record<KbAction, string> = {
  save: '保存',
  approve: '批准',
  reject: '驳回',
  revert: '退回',
  resume: '恢复',
  on: '开启',
  off: '关闭',
}

/** 按钮上的字和动词不一样的。 */
const buttonOf = (a: KbAction) => (a === 'resume' ? '接着恢复' : VERB[a])

/** `impact_changed` 按他看到过什么说：没看过影响、看过但变了、变得没有地方在用。 */
export const impactReason = (seen: string | undefined, details: unknown): string | undefined =>
  (details as { impact: unknown }).impact === null ? 'unused' : seen ? undefined : 'unseen'

/** 批准、驳回失败的页面上有"重新打开本页"链接（回到详情地址，不重发表单）。 */
const REOPEN = '“重新打开本页”'

/** 内容没变时说"知识库没有变"，保存时说"原来的内容没有变"。 */
const unchanged = (a: KbAction) => (a === 'save' ? '原来的内容没有变' : '知识库没有变')

type Text = (a: KbAction, reason: string | undefined) => string

export const KB_ERROR_TEXT = {
  validation_failed: (a) =>
    a === 'save'
      ? '有几处要改，这次没有保存。请按下面的红字改好后再保存。'
      : `这份修改现在过不了知识库的检查，这次没有${VERB[a]}，知识库没有变。请驳回，让角色按现在的要求改好后重提。`,
  invalid_arguments: (a, reason) =>
    a === 'save'
      ? '内容和现在一样，没有改动，不用保存。'
      : a === 'reject' && reason === 'verdict'
        ? '这次没有驳回：请先在下面选一个原因（内容有误或不需要），再点驳回。'
        : a === 'reject'
          ? `理由太长，或提交的内容格式不对，这次没有驳回。理由最多 2000 个字，请改短后再点驳回；还是不行就点${REOPEN}。`
          : `提交的内容格式不对，这次没有${VERB[a]}。请点${REOPEN}后重新操作。`,
  invalid_path: (a) =>
    a === 'save'
      ? '名字的写法不对，这次没有保存。请改成小写英文字母、数字和短横线（-），以字母或数字开头，再点保存。'
      : `这份修改要写的位置不对，这次没有${VERB[a]}，知识库没有变。请驳回。`,
  unknown_workspace: (a) =>
    a === 'save'
      ? '所选的项目已经不存在，这次没有保存。请重新选择项目后再保存。'
      : `这份修改所属的项目已经不存在，这次没有${VERB[a]}，知识库没有变。请驳回。`,
  not_found: (a) => `这条知识已经不在了，这次没有${VERB[a]}。请回到知识页看看现在有哪些。`,
  not_text: (a) =>
    `这条知识的文件不是文字，这次没有${VERB[a]}，${unchanged(a)}。请找懂的人在知识库文件夹里核对这个文件。`,
  conflict: (a, reason) =>
    reason === 'uncommitted_changes'
      ? `知识库文件夹里有改动还没提交（还没记进历史），这次没有${VERB[a]}，${unchanged(a)}。请让改它的人或工具先存好或撤掉这些改动，再回来${VERB[a]}。`
      : reason === 'approval_pending'
        ? `这次没有${VERB[a]}：这份修改其实已经写进知识库了，不能再驳回，请看下面的“补记批准”。`
        : reason === 'history_mismatch'
          ? `知识库的记录和这条修改对不上，这次没有${VERB[a]}。Raindown 没法确认它到底写进去没有，请找懂的人在知识库文件夹里核对。`
          : reason === 'auto_pending'
            ? `这次没有${VERB[a]}：这份修改已经自动写进知识库，只差补上记录。Raindown 会自己补上，你不用做什么。`
            : `知识库现在的状态不允许${VERB[a]}，这次没有${VERB[a]}，${unchanged(a)}。请稍后再试。`,
  impact_changed: (a, reason) =>
    reason === 'unseen'
      ? `这一页有地方在用，还没有${VERB[a]}。请看下面会影响哪里，同意就再点一次“${buttonOf(a)}”。`
      : reason === 'unused'
        ? `现在没有地方在用这一页了，这次没有${VERB[a]}，${unchanged(a)}。同意就再点一次“${buttonOf(a)}”。`
        : `会影响的地方和你看到的不一样，这次没有${VERB[a]}，${unchanged(a)}。请看下面最新的影响，同意就再点一次“${buttonOf(a)}”。`,
  secret_detected: (a) =>
    a === 'save'
      ? '里面疑似有密钥，这次没有保存。请删掉密钥再保存，不要把密钥写进知识库。'
      : `这份修改里疑似含有密钥，这次没有${VERB[a]}，知识库没有变。请驳回，并让角色删掉密钥后重提。`,
  gitleaks_missing: (a) =>
    `现在没法检查内容里有没有密钥，这次没有${VERB[a]}，${unchanged(a)}。请稍后再试；一直这样就在终端运行 raindown doctor 查一下。`,
  secret_scan_failed: (a) =>
    `现在没法检查内容里有没有密钥，这次没有${VERB[a]}，${unchanged(a)}。请稍后再试；一直这样就在终端运行 raindown doctor 查一下。`,
  write_failed: (a) =>
    `写入知识库失败，这次没有${VERB[a]}，${unchanged(a)}。请检查磁盘空间和知识库文件夹的权限后再试。`,
  git_failed: (a) =>
    a === 'approve'
      ? `这次没能确认修改是否已经写进知识库。请稍后点${REOPEN}：如果出现“补记批准”，点它补上记录；如果还是“批准”，再点一次。`
      : a === 'reject'
        ? `现在读不到知识库，没法确认状态，这次没有驳回，知识库没有变。请稍后点${REOPEN}再试。`
        : '现在读不到知识库，这次没有保存。请稍后再试。',
  not_initialized: (a) =>
    `知识库还没建好，这次没有${VERB[a]}。请先在终端运行 raindown init，建好后再回来${VERB[a]}。`,
  lock_timeout: (a) =>
    `知识库正忙（另一次保存或批准还没完成），这次没有${VERB[a]}。请稍后再点一次${VERB[a]}。`,
  lock_failed: (a) =>
    `现在没法开始写知识库，这次没有${VERB[a]}，${unchanged(a)}。请稍后再试；一直这样就在终端运行 raindown doctor 查一下。`,
  hub_busy: (a) => `Raindown 正在停止，这次没有${VERB[a]}。等它重新启动后再试。`,
  kb_base_changed: (a) =>
    `刚才点${VERB[a]}没有生效，知识库没有变：这条知识在此之前已被改过，下面已更新为最新对比。`,
  suggestion_changed: (a) =>
    `你点${VERB[a]}时，这份修改涉及的内容已经变了，这次没有${VERB[a]}，知识库没有变。下面是最新的样子，请重新看一遍再决定。`,
  suggestion_closed: (a) =>
    `这份修改已经处理过了（批准、驳回或被新的一份取代），这次没有${VERB[a]}。下面是它现在的状态。`,
  norm_budget_exceeded: (a) =>
    a === 'save'
      ? '这个项目和这类活合起来要带的规范字数超了，这次没有保存。请精简规范正文，或缩小“适用的项目”“适用哪几类活”。'
      : `这个项目和这类活合起来要带的规范字数超了，这次没有${VERB[a]}，知识库没有变。请驳回这份修改，或先去精简已有规范再批。`,
  internal_error: (a) =>
    `Raindown 内部出错，这次没有${VERB[a]}，${unchanged(a)}。请稍后再试；一直这样就在终端运行 raindown doctor 查一下。`,
} as const satisfies Record<string, Text>

export type KbErrorCode = keyof typeof KB_ERROR_TEXT

/** 这个码在表里有没有一句。 */
export const isKbErrorCode = (code: string): code is KbErrorCode =>
  Object.hasOwn(KB_ERROR_TEXT, code)

/** 退回、接着恢复、开关自动生效：和批准、驳回说法不同的几个码。别处写着"请驳回"的，这几个动作走不到。 */
const OTHER_ACTION_TEXT: Partial<Record<KbErrorCode, Text>> = {
  invalid_arguments: (a, reason) =>
    a === 'revert' && reason === 'verdict'
      ? '这次没有退回：请先在下面选一个原因（内容有误或不需要），再点退回。'
      : a === 'revert'
        ? `理由太长，或提交的内容格式不对，这次没有退回。理由最多 2000 个字，请改短后再点退回；还是不行就点${REOPEN}。`
        : `提交的内容格式不对，这次没有${VERB[a]}。请刷新页面后再试。`,
  conflict: (a, reason) =>
    reason === 'trial_not_ready'
      ? '还没到能开启的时候，这次没有开启。下面是现在的进度。'
      : reason === 'already_reverted'
        ? '这份修改之前已经退回过了，每份只能退一次，这次没有退回。下面是它现在的状态。'
        : reason === 'not_applied'
          ? '这份修改没有写进知识库，不用退回，这次没有退回。'
          : reason === 'nothing_to_resume'
            ? '这份修改没有要接着恢复的，这次没有恢复。下面是它现在的状态。'
            : KB_ERROR_TEXT.conflict(a, reason),
  git_failed: (a) => `现在读不到知识库，这次没有${VERB[a]}，知识库没有变。请稍后再试。`,
}
const SHARED_CODES: ReadonlySet<KbErrorCode> = new Set([
  'impact_changed',
  'not_text',
  'gitleaks_missing',
  'secret_scan_failed',
  'write_failed',
  'not_initialized',
  'lock_timeout',
  'lock_failed',
  'hub_busy',
  'internal_error',
])

/** 这次没成的说法；表里没有的码给一句通用的（表外的码由测试拦住，这里只防万一）。 */
export function kbErrorText(action: KbAction, code: string, reason?: string): string {
  if (isKbErrorCode(code)) {
    if (action === 'save' || action === 'approve' || action === 'reject' || SHARED_CODES.has(code))
      return KB_ERROR_TEXT[code](action, reason)
    const own = OTHER_ACTION_TEXT[code]
    if (own) return own(action, reason)
  }
  return `这次没有${VERB[action]}，${unchanged(action)}。请稍后再试。`
}
