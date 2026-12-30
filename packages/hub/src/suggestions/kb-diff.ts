import { join } from 'node:path'
import {
  AUTO_PENDING_TEXT,
  type Caller,
  checkKbProposal,
  classifyEntryId,
  type ExitReader,
  editKbEntry,
  externalExit,
  fail,
  findKbMark,
  type GitOptions,
  KB_DIFF_TOUCH,
  type KbApprovePoint,
  type KbDiffRecord,
  type KbPartial,
  kbDiffFingerprint,
  kbDiffPath,
  type kbDiffReview,
  type kbDiffRoleContent,
  kbReaderOf,
  kbRefsProblem,
  ok,
  PROVENANCE_VIA_MAX,
  type Principal,
  type Provenance,
  parseVia,
  type RegisteredSecrets,
  type Result,
  raindownPaths,
  readKbFacts,
  readPlaybookImpact,
  renderKbDiff,
  researchRefsOf,
  researchRefVisible,
  type SuggestionCreated,
  scanForSecrets,
  trustedRefsHidden,
} from '@raindown/core'
import type { z } from 'zod'
import type { LedgerStore, SuggestionRecord } from '../ledger/store.ts'

/**
 * 知识差异（add-reviewed-knowledge D5）在中枢里的部分：提的时候核目标、项目、引用与来源名额；
 * 看的时候按读者此刻的可见范围构造；批、驳、取代前按标记找已完成的提交。写文件与提交在
 * `@raindown/core` 的 `applyKbDiff`（统一写锁由调用方持有）。
 */

export type KbDiffSuggestion = Extract<SuggestionCreated, { kind: 'kb_diff' }>

/** 中枢批准流程里可以注入停机的点：core 的写入各点，加上记账前、记账后（测试替身用）。 */
export type KbApproveHubPoint = KbApprovePoint | 'recording' | 'recorded'

export interface KbDiffDeps {
  home: string
  git?: GitOptions
  gitleaksBin?: string
  registeredSecrets: RegisteredSecrets
  now: () => Date
}

/**
 * 条目没过校验（`validation_failed`）是请求里的全文不对：接口上按用法错误（400）返回，码与说明不变。
 * 协议表不给 `validation_failed` 定状态（别处它是中枢内部生成失败，按 500 返回）。
 */
export const asInputProblem = <T>(r: Result<T>): Result<T> =>
  !r.ok && r.error.code === 'validation_failed' && r.error.kind === 'failure'
    ? { ok: false, error: { ...r.error, kind: 'usage' } }
    : r

/** 推导出的项目不在角色范围里与项目不存在同一句，不带项目。 */
export const KB_WORKSPACE_HIDDEN_TEXT = '没有这个项目，或者它不在你的范围里'

const workspaceHidden = (): Result<never> =>
  fail('failure', 'unknown_workspace', KB_WORKSPACE_HIDDEN_TEXT)

/** 角色此刻能不能往这个项目提（全局要求范围里有 `ws/global`；判不出是哪个项目的不能）。 */
export const roleCoversWorkspace = (
  p: Pick<Principal, 'workspaces'>,
  workspace: string | null,
): workspace is string => workspace !== null && p.workspaces.includes(workspace)

/** 提差异时读到的一切（异步部分）；之后的同步段按它与重新认定的角色写账。 */
export interface KbProposalFacts {
  tier: KbDiffSuggestion['kb_diff']['tier']
  path: string
  workspace: string
  base: string | null
  research: string[]
  /** 以上都按哪个提交读的；仓库还没有提交时为 null。 */
  commit: string | null
}

/**
 * 提一份差异的异步检查（D5"提"的顺序）：路径合规且属于可信三级 → 推导项目、在角色范围里 → 全文按目标级校验
 * （含已有条目不能改项目、规范要加版本）→ 疑似密钥 → `sources` 引用先判范围再判存在 → 来源名额。
 */
