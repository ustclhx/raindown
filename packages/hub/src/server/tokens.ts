import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, open, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  actor,
  fail,
  type HubTokenView,
  hubTokenId,
  isKeyActorName,
  isRoleActorName,
  keyActor,
  ok,
  type PrincipalKind,
  type Result,
  ROLE_TOKEN_PREFIX,
  raindownPaths,
  roleActor,
  SOURCE_KEY_TOKEN_PREFIX,
  sanitizeText,
  type TokenRoleRef,
  type TokenSourceRef,
  timestamp,
  tokenRoleRef,
  tokenSourceRef,
} from '@raindown/core'
import { z } from 'zod'

/**
 * 绑定 token、角色凭据与接入密钥的登记表（design D9；add-role-claims D3；add-observations-and-triage D4）：
 * `state/hub-tokens.json`，权限 0600。三种记录互斥：普通令牌没有 `role` 与 `source`；角色凭据只有 `role`，
 * 身份是 `role:<角色>`；接入密钥只有 `source`（签发时的数据源快照），身份是 `key:<编号>`。
 *
 * - 登记表只存编号、身份、类别、代交标记、时间、摘要与备注，不存明文；备注是自由文本，写进去之前遮蔽疑似密钥；普通令牌（以前给节点签发的）不再签发，旧记录照读，能列出、能撤销；
 *   角色凭据的明文另存在数据目录 `state/credentials/<编号>.token` 里，供本机工具配置引用；登录签发的（add-bot-connect
 *   D7）没有明文：记录上标着 `login`，这里只登记"这份还在不在"，摘要是丢弃了的随机数的，令牌在 `connect/store.ts`
 *   那份文件里；
 * - 一份凭据此刻有没有效只有一个判断（`invalidSince`）：列表、有效数、认证、撤销都按它算出来的 `revoked_at` 走；
 * - 校验时对**每一条**记录做常数时间比较，不提前退出；
 * - 写登记表、角色文件与凭据文件的操作都排在同一条写入队列里串行执行（`exclusive`），定时刷新最近使用时间
 *   也走这条队列，不会把已撤销的记录写回成有效；
 * - 签发只有落盘成功才加入可认证集合；失败时只删本次创建的文件，删不掉就报告路径；撤销先在内存中生效（立即拒绝），再落盘、再删凭据文件；
 * - 文件损坏或记录不一致时中枢拒绝启动（不静默清空，避免已撤销的记录丢失后被覆盖）；
 * - 最近使用时间只在内存中更新，最多每 30 秒落盘一次，停止时再落盘；
 * - 启动时只删凭据目录里名字严格符合本功能格式、且登记表里没有对应有效记录的文件。
 */

/** 备注的长度上限（与协议的请求体一致）。 */
const NOTE_MAX = 200

const recordSchema = z.strictObject({
  id: hubTokenId,
  actor,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  issued_at: timestamp,
  note: z.string().max(NOTE_MAX).optional(),
  last_used_at: timestamp.nullable(),
  revoked_at: timestamp.nullable(),
  role: tokenRoleRef.optional(),
  source: tokenSourceRef.optional(),
  /** 登录签发的角色凭据（add-bot-connect D7）；没有这一项就是手填的。 */
  login: z.literal(true).optional(),
  /** 填请求头接入签的（add-bot-connect D17）：和登录签发的一样，做通试一试之前不带编号只给试单。签发时由服务写。 */
  trial_first: z.literal(true).optional(),
})
type TokenRecord = z.infer<typeof recordSchema>

/**
 * 登记表的一致性（D3；add-observations-and-triage D4）：任何一条不合规都按文件损坏处理，返回问题说明。
 * 三种记录互斥，身份前缀与种类双向一致：角色凭据的身份只能是它自己的 `role:`，接入密钥只能是 `key:<编号>`，
 * 普通令牌不能用这两种前缀冒用。
 */
