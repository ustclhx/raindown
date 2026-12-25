import { redactSecrets } from '@raindown/core'
import type { Context, MiddlewareHandler } from 'hono'
import type { ReactNode } from 'react'
import { MessagePage } from './task-shared.tsx'

/** 浏览器打开的页面和提交的表单；脚本取的片段和 JSON 不算，它们照旧拿到原来的回应。 */
const fromBrowser = (c: Context) => (c.req.header('accept') ?? '').includes('text/html')

/**
 * 地址不存在、页面出错时，给浏览器一张说得清的页面，不露出接口的 JSON。
 * 只换掉别处都没处理的两种：没有这条路由（404），和处理时抛了错（500）。不为此登记通配路由，
 * 免得新路由漏登记也查不出来（见 `test/route-registry.test.ts`）。
 */
export function errorPages(deps: {
  authed: (c: Context) => boolean
  login: (c: Context) => Response | Promise<Response>
  show: (c: Context, node: ReactNode, status: number) => Response | Promise<Response>
  hide: (text: string) => string
}): MiddlewareHandler {
  return async (c, next) => {
    await next()
    if (!fromBrowser(c)) return
    if (c.error) {
      const read = c.req.method === 'GET'
      const title = read ? '这一页没能打开' : '这次操作出了错'
      const page = (
        <MessagePage
          current="board"
          title={title}
          data={read ? 'unchanged' : 'unknown'}
          error={{
            code: 'internal_error',
            message: title,
            problems: [
              ...(read ? ['Raindown 读取这一页时出了错。请过一会儿刷新再试。'] : []),
              `出错信息：${deps.hide(redactSecrets(c.error.message))}`,
            ],
          }}
        />
      )
      c.res = deps.authed(c) ? await deps.show(c, page, 500) : await deps.login(c)
      return
    }
    const json = !(c.res.headers.get('content-type') ?? '').includes('text/html')
    if (c.res.status !== 404 || !json) return
    c.res = deps.authed(c)
      ? await deps.show(
          c,
          <MessagePage
            current="board"
            title="没有这一页"
            data="unchanged"
            error={{
              code: 'not_found',
              message: '没有这一页',
              problems: ['地址可能写错了，或者这一页已经不在了。'],
            }}
          />,
          404,
        )
      : await deps.login(c)
  }
}