export async function checkKbProposalFor(
  deps: KbDiffDeps,
  me: Principal,
  path: string,
  after: string,
  fromTaskExternal: boolean,
  /** 全文是从哪个提交改出来的；缺省当前提交。 */
  from?: string,
): Promise<Result<KbProposalFacts>> {
  const tier = tierOfPath(path)
  if (tier === null) return badPath()
  const git = deps.git ? { git: deps.git } : {}
  // 先推导项目：范围外与不存在同一个回复，再往下校验全文（不让范围外的人借校验说明探到别的项目的条目）。
  const pre = await readKbFacts(deps.home, path, after, {
    ...git,
    ...(from === undefined ? {} : { commit: from }),
  })
  // 已有的文件读不成文字，也判不出它属于哪个项目。
  if (!pre.ok) return pre.error.code === 'git_failed' ? pre : workspaceHidden()
  // 往下都按同一个提交核：中途有人提交，也不会拿旧原文配新基线。
  const opts = { ...git, commit: pre.data.commit }
  if (!roleCoversWorkspace(me, pre.data.workspace)) return workspaceHidden()
  const facts = await checkKbProposal(deps.home, path, after, opts)
  if (!facts.ok) return facts
  if (!roleCoversWorkspace(me, facts.data.workspace)) return workspaceHidden()
  const scanned = await scanForSecrets(after.endsWith('\n') ? after : `${after}\n`, {
    configPath: join(raindownPaths(deps.home).brain, '.gitleaks.toml'),
    ...(deps.gitleaksBin === undefined ? {} : { gitleaksBin: deps.gitleaksBin }),
  })
  if (!scanned.ok) {
    return fail('retryable', scanned.error.code, '现在无法检查这份修改里有没有密钥，请稍后重试')
  }
  if (scanned.data.findings.length > 0) {
    return fail(
      'failure',
      'secret_detected',
      '这份修改里疑似有密钥，没有提交。请删掉密钥再提，不要把密钥写进知识库',
    )
  }
  const reader = kbReaderOf({ kind: 'role', principal: me } as Caller)
  const refs = await kbRefsProblem(deps.home, path, after, reader, {
    ...opts,
    now: deps.now(),
  })
  if (!refs.ok) {
    return refs.error.code === 'validation_failed'
      ? fail('failure', 'validation_failed', refs.error.message)
      : refs
  }
  const research = researchRefsOf(path, after)
  const left = viaLeft(me, fromTaskExternal)
  if (research.length > left) {
    return fail(
      'failure',
      'validation_failed',
      `这份修改最多还能引用 ${left} 条外部调研（来源标记最多 ${PROVENANCE_VIA_MAX} 项）`,
    )
  }
  return ok({
    tier,
    path,
    workspace: facts.data.workspace,
    base: facts.data.base,
    research,
    commit: pre.data.commit,
  })
}

/** 来源标记里留给外部调研的名额：去掉角色（能读外部内容时）与出自的任务（带标记时）两项（D5）。 */
export const viaLeft = (me: Pick<Principal, 'reads_external'>, fromTaskExternal: boolean) =>
  PROVENANCE_VIA_MAX - (me.reads_external ? 1 : 0) - (fromTaskExternal ? 1 : 0)

/** 目标所在的级：规范、内部知识、技能（入口与附件）；外部调研、旧格式、保留名为 null。 */
function tierOfPath(path: string): KbDiffSuggestion['kb_diff']['tier'] | null {
  if (!kbDiffPath.safeParse(path).success) return null
  const p = classifyEntryId(path)
  if (p?.kind === 'norm') return 'norm'
  if (p?.kind === 'internal') return 'internal'
  if (p?.kind === 'skill' || p?.kind === 'skill_file') return 'skill'
  return null
}

const badPath = (): Result<never> =>
  fail(
    'usage',
    'invalid_path',
    '路径要是规范、内部知识或技能里一个文件的条目标识（外部调研、旧格式与保留名都不行）',
  )