function recordProblem(r: TokenRecord): string | null {
  if (r.role && r.source) return `${r.id} 同时是角色凭据和接入密钥，身份前缀与种类不一致`
  if (r.login && !r.role) return `${r.id} 标着登录签发，却不是角色凭据`
  if (r.trial_first && !r.role) return `${r.id} 标着先做通试一试，却不是角色凭据`
  if (r.role) {
    if (r.actor !== roleActor(r.role.id)) return `${r.id} 的身份与所属角色不一致`
    if (r.role.delegate !== (r.role.kind === 'human')) return `${r.id} 的代交标记与类别不一致`
    return null
  }
  if (r.source) {
    return r.actor === keyActor(r.id) ? null : `${r.id} 是接入密钥，身份前缀与种类不一致`
  }
  if (isRoleActorName(r.actor)) return `${r.id} 是普通令牌，身份却是 ${r.actor}`
  if (isKeyActorName(r.actor)) return `${r.id} 是普通令牌，身份前缀与种类不一致（${r.actor}）`
  return null
}

const fileSchema = z.strictObject({ version: z.literal(1), tokens: z.array(recordSchema) })

export interface BoundIdentity {
  id: string
  actor: string
  /** 角色凭据才有：所属角色、签发时的类别与代交标记（add-role-claims D3）。 */
  role?: TokenRoleRef
  /** 接入密钥才有：签发时的数据源快照（add-observations-and-triage D4）。 */
  source?: TokenSourceRef
  /** 做通试一试之前，不带编号领取只给试单：登录签发的和填请求头接入签的（add-bot-connect D17）。 */
  trial_first?: true
}

/** 鉴权中间件需要的最小接口。 */
export interface BoundTokenLookup {
  /**
   * 未撤销且摘要匹配时返回绑定身份；否则 null（撤销与不存在不区分）。`accepts` 说这里不收，也返回 null，
   * 并且不算来过（不更新最近使用时间）。
   */
  authenticate(presented: string, accepts?: (who: BoundIdentity) => boolean): BoundIdentity | null
  /**
   * 按编号取一份仍有效的记录（角色写请求读完请求体后重新认证用，add-role-claims D5）：
   * 已撤销或不存在返回 null。不更新最近使用时间。
   */
  active(id: string): BoundIdentity | null
}

/** 撤销的结果：记录与（角色凭据的）凭据文件删没删掉。 */
export interface RevokeOutcome {
  token: HubTokenView
  /** 登录签发的没有文件，`path` 为 null。 */
  credential_file?: { path: string | null; removed: boolean }
}

/** 登录签发的凭据，令牌记在另一份文件里（add-bot-connect D7）。 */
export interface LoginRecords {
  /** 这份登录还能用返回 null；断开了、太久没用、那边没有记录的，返回从什么时候起（说不清时为 null）。 */
  stopped(id: string): { since: string | null } | null
  /**
   * 这几份刚断开：清掉它们的地址上没走完的登录，不管从哪条路断开、登记表写没写成；`saved` 时才清令牌。
   * 在写入队列里调用。
   */
  revoked(ids: readonly string[], saved: boolean): Promise<void>
}

