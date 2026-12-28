import { sanitizeExternal } from '@raindown/core'
import { Button, ButtonLink, ItemRow, ItemRows } from '@raindown/ui'
import type { FC } from 'react'
import type { ConnectPendingView } from '../connect/types.ts'

/** 接入页和角色页都用的小块（add-bot-connect 第 6 块）。 */

export const CONNECT_HREF = '/ui/connect'
export const CODE_HREF = '/ui/connect/code'
/** 不用登录、自己填配置的那条路（原来的接入向导）。 */
export const MANUAL_HREF = '/ui/roles/new/start'
/** 不能登录、只能填请求头的走这里；给了 `role` 就接到它上面。 */
export const HEADER_HREF = '/ui/connect/header'
/** 填请求头接入签的凭据都写这个备注：试一试没开成时，角色页靠它认出要给哪一份补开。 */
export const HEADER_NOTE = '填请求头接入'
export const headerHref = (role: string | null) =>
  role === null ? HEADER_HREF : `${HEADER_HREF}?role=${encodeURIComponent(role)}`
export const connectHref = (code: string) => `/ui/connect/${encodeURIComponent(code)}`
export const requestHref = (id: string) => `/ui/connect/requests/${encodeURIComponent(id)}`

/** 生成一段话；给了 `role` 就接到它上面，给了 `replaces` 就换掉那一段。 */
export const CreateForm: FC<{
  label: string
  role?: string | null
  replaces?: string
  primary?: boolean
}> = ({ label, role, replaces, primary = false }) => (
  <form method="post" action={CONNECT_HREF} data-form="connect-create">
    {role ? <input type="hidden" name="role" value={role} /> : null}
    {replaces ? <input type="hidden" name="replaces" value={replaces} /> : null}
    <Button variant={primary ? 'primary' : 'outline'}>{label}</Button>
  </form>
)

/** 登录的连接为什么断了。 */
export const ENDED_TEXT = {
  reused: '登录信息被重复使用，已断开，请重新登录。',
  expired: '太久没有用，登录已过期，请重新登录。',
} as const

/** 还剩多久：不到一分钟也写 1 分钟，免得写成 0。 */
export const timeLeft = (iso: string, now: number) =>
  `还剩 ${Math.max(1, Math.ceil((Date.parse(iso) - now) / 60_000))} 分钟`

/** 一份等着处理的申请；名字已清洗、遮蔽过。 */
export type PendingItem =
  | {
      mode: 'browser'
      id: string
      /** 它自称的名字。 */
      client: string
      /** 要接到哪个已有的角色，写它的名字；新接的为 null。 */
      role: string | null
      expires_at: string
    }
  /** 等着输核对码的：几个都只有一条，去的是同一页。 */
  | { mode: 'code' }

/** 有申请时的入口。等着输核对码的只引到输入页，不带编号，也不带核对码。 */
export const PendingRequests: FC<{ items: PendingItem[]; now: number }> = ({ items, now }) =>
  items.length === 0 ? null : (
    <ItemRows data-section="connect-pending">
      {items.map((p, i) =>
        p.mode === 'code' ? (
          <ItemRow
            key={i}
            data-pending="code"
            title="有一个 bot 在等你输入核对码"
            action={<ButtonLink href={CODE_HREF}>输入核对码</ButtonLink>}
          />
        ) : (
          <ItemRow
            key={i}
            data-pending="browser"
            title={
              p.role === null
                ? '有一个 bot 想接入，等你批准'
                : `有一个 bot 想接到“${p.role}”，等你批准`
            }
            meta={
              <p className="text-note wrap-anywhere text-muted-foreground">
                它自称 {p.client} · {timeLeft(p.expires_at, now)}
              </p>
            }
            action={<ButtonLink href={requestHref(p.id)}>去看看</ButtonLink>}
          />
        ),
      )}
    </ItemRows>
  )

const CLIENT_NAME_MAX = 80

/** bot 自己报的名字：清掉看不见的字符、遮住像密钥的、截短；空的写明没有写。 */
export const clientName = (raw: string, hide: (text: string) => string): string => {
  const name = hide(sanitizeExternal(raw)).replace(/\s+/g, ' ').trim()
  const chars = [...name]
  if (chars.length === 0) return '（没有写名字）'
  return chars.length > CLIENT_NAME_MAX ? `${chars.slice(0, CLIENT_NAME_MAX).join('')}…` : name
}

/** 还没处理的申请换成页面上的入口。 */
export const pendingItems = (
  pending: readonly ConnectPendingView[],
  names: ReadonlyMap<string, string>,
  hide: (text: string) => string,
): PendingItem[] => [
  ...pending
    .filter((p) => p.mode === 'browser')
    .map((p) => ({
      mode: 'browser' as const,
      id: p.id,
      client: clientName(p.client.name, hide),
      role: p.role === null ? null : (names.get(p.role) ?? p.role),
      expires_at: p.expires_at,
    })),
  ...(pending.some((p) => p.mode === 'code') ? [{ mode: 'code' as const }] : []),
]
