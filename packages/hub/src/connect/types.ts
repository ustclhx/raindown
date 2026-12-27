import type { Capability, PrincipalKind, RemoveRoleData, Result } from '@raindown/core'

/**
 * 登录接入：登录后端与页面之间唯一的接口（add-bot-connect"接口"一节）。
 *
 * 会话编号 `sessionId` 是本人这次网页登录的会话；核对码方式的申请只归输对它的那个会话。
 * 返回 `Promise` 的动作都排在登记表的写入队列里，轮到时才核对有效期、会话和地址；同步的查询只把过期的
 * 过滤掉、当成没有，不改任何东西。
 *
 * 出错统一用这几个码，页面按码写文字，不显示底层说明：
 *
 * | 码 | 什么时候 |
 * |---|---|
 * | `connect_address_invalid` | `replaces` 指的地址不存在、已经批准或已经作废 |
 * | `connect_request_gone` | 申请处理过、过期、不归这个会话；核对码不对；输错太多次被锁住，此时 `details.retry_at` 是解锁时间 |
 * | `role_not_found` | 给已有角色生成地址、批准或断开时，角色已经不在 |
 * | `invalid_arguments` | `ApproveInput.kind` 与申请不符：已有角色的只能 `existing`，新接的只能 `new`；或者 `replaces` 的地址要接的角色和这次给的 `role` 不同（旧地址照旧能用） |
 * | `invalid_role`、`unknown_workspace` | 批准时建不成角色，说明与 `POST /v1/roles` 相同；申请还在，改好可以再点 |
 */
export interface ConnectService {
  /**
   * 生成一个专用地址；给了 `role` 就只能接到它上面。`replaces` 只能是没批准的地址，成功后它作废，
   * 新地址沿用它要接的角色：只给 `replaces` 就够，另给 `role` 时必须相同。
   */
  createAddress(opts: { role?: string; replaces?: string }): Promise<Result<ConnectAddressView>>
  /** 从没有过的码返回 null；过期的、被替换的返回 `closed`。 */
  address(code: string): ConnectAddressView | null
  /** 还没处理的申请，给接入页和角色列表放入口用。 */
  pending(): ConnectPendingView[]
  /** 不在了，或者是核对码方式而不是输对的那个会话，都返回 null。 */
  request(id: string, sessionId: string): ConnectRequestView | null
  /**
   * 这个会话刚批准过的申请（10 分钟内）：接的是哪个专用地址。别的会话批准的、没批准过的都是 null。
   * 连点两下、退回去再点时，好说明已经批准过了；授权码不再给第二遍。
   */
  approved(id: string, sessionId: string): string | null
  /** 不分大小写、忽略短横线和空格。同一会话 10 分钟内输错 5 次，锁 10 分钟；同一会话再输一次对的返回同一张。 */
  enterCode(userCode: string, sessionId: string): Promise<Result<ConnectRequestView>>
  approve(id: string, input: ApproveInput, sessionId: string): Promise<Result<ApproveOutcome>>
  /** `notify` 是"告诉它已拒绝"的链接，使用者点了才过去；核对码方式没有回跳，为 null。 */
  deny(
    id: string,
    sessionId: string,
  ): Promise<Result<{ notify: { host: string; url: string } | null }>>
  /**
   * 断开这个角色的全部连接（D1）：在登记表的同一次排队里撤销它的全部凭据（登录的和手填的），清掉绑到它的
   * 和只给它留的地址上没走完的申请、授权码和核对码。角色、任务、地址的绑定都留着。没有凭据时也照样清，不算出错。
   */
  disconnectAll(role: string): Promise<Result<DisconnectAllOutcome>>
  /** 这个角色登录签发、没有撤销的凭据；因重复使用或太久没用而断开的也在，`ended` 写原因。 */
  logins(role: string): LoginView[]
}

/** 专用地址：`open` 等人来接，`bound` 已经绑定一个角色，`closed` 不能再用。 */
export interface ConnectAddressView {
  code: string
  /** 完整的专用地址，固定用 `127.0.0.1`。 */
  url: string
  state: 'open' | 'bound' | 'closed'
  /** `open` 时不为空，表示这个地址只能接到它上面。 */
  role: string | null
  /** 只有 `open` 有。 */
  expires_at: string | null
  /** 批准了、授权码或核对码还没过期，等客户端来换令牌；换到一半也算。中枢重启、断开之后就没有了。 */
  awaiting_login: boolean
}