/** 队列内的操作：只能在 `exclusive` 的回调里用，自身不再排队。 */
export interface TokenTx {
  /**
   * 签发一份角色凭据（D3 的第 2–5 步；第 1 步"核对角色"由调用方在同一个队列回调里先做）：
   * 排他写临时文件 → 改名成正式文件 → 登记表落盘 → **落盘成功后**才放进可认证集合并返回。
   * 第 2–4 步任何一步失败都删掉本次创建的文件，登记表和内存里都没有这条记录，返回"凭据未签发"。
   */
  issueRole(req: {
    role: string
    kind: PrincipalKind
    /** 签发时角色文件里的 `reads_external`（add-observations-and-triage D11）；为真时记进登记表。 */
    reads_external?: boolean
    note?: string
    trial_first?: boolean
  }): Promise<Result<IssuedRole>>
  /**
   * 签发一把接入密钥（add-observations-and-triage D4）：步骤与 `issueRole` 相同（排他写 0600 临时文件 → 改名 →
   * 登记表落盘 → 落盘成功后才能认证），登记表记录为 `{ actor: 'key:<编号>', source: 签发时的数据源快照 }`。
   * 数据源是否存在、能不能签由调用方在同一个队列回调里先核对。这是接入密钥唯一的产生途径。
   */
  issueKey(req: { source: TokenSourceRef; note?: string }): Promise<Result<IssuedRole>>
  /**
   * 撤销一组记录（D3 的同一个撤销过程）：内存 → 登记表 → 凭据文件。
   * `stopIfUnsaved` 时登记表落盘失败就不删凭据文件（删除角色按 D2 的次序停止）。
   */
  revoke(ids: readonly string[], opts?: { stopIfUnsaved?: boolean }): Promise<RevokeBatch>
  /** 登录后端用：登记表里没有的新编号，令牌表要先用它落盘。 */
  freshId(): string
  /**
   * 登录后端用（add-bot-connect D7 第 3 步）：加上一份登录签发的凭据，同时撤销同一地址旧的那几份，登记表只写一次。
   * 写不成返回 false，登记表和内存都不变。
   */
  swapLogin(req: {
    id: string
    role: string
    kind: PrincipalKind
    reads_external: boolean
    note: string
    revoke: readonly string[]
  }): Promise<boolean>
}

/** 签发成功的结果：公开视图、凭据文件位置与仅这一次的明文。 */
export interface IssuedRole {
  token: HubTokenView
  file: string
  secret: string
}

export interface RevokeBatch {
  /** 登记表是否落盘成功。 */
  saved: boolean
  outcomes: RevokeOutcome[]
}

export interface HubTokenStore extends BoundTokenLookup {
  list(): HubTokenView[]
  /** 撤销一条记录（普通令牌或角色凭据），所有撤销入口共用（D3）。 */
  revoke(id: string): Promise<Result<RevokeOutcome>>
  /** 某个角色的全部凭据记录（含已撤销的），按签发时间。 */
  roleCredentials(roleId: string): HubTokenView[]
  /** 签发给某个数据源标识的全部接入密钥记录（含已撤销的），按签发时间。 */
  sourceKeys(sourceId: string): HubTokenView[]
  /**
   * 登记表里这个角色签发时固定的事实（含已撤销的记录）：类别和能否读外部内容都取最早一条，
   * 缺字段按否。从没签发过为 null。D2 的类别依据与 add-observations-and-triage D12 的外读依据之一。
   */
  issuedEvidence(roleId: string): { kind: PrincipalKind; reads_external: boolean } | null
  /** 角色凭据文件的位置；登录签发的没有文件，先用 `loginIssued` 问。 */
  credentialPath(id: string): string
  /** 这份是不是登录签发的（add-bot-connect D7）。 */
  loginIssued(id: string): boolean
  /** 登录签发的里，已经不能用、登记表却还没写撤销的：太久没用的，和令牌表里没有的。 */
  stoppedLogins(): string[]
  /** 登录令牌对上之后，按编号取仍有效的记录，并记一次使用；撤销了或没有返回 null。 */
  use(id: string): BoundIdentity | null
  /** 在同一条写入队列里执行（D2、D3）：角色文件的增删改与凭据的撤销都在这里串行。 */
  exclusive<T>(fn: (tx: TokenTx) => Promise<T>): Promise<T>
  /**
   * 登记角色凭据撤掉时要一起做的（add-conversation D11）：在标为撤销的同一步里调用，哪条路撤的都一样。
   */
  onRoleRevoked(fn: (roleId: string) => void): void
  /** 把最近使用时间写盘并停止定时器。 */
  close(): Promise<void>
}

export interface TokenStoreOptions {
  now?: () => number
  /** 最近使用时间的落盘间隔，默认 30 秒。 */
  flushMs?: number
  /** 写登记表与凭据文件用的文件操作；测试替身用它让某一步失败或停在某一步（模拟停机）。 */
  fs?: Partial<TokenFs>
  /** 登录签发的令牌；不提供就是一份都没有。 */
  logins?: LoginRecords
}

