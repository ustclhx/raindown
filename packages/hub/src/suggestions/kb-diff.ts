import { join } from 'node:path'
import {
  type Caller,
  checkKbProposal,
  classifyEntryId,
  type ExitReader,
  externalExit,
  fail,
  findKbApproval,
  type GitOptions,
  KB_DIFF_TOUCH,
  type KbApprovePoint,
  type KbDiffRecord,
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
  type Result,
  raindownPaths,
  readKbFacts,
  renderKbDiff,
  researchRefsOf,
  researchRefVisible,
  type SuggestionCreated,
  scanForSecrets,
} from '@raindown/core'
import type { z } from 'zod'

/**
 * 知识差异（add-reviewed-knowledge D5）在中枢里的部分：提的时候核目标、项目、引用与来源名额；
 * 看的时候按读者此刻的可见范围构造；批、驳、取代前按批准标记找已完成的提交。写文件与提交在
 * `@raindown/core` 的 `approveKbDiff`（统一写锁由调用方持有）。
 */

export type KbDiffSuggestion = Extract<SuggestionCreated, { kind: 'kb_diff' }>

/** 中枢批准流程里可以注入停机的点：core 的写入各点，加上记账前、记账后（测试替身用）。 */
export type KbApproveHubPoint = KbApprovePoint | 'recording' | 'recorded'

export interface KbDiffDeps {
  home: string
  git?: GitOptions
  gitleaksBin?: string
  now: () => Date
}

/** 看不到与不存在同一句（引用检查，D5"先判范围再判存在"）。 */
export const KB_REF_HIDDEN_TEXT = 'sources 里引用的条目不存在，或者你看不到它'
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

/** 角色此刻能不能往这个项目提（全局要求范围里有 `ws/global`）。 */
export const roleCoversWorkspace = (p: Pick<Principal, 'workspaces'>, workspace: string) =>
  p.workspaces.includes(workspace)

/** 提差异时读到的一切（异步部分）；之后的同步段按它与重新认定的角色写账。 */
export interface KbProposalFacts {
  tier: KbDiffSuggestion['kb_diff']['tier']
  path: string
  workspace: string
  base: string | null
  research: string[]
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
): Promise<Result<KbProposalFacts>> {
  const tier = tierOfPath(path)
  if (tier === null) {
    return fail(
      'usage',
      'invalid_path',
      '路径要是规范、内部知识或技能里一个文件的条目标识（外部调研、旧格式与保留名都不行）',
    )
  }
  const opts = deps.git ? { git: deps.git } : {}
  // 先推导项目：范围外与不存在同一个回复，再往下校验全文（不让范围外的人借校验说明探到别的项目的条目）。
  const pre = await readKbFacts(deps.home, path, after, opts)
  if (!pre.ok) return pre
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
      ? fail('failure', 'validation_failed', KB_REF_HIDDEN_TEXT)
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

/** `touches`：按级的单元素数组。 */
export const touchesOf = (tier: KbDiffSuggestion['kb_diff']['tier']) => [KB_DIFF_TOUCH[tier]]

// ---------- 看 ----------

type RoleContent = z.infer<typeof kbDiffRoleContent>
type Review = z.infer<typeof kbDiffReview>

/** 这条建议在指纹与历史核对里要用的部分。 */
export const recordOf = (s: KbDiffSuggestion): KbDiffRecord => ({
  id: s.id,
  digest: s.digest,
  kb_diff: s.kb_diff,
})

/** 头部 `sources` 列表里写着某条外部调研的一行（`- research/…`，可带引号与 `.md`）。 */
const sourceLineOf = (line: string): string | null => {
  const m = /^\s*-\s*(['"]?)(research\/[a-z0-9/-]+?)(?:\.md)?\1\s*$/.exec(line)
  return m ? (m[2] as string) : null
}

/** 换成整段说明的那种情况：头部里看不见的外部调研不是一行一项，删不干净。 */
export const KB_DIFF_HIDDEN_AFTER = '（这份修改引用了你现在看不到的内容，全文不再给你显示）'

/**
 * 给提议的角色看的全文（D5"看"、D7）：`sources` 里它此刻看不见的外部调研逐行去掉；去不干净（例如写成一行的列表，
 * 或正文里还提到）时整段换成固定说明。看得见的原样保留。
 */
export function roleAfterOf(reader: Principal, s: KbDiffSuggestion): string {
  const kb = kbReaderOf({ kind: 'role', principal: reader } as Caller)
  const hidden = researchRefsOf(s.kb_diff.path, s.kb_diff.after).filter(
    (rid) => !researchRefVisible(kb, rid),
  )
  if (hidden.length === 0) return s.kb_diff.after
  const lines = s.kb_diff.after.split('\n')
  // 只在头部（第一行 `---` 到下一行 `---`）里删。
  let end = -1
  if (lines[0] === '---') end = lines.indexOf('---', 1)
  const kept = lines.filter((line, i) => {
    if (i <= 0 || end < 0 || i >= end) return true
    const rid = sourceLineOf(line)
    return rid === null || !hidden.includes(rid)
  })
  const text = kept.join('\n')
  return hidden.some((rid) => text.includes(rid)) ? KB_DIFF_HIDDEN_AFTER : text
}

/** 来源标记里它此刻读不到的外部调研（`kb:` 项）去掉；全去掉时不给标记（"有外部内容"仍由摘要的 `external` 说明）。 */
export function roleProvenanceOf(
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
    kb_diff: { tier: s.kb_diff.tier, path: s.kb_diff.path, after: text(roleAfterOf(reader, s)) },
  }
}

/** 本人审阅一份待批的差异（D5"看"）：当前提交里的全文、完整差异、状态与批准用的指纹。 */
export async function reviewOf(deps: KbDiffDeps, s: KbDiffSuggestion): Promise<Review> {
  const research = researchRefsOf(s.kb_diff.path, s.kb_diff.after)
  const opts = deps.git ? { git: deps.git } : {}
  const unavailable: Review = { state: 'unavailable', current: null, diff: '', research }
  const found = await findKbApproval(deps.home, recordOf(s), opts)
  if (!found.ok) return unavailable
  const facts = await readKbFacts(deps.home, s.kb_diff.path, s.kb_diff.after, opts)
  if (!facts.ok) return unavailable
  const current = facts.data.current
  const diff = renderKbDiff(s.kb_diff.path, current, s.kb_diff.after)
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
  if (facts.data.base !== s.kb_diff.base) return { state: 'base_changed', current, diff, research }
  return {
    state: 'ready',
    current,
    diff,
    fingerprint: kbDiffFingerprint(recordOf(s), facts.data),
    research,
  }
}

/**
 * 驳回、取代之前的只读核对（D5）：这条建议已经写进知识库（找到批准标记）时不允许，给"补记批准"；
 * 历史对不上时请人工核对；读不到历史时可重试。
 */
export async function closableProblem(
  deps: KbDiffDeps,
  s: KbDiffSuggestion,
): Promise<Result<never> | null> {
  const found = await findKbApproval(deps.home, recordOf(s), deps.git ? { git: deps.git } : {})
  if (!found.ok) return found
  if (found.data.state === 'found') {
    return fail(
      'failure',
      'conflict',
      '这份修改已经写进知识库，只差记账，不能驳回或取代；请补记批准（用详情里的指纹再批准一次）',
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