/** 用 `edits` 或 `append` 提的：按这个角色读得到的原文算出全文，连同它出自哪个提交（add-knowledge-evolution D3）。 */
export async function editedTextFor(
  deps: KbDiffDeps,
  me: Principal,
  path: string,
  change: KbPartial,
): Promise<Result<{ after: string; commit: string }>> {
  if (tierOfPath(path) === null) return badPath()
  const reader = kbReaderOf({ kind: 'role', principal: me } as Caller)
  return editKbEntry(deps.home, path, change, reader, deps.git ? { git: deps.git } : {})
}

/** `touches`：按级的单元素数组。 */
export const touchesOf = (tier: KbDiffSuggestion['kb_diff']['tier']) => [KB_DIFF_TOUCH[tier]]

// ---------- 看 ----------

type RoleContent = z.infer<typeof kbDiffRoleContent>
type Review = z.infer<typeof kbDiffReview>

/** 这条建议在指纹与历史核对里要用的部分。`auto` 见 `KbDiffRecord`，由 `maybeAuto` 按账本算。 */
export const recordOf = (s: KbDiffSuggestion, auto: boolean): KbDiffRecord => ({
  id: s.id,
  digest: s.digest,
  kb_diff: s.kb_diff,
  auto,
})

/** 这条建议有没有可能已经自动写进去：按规则可以，而且是最近一次开启之后提出的、现在还开着；或者已经记为自动生效。 */
export const maybeAuto = (
  ledger: Pick<LedgerStore, 'autoApplyOnSince'>,
  s: Pick<SuggestionRecord, 'lane' | 'created_seq' | 'decided_by'>,
): boolean => {
  if (s.decided_by !== null) return s.decided_by === 'hub'
  const since = ledger.autoApplyOnSince()
  return s.lane === 'auto' && since !== null && s.created_seq > since
}

// 只按已解析的引用决定是否展示原文，不从 YAML 中按行拼接一个近似版本。
const KB_DIFF_HIDDEN_AFTER = '（这份修改引用了你现在看不到的内容，全文不再给你显示）'
function roleAfterOf(reader: Principal, s: KbDiffSuggestion): string {
  const kb = kbReaderOf({ kind: 'role', principal: reader } as Caller)
  return researchRefsOf(s.kb_diff.path, s.kb_diff.after).some((rid) => !researchRefVisible(kb, rid))
    ? KB_DIFF_HIDDEN_AFTER
    : s.kb_diff.after
}

/** 全文引用的可信条目（被谁取代、出处）里有提议的角色此刻看不到的，就整份遮住（add-knowledge-finding D1）。 */
export const trustedRefsHiddenFrom = (
  deps: KbDiffDeps,
  reader: Principal,
  s: KbDiffSuggestion,
): Promise<boolean> =>
  trustedRefsHidden(
    deps.home,
    s.kb_diff.path,
    s.kb_diff.after,
    kbReaderOf({ kind: 'role', principal: reader } as Caller),
    deps.git ? { git: deps.git } : {},
  )

/** 来源标记里它此刻读不到的外部调研（`kb:` 项）去掉；全去掉时不给标记（"有外部内容"仍由摘要的 `external` 说明）。 */
function roleProvenanceOf(
  reader: Principal,
  provenance: Provenance | undefined,
): Provenance | undefined {
  if (provenance === undefined) return undefined
  const kb = kbReaderOf({ kind: 'role', principal: reader } as Caller)
  const via = provenance.via.filter((v) => {
    const parsed = parseVia(v)
    return parsed?.kind !== 'kb' || researchRefVisible(kb, parsed.id)
  })
  return via.length > 0 ? { ...provenance, via } : undefined
}