/** 登记表与凭据文件的写入用到的文件操作。 */
export interface TokenFs {
  writeFile: typeof writeFile
  open: typeof open
  rename: typeof rename
  chmod: typeof chmod
  unlink: typeof unlink
}

export const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex')

const viewOf = (r: TokenRecord, revoked_at: string | null): HubTokenView => ({
  id: r.id,
  actor: r.actor,
  issued_at: r.issued_at,
  ...(r.note === undefined ? {} : { note: r.note }),
  last_used_at: r.last_used_at,
  revoked_at,
  ...(r.role === undefined ? {} : { role: { ...r.role } }),
  ...(r.source === undefined ? {} : { source: { ...r.source } }),
})

export const hubTokensPath = (home: string) => join(raindownPaths(home).state, 'hub-tokens.json')
/** 角色凭据文件的目录（目录 0700、文件 0600）。 */
export const credentialsDir = (home: string) => join(raindownPaths(home).state, 'credentials')
export const credentialFilePath = (home: string, id: string) =>
  join(credentialsDir(home), `${id}.token`)
/** 本功能写进凭据目录的两种文件名：正式文件 `<编号>.token` 与临时文件 `.<编号>.tmp`（角色凭据与接入密钥共用）。 */
const CREDENTIAL_FILE_RE = /^(tok_[0-9a-f]{12})\.token$|^\.(tok_[0-9a-f]{12})\.tmp$/

const REAL_FS: TokenFs = { writeFile, open, rename, chmod, unlink }

/**
 * 先写 0600 临时文件再原子改名，最后再 chmod 一次（防止既有文件权限过宽）。改名成功就算落盘：
 * 之后的 chmod 失败不报错（新文件本来就按 0600 创建），否则调用方会把已落盘的内容当成没写进去。
 */
export async function writeAtomic(
  fs: Pick<TokenFs, 'writeFile' | 'rename' | 'chmod' | 'unlink'>,
  path: string,
  content: string,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  try {
    await fs.writeFile(tmp, content, { flag: 'wx', mode: 0o600 })
    await fs.rename(tmp, path)
  } catch (err) {
    await fs.unlink(tmp).catch(() => {})
    throw err
  }
  await fs.chmod(path, 0o600).catch(() => {})
}

/** 签发失败的统一返回（D3）：写明凭据未签发；不带明文、摘要和底层错误原文。 */
const notIssued = (why: string) =>
  fail('failure', 'credential_not_issued', `凭据未签发：${why}。没有留下任何记录，可以直接重试`)

/** 签发失败、本次写出的文件又没能删掉：如实报告文件路径，请使用者先删再重试（不带系统错误原文）。 */
const notIssuedLeftover = (why: string, path: string) =>
  fail(
    'failure',
    'credential_not_issued',
    `凭据未签发（${why}），登记表没有新增记录。以下文件没能删除，请先手动删除，再重试。\n${path}`,
    { files_not_removed: [path] },
  )

/** 备注是自由文本：写进登记表之前按自由文本规则遮蔽疑似密钥，长度上限不变（D3）。 */
const cleanNote = (note: string | undefined) =>
  note === undefined ? {} : { note: sanitizeText(note, NOTE_MAX) }

const corrupt = (path: string, why?: string) =>
  fail(
    'failure',
    'invalid_hub_tokens',
    why
      ? `${path} 里有不允许的记录：${why}。角色身份只能由角色凭据认定，接入密钥身份只能由接入密钥认定（以前可以签发身份为 role:… 的普通令牌）；请从这个文件里删掉这些记录（或移走整个文件，之后重新签发需要的令牌）再启动中枢`
      : `${path} 无法读取或格式不合法；请修复或移走该文件后再启动中枢`,
  )