export type ConnectPendingView =
  | {
      mode: 'browser'
      id: string
      client: { name: string; verified_host: string | null }
      role: string | null
      expires_at: string
    }
  /** 核对码方式：没有编号、没有核对码，只能引到输入页（D6）；输对之后也不变。 */
  | { mode: 'code'; expires_at: string }

export interface ConnectRequestView {
  id: string
  /** 申请用的是哪个专用地址。 */
  code: string
  expires_at: string
  mode: 'browser' | 'code'
  client: {
    /** 客户端自称的名字。 */
    name: string
    /** 核对过的元数据文档主机名；没核对过身份为 null。 */
    verified_host: string | null
  }
  /** 批准后回到哪里；`local` 表示这台电脑上的程序。核对码方式为 null。 */
  return_to: { host: string; local: boolean } | null
  /** 核对码（`BDF-KMP` 这种写法）；浏览器方式为 null。 */
  user_code: string | null
  /** 不为空就是已有的角色重新登录或换平台，只能确认或拒绝。 */
  role: string | null
}

export type ApproveInput =
  | {
      kind: 'new'
      name: string
      workspaces: string[]
      can: Capability[]
      principal_kind: PrincipalKind
      reads_external: boolean
    }
  | { kind: 'existing' }

export interface ApproveOutcome {
  /** 接到了哪个角色。 */
  role: string | null
  /** `redirect`：经站内中间页回到客户端；`wait`：核对码方式，等客户端自己来取。 */
  next: { kind: 'redirect'; url: string } | { kind: 'wait' }
}

/** 与删角色的返回同一种形状。 */
export type DisconnectAllOutcome = {
  role: string
} & Pick<
  RemoveRoleData,
  /** 这次撤销的凭据编号，几份就是几个；本来就没有凭据时为空。 */
  | 'revoked'
  /** 没能删掉的凭据文件（只有手填的才有文件）。 */
  | 'files_not_removed'
  /** 角色手里的任务；这次没有撤掉任何凭据时为空。 */
  | 'affected'
>

export interface LoginView {
  credential_id: string
  client_name: string
  /** 在哪个专用地址上登录的。 */
  code: string
  connected_at: string
  last_used_at: string | null
  /** 绑定这份凭据的最近一轮试单；没有为 null。角色有几个连接时各看各的（D17）。 */
  trial_run_id: string | null
  /** `reused`：登录信息被重复使用；`expired`：太久没用。null 表示还能用。 */
  ended: 'reused' | 'expired' | null
}

/**
 * 登录开不了头时的出错页。登录后端（第 3 块）只跳到 `connectProblemPath(原因)`，不带任何请求内容；
 * 页面（第 6 块）按原因写固定文字和 `next` 说的出路，不需要登录、不读会话、不显示登录状态，
 * 防嵌入的响应头与其他页相同；表外的原因一律 404。
 */
export const CONNECT_PROBLEMS = {
  /** 接入地址不存在、过期或已经换掉：重新生成一段话。 */
  'address-unavailable': { next: 'regenerate' },
  /** 没能核对工具的身份（网络取不到）：重试，仍然失败可以手动填写。 */
  'identity-unreachable': { next: 'retry' },
  /** 工具给出的身份不合格：手动填写。 */
  'identity-rejected': { next: 'manual' },
  /** 回跳地址不对，或与登记的不一样：手动填写。 */
  'return-address': { next: 'manual' },
  /** 请求缺了必需的部分，或写法不支持：重试，仍然失败可以手动填写。 */
  'request-incomplete': { next: 'retry' },
} as const satisfies Record<string, { next: 'regenerate' | 'retry' | 'manual' }>
export type ConnectProblem = keyof typeof CONNECT_PROBLEMS

export const CONNECT_PROBLEM_PATH = '/ui/connect/problem/:reason'
export const connectProblemPath = (reason: ConnectProblem): string =>
  CONNECT_PROBLEM_PATH.replace(':reason', reason)
/** 地址里的原因认不认得；不认得的页面回 404。 */
export const isConnectProblem = (reason: string): reason is ConnectProblem =>
  Object.hasOwn(CONNECT_PROBLEMS, reason)