/** 提议的角色看到的内容：不带基线、摘要；全文与来源按此刻的可见范围构造，自由文字过出口。 */
export function roleContentOf(
  reader: Principal,
  s: KbDiffSuggestion,
  exit: ExitReader,
  refsHidden: boolean,
): RoleContent {
  const mark = s.provenance
  const text = (t: string) => externalExit(exit, { text: t, provenance: mark, object: s.id })
  const provenance = roleProvenanceOf(reader, mark)
  return {
    id: s.id,
    workspace: s.workspace,
    by: s.by,
    kind: 'kb_diff',
    why: text(s.why),
    touches: s.touches,
    target: s.target ?? s.kb_diff.path,
    ...(s.from_task === undefined ? {} : { from_task: s.from_task }),
    ...(s.replaces === undefined ? {} : { replaces: s.replaces }),
    ...(provenance === undefined ? {} : { provenance }),
    kb_diff: {
      tier: s.kb_diff.tier,
      path: s.kb_diff.path,
      ...(s.by_edits
        ? {}
        : { after: text(refsHidden ? KB_DIFF_HIDDEN_AFTER : roleAfterOf(reader, s)) }),
    },
  }
}

/** 本人审阅一份待批的差异（D5"看"）：当前提交里的全文、完整差异、状态与批准用的指纹。 */
export async function reviewOf(
  deps: KbDiffDeps,
  s: KbDiffSuggestion,
  record: KbDiffRecord,
): Promise<Review> {
  const research = researchRefsOf(s.kb_diff.path, s.kb_diff.after)
  const opts = deps.git ? { git: deps.git } : {}
  const unavailable: Review = { state: 'unavailable', current: null, diff: '', research }
  const found = await findKbMark(deps.home, record, opts)
  if (!found.ok) return unavailable
  const facts = await readKbFacts(deps.home, s.kb_diff.path, s.kb_diff.after, opts)
  if (!facts.ok) return unavailable
  const current = facts.data.current
  const diff = renderKbDiff(s.kb_diff.path, current, s.kb_diff.after)
  if (found.data.state === 'found' && found.data.act === 'auto') {
    return { state: 'auto_pending', current, diff, research }
  }
  if (found.data.state === 'found') {
    return {
      state: 'approval_pending',
      current,
      diff,
      fingerprint: found.data.fingerprint,
      research,
    }
  }
  if (found.data.state === 'mismatch') return { state: 'history_mismatch', current, diff, research }
  if (!facts.data.commit) return unavailable
  if (facts.data.base !== s.kb_diff.base) return { state: 'base_changed', current, diff, research }
  const impact = await readPlaybookImpact(deps.home, s.kb_diff.path, s.kb_diff.after, {
    ...opts,
    commit: facts.data.commit,
  })
  if (!impact.ok) return unavailable
  return {
    state: 'ready',
    current,
    diff,
    fingerprint: kbDiffFingerprint(record, facts.data),
    research,
    ...(impact.data === null ? {} : { impact: impact.data }),
  }
}

/**
 * 驳回、取代之前的只读核对（D5）：这条建议已经写进知识库（找到批准标记）时不允许，给"补记批准"；
 * 历史对不上时请人工核对；读不到历史时可重试。
 */
export async function closableProblem(
  deps: KbDiffDeps,
  record: KbDiffRecord,
): Promise<Result<never> | null> {
  const found = await findKbMark(deps.home, record, deps.git ? { git: deps.git } : {})
  if (!found.ok) return found
  if (found.data.state === 'found' && found.data.act === 'auto') {
    return fail('failure', 'conflict', AUTO_PENDING_TEXT, { reason: 'auto_pending' })
  }
  if (found.data.state === 'found') {
    return fail(
      'failure',
      'conflict',
      '这份修改已经写进知识库，只差补记一条批准记录，不能驳回或取代；请补记批准（用详情里的指纹再批准一次）',
      { reason: 'approval_pending' },
    )
  }
  if (found.data.state === 'mismatch') {
    return fail('failure', 'conflict', '知识库历史与这条批准记录对不上，请人工核对', {
      reason: 'history_mismatch',
    })
  }
  return null
}