/**
 * 已不再支持的远程令牌记录（add-bot-access D5）：登记表的严格校验不认识 `remote` 字段，带它的记录
 * （不论值、是否已撤销）一律让校验失败。这里只在诊断时按问题路径（`tokens[<序号>]` 上多出的 `remote`）
 * 取出那几条记录，只列出能通过编号校验的编号，其余按序号说明；不做兼容解析、不改写登记表。
 *
 * 必须删整条记录、不能只删字段：只删字段的话，原来在本机端口被拒的旧凭据会变成可用的普通令牌。
 */
function remoteRecords(raw: unknown, error: z.ZodError): string[] {
  const tokens = (raw as { tokens?: unknown } | null)?.tokens
  const found: string[] = []
  for (const issue of error.issues) {
    if (issue.code !== 'unrecognized_keys' || !issue.keys.includes('remote')) continue
    const [top, index, ...rest] = issue.path
    if (top !== 'tokens' || typeof index !== 'number' || rest.length > 0) continue
    const record = Array.isArray(tokens)
      ? (tokens[index] as { id?: unknown } | undefined)
      : undefined
    const id = hubTokenId.safeParse(record?.id)
    const label = id.success ? id.data : `第 ${index + 1} 条（编号不合法）`
    if (!found.includes(label)) found.push(label)
  }
  return found
}

const remoteRecordsFound = (path: string, labels: readonly string[]) =>
  fail(
    'failure',
    'invalid_hub_tokens',
    `${path} 里有已不再支持的远程令牌记录：${labels.join('、')}。中枢已不再支持远程令牌，这些记录不能再用，中枢没有改动这个文件。` +
      '请先备份这个文件，再把这几条记录整条删掉后启动中枢；确实还需要的，按现在的规则重新签发',
    { records: [...labels] },
  )

/** 启动清理：只删名字严格符合本功能格式、且登记表里没有对应有效记录的凭据文件。 */
async function cleanCredentials(home: string, records: readonly TokenRecord[]): Promise<void> {
  let names: string[]
  try {
    names = await readdir(credentialsDir(home))
  } catch {
    return
  }
  const valid = new Set(
    records.filter((r) => (r.role || r.source) && r.revoked_at === null).map((r) => r.id),
  )
  for (const name of names) {
    const m = CREDENTIAL_FILE_RE.exec(name)
    const id = m?.[1] ?? m?.[2]
    if (id && !valid.has(id)) await unlink(join(credentialsDir(home), name)).catch(() => {})
  }
}

/**
 * 只读地读取并严格校验登记表（add-bot-access D5）：不存在返回 null；不合规返回与启动时相同的诊断。
 * 不改权限、不清理凭据文件、不写任何东西。中枢在拿单实例锁之前先用它预检（见 `startHub`），
 * 持锁后 `openTokenStore` 仍以当时的文件为准再读一次。
 */
export async function readTokenRegistry(home: string): Promise<Result<TokenRecord[] | null>> {
  const path = hubTokensPath(home)
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? ok(null) : corrupt(path)
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return corrupt(path)
  }
  const parsed = fileSchema.safeParse(raw)
  if (!parsed.success) {
    const remote = remoteRecords(raw, parsed.error)
    return remote.length > 0 ? remoteRecordsFound(path, remote) : corrupt(path)
  }
  const problems = parsed.data.tokens.map(recordProblem).filter((p) => p !== null)
  if (problems.length > 0) return corrupt(path, problems.join('；'))
  return ok(parsed.data.tokens)
}

export async function openTokenStore(
  home: string,
  opts: TokenStoreOptions = {},
): Promise<Result<HubTokenStore>> {
  const path = hubTokensPath(home)
  const now = opts.now ?? Date.now
  const fs: TokenFs = { ...REAL_FS, ...opts.fs }
  const iso = () => new Date(now()).toISOString()
  const read = await readTokenRegistry(home)
  if (!read.ok) return read
  const records0 = read.data
  let records: TokenRecord[] = records0 ?? []
  const loginIssued = (id: string) => records.find((r) => r.id === id)?.login === true
  /** 从什么时候起无效；此刻有效为 null。有效与否只在这里判断。 */
  const invalidSince = (r: TokenRecord): string | null => {
    if (r.revoked_at !== null || !r.login) return r.revoked_at
    const stopped = opts.logins ? opts.logins.stopped(r.id) : { since: null }
    return stopped === null ? null : (stopped.since ?? r.last_used_at ?? r.issued_at)
  }
  const view = (r: TokenRecord) => viewOf(r, invalidSince(r))
  // 校验通过之后才收紧权限：拒绝启动时登记表的内容和权限都不变。
  if (records0 !== null) {
    try {
      await chmod(path, 0o600)
    } catch {
      return corrupt(path)
    }
  }
  await cleanCredentials(home, records)

  let chain: Promise<unknown> = Promise.resolve()
  /** 唯一的写入队列：排在前面的操作结束（成功或失败）后才开始下一个。 */
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn)
    chain = next.catch(() => {})
    return next
  }
  /** 只在队列里调用：把给定的记录（缺省为内存中的最新状态）整体写盘。 */
  const writeNow = (list: readonly TokenRecord[] = records) =>
    writeAtomic(fs, path, `${JSON.stringify({ version: 1, tokens: list }, null, 2)}\n`)
  let dirty = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const scheduleFlush = () => {
    dirty = true
    if (timer) return
    timer = setTimeout(() => {
      timer = undefined
      if (!dirty) return
      dirty = false
      void enqueue(() => writeNow()).catch(() => {
        dirty = true
      })
    }, opts.flushMs ?? 30_000)
    timer.unref?.()
  }

  /** 角色凭据撤掉时要一起做的；撤销的每条路（撤一份、删角色、断开、重新登录、过期收拾）都会叫到。 */
  let roleRevoked: (roleId: string) => void = () => {}
  const tellRevoked = (found: readonly TokenRecord[]) => {
    for (const id of new Set(found.flatMap((r) => (r.role ? [r.role.id] : [])))) roleRevoked(id)
  }
  /** 撤销的第 1 步：在内存里标为撤销，之后带旧值请求一律 401。 */
  const markRevoked = (found: readonly TokenRecord[]) => {
    const at = iso()
    const now1 = found.filter((r) => r.revoked_at === null)
    for (const r of now1) r.revoked_at = at
    tellRevoked(now1)
  }
  /** 撤销的第 2、3 步（在队列里执行）：落盘登记表，再删角色凭据文件（不存在不算错）。 */
  const finishRevoke = async (
    found: readonly TokenRecord[],
    stopIfUnsaved: boolean,
  ): Promise<RevokeBatch> => {
    let saved = true
    try {
      await writeNow()
    } catch {
      saved = false
    }
    const outcomes: RevokeOutcome[] = []
    for (const r of found) {
      // 普通令牌没有明文文件；角色凭据与接入密钥的明文文件按同一规则删（D3；add-observations-and-triage D4）。
      if ((!r.role && !r.source) || (!saved && stopIfUnsaved)) {
        outcomes.push({ token: view(r) })
        continue
      }
      if (r.login) {
        outcomes.push({ token: view(r), credential_file: { path: null, removed: true } })
        continue
      }
      const file = credentialFilePath(home, r.id)
      let removed = true
      try {
        await unlink(file)
      } catch (err) {
        removed = (err as NodeJS.ErrnoException).code === 'ENOENT'
      }
      outcomes.push({ token: view(r), credential_file: { path: file, removed } })
    }
    const logins = found.filter((r) => r.login).map((r) => r.id)
    if (logins.length > 0) await opts.logins?.revoked(logins, saved)
    return { saved, outcomes }
  }

  /** 新编号：登记表里没有的 `tok_` 加 12 位十六进制。 */
  const freshId = () => {
    let id: string
    do id = `tok_${randomBytes(6).toString('hex')}`
    while (records.some((r) => r.id === id))
    return id
  }

  /**
   * 签发一份带明文文件的凭据（角色凭据与接入密钥共用，add-role-claims D3 的第 2–5 步）：
   * 排他写临时文件 → 改名成正式文件 → 登记表落盘 → 落盘成功后才放进可认证集合并返回。
   * 第 2–4 步任何一步失败都删掉本次创建的文件，登记表和内存里都没有这条记录。
   */
  const issueWithFile = async (
    prefix: string,
    build: (id: string, secret: string) => TokenRecord,
  ): Promise<Result<IssuedRole>> => {
    const dir = credentialsDir(home)
    const id = freshId()
    const secret = `${prefix}${randomBytes(32).toString('base64url')}`
    const tmp = join(dir, `.${id}.tmp`)
    const file = credentialFilePath(home, id)
    const dirProblem = `没能在 ${dir} 里写凭据文件，请检查这个目录的权限`
    /** 本次创建、失败时要删掉的文件：独占创建成功后才有，改名后换成正式文件。 */
    let owned: string | null = null
    /** 失败收尾：删掉本次创建的文件；只有"已经不在"算删掉，删不掉就如实报告路径。 */
    const abort = async (why: string) => {
      if (owned === null) return notIssued(why)
      try {
        await fs.unlink(owned)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return notIssuedLeftover(why, owned)
      }
      return notIssued(why)
    }
    // 第 2 步：目录 0700；明文排他写进临时文件（0600）。建目录、独占创建失败时还没有本次的文件，
    // 同名文件（如果有）不是这次创建的，不删。
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await fs.chmod(dir, 0o700)
    } catch {
      return notIssued(dirProblem)
    }
    let handle: Awaited<ReturnType<typeof open>>
    try {
      handle = await fs.open(tmp, 'wx', 0o600)
    } catch {
      return notIssued(dirProblem)
    }
    owned = tmp
    try {
      await handle.writeFile(`${secret}\n`)
    } catch {
      await handle.close().catch(() => {})
      return abort(dirProblem)
    }
    try {
      await handle.close()
    } catch {
      return abort(dirProblem)
    }
    // 第 3 步：改名成正式文件。
    try {
      await fs.rename(tmp, file)
    } catch {
      return abort(dirProblem)
    }
    owned = file
    const record = build(id, secret)
    // 第 4 步：登记表落盘（内存里的记录还没变）。
    try {
      await writeNow([...records, record])
    } catch {
      return abort('没能写进登记表')
    }
    // 第 5 步：落盘成功后才放进可认证集合。
    records = [...records, record]
    return ok({ token: view(record), file, secret })
  }

  const tx: TokenTx = {
    issueRole: (req) =>
      issueWithFile(ROLE_TOKEN_PREFIX, (id, secret) => ({
        id,
        actor: roleActor(req.role),
        sha256: sha256Hex(secret),
        issued_at: iso(),
        ...cleanNote(req.note),
        last_used_at: null,
        revoked_at: null,
        role: {
          id: req.role,
          kind: req.kind,
          delegate: req.kind === 'human',
          ...(req.reads_external === true ? { reads_external: true } : {}),
        },
        ...(req.trial_first ? { trial_first: true as const } : {}),
      })),

    issueKey: (req) =>
      issueWithFile(SOURCE_KEY_TOKEN_PREFIX, (id, secret) => ({
        id,
        actor: keyActor(id),
        sha256: sha256Hex(secret),
        issued_at: iso(),
        ...cleanNote(req.note),
        last_used_at: null,
        revoked_at: null,
        source: { id: req.source.id, workspace: req.source.workspace, origin: req.source.origin },
      })),

    async revoke(ids, o = {}) {
      const found = records.filter((r) => ids.includes(r.id))
      markRevoked(found)
      return finishRevoke(found, o.stopIfUnsaved === true)
    },

    freshId,

    async swapLogin(req) {
      const at = iso()
      const old = new Set(req.revoke)
      const next: TokenRecord[] = [
        ...records.map((r) =>
          old.has(r.id) && r.revoked_at === null ? { ...r, revoked_at: at } : r,
        ),
        {
          id: req.id,
          actor: roleActor(req.role),
          // 生成后即丢弃：这份登记自己不能拿来认证。
          sha256: sha256Hex(randomBytes(32).toString('hex')),
          issued_at: at,
          ...cleanNote(req.note),
          last_used_at: null,
          revoked_at: null,
          role: {
            id: req.role,
            kind: req.kind,
            delegate: req.kind === 'human',
            ...(req.reads_external ? { reads_external: true } : {}),
          },
          login: true,
        },
      ]
      try {
        await writeNow(next)
      } catch {
        return false
      }
      // 写的时候别处可能撤销了某一份：那是改在原对象上的，换过去时带上。
      records = next.map((r) => {
        const live = records.find((x) => x.id === r.id)
        return live && live.revoked_at !== null ? live : r
      })
      tellRevoked(records.filter((r) => old.has(r.id) && r.revoked_at === at))
      return true
    },
  }

  const identity = (r: TokenRecord): BoundIdentity => ({
    id: r.id,
    actor: r.actor,
    ...(r.role ? { role: { ...r.role } } : {}),
    ...(r.source ? { source: { ...r.source } } : {}),
    ...(r.login || r.trial_first ? { trial_first: true as const } : {}),
  })

  return ok({
    active(id) {
      const r = records.find((x) => x.id === id)
      return r && invalidSince(r) === null ? identity(r) : null
    },

    loginIssued,

    onRoleRevoked(fn) {
      roleRevoked = fn
    },

    stoppedLogins: () =>
      records
        .filter((r) => r.login && r.revoked_at === null && invalidSince(r) !== null)
        .map((r) => r.id),

    use(id) {
      const r = records.find((x) => x.id === id)
      if (!r || invalidSince(r) !== null) return null
      r.last_used_at = iso()
      scheduleFlush()
      return identity(r)
    },

    authenticate(presented, accepts) {
      const digest = createHash('sha256').update(presented).digest()
      let found: TokenRecord | null = null
      for (const r of records) {
        // 每条都比较，不因命中而提前结束；撤销的记录也参与比较，结果再按撤销状态过滤。
        const equal = timingSafeEqual(Buffer.from(r.sha256, 'hex'), digest)
        if (equal && found === null) found = r
      }
      if (!found || invalidSince(found) !== null) return null
      const who = identity(found)
      if (accepts?.(who) === false) return null
      found.last_used_at = iso()
      scheduleFlush()
      return who
    },

    list: () => records.map(view),

    async revoke(id) {
      const record = records.find((r) => r.id === id)
      if (!record) return fail('failure', 'not_found', `没有这个 token：${id}`)
      // 先在内存中撤销：即使后面排队或写盘失败，本进程也立即拒绝该 token。
      markRevoked([record])
      const batch = await enqueue(() => finishRevoke([record], false))
      const outcome = batch.outcomes[0] as RevokeOutcome
      if (!batch.saved) {
        return fail(
          'failure',
          'hub_tokens_write_failed',
          '已在本次运行中失效，但没能写进登记表，中枢重启后可能恢复，请重试撤销',
          outcome,
        )
      }
      return ok(outcome)
    },

    roleCredentials: (roleId) => records.filter((r) => r.role?.id === roleId).map(view),

    sourceKeys: (sourceId) => records.filter((r) => r.source?.id === sourceId).map(view),

    issuedEvidence: (roleId) => {
      const first = records.find((r) => r.role?.id === roleId)?.role
      if (!first) return null
      return { kind: first.kind, reads_external: first.reads_external ?? false }
    },

    credentialPath: (id) => credentialFilePath(home, id),

    exclusive: (fn) => enqueue(() => fn(tx)),

    async close() {
      if (timer) clearTimeout(timer)
      timer = undefined
      if (dirty) {
        dirty = false
        await enqueue(() => writeNow()).catch(() => {})
      }
      await chain
    },
  })
}
