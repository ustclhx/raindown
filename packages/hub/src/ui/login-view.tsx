import { Alert, CopyBlock } from '@raindown/ui'
import type { FC } from 'react'
import { SESSION_TTL_MS } from './sessions.ts'
import { Document } from './shell.tsx'

const DAYS = SESSION_TTL_MS / (24 * 60 * 60 * 1000)

const LOGIN_TEXT = {
  /** 打开页面时没有登录。 */
  missing: {
    title: '请运行 raindown ui 登录',
    how: '在运行 Raindown 的这台电脑上打开终端，输入下面这条命令并按回车。浏览器会自动打开并登录。',
  },
  /** 提交了操作，但没有登录。 */
  not_done: {
    title: '请运行 raindown ui 登录',
    how: '在运行 Raindown 的这台电脑上打开终端，输入下面这条命令并按回车。浏览器会自动打开并登录。',
  },
  /** 登录链接用过了、过期了，或不完整。 */
  invalid: {
    title: '登录链接无效或已过期',
    how: '一个链接只能用一次，60 秒内有效。请在终端里重新输入下面这条命令并按回车，浏览器会自动打开并登录。',
  },
} as const

/** 没有有效会话时的页面：只说怎么登录，不包含任何条目，也没有外壳。 */
export const LoginPage: FC<{ reason: keyof typeof LOGIN_TEXT }> = ({ reason }) => {
  const { title, how } = LOGIN_TEXT[reason]
  return (
    <Document title="登录" script>
      <main className="flex min-h-dvh items-center justify-center px-4 py-12">
        <div className="flex w-full max-w-dialog flex-col gap-6">
          <p className="flex items-center gap-2 text-section font-semibold">
            <img src="/ui/static/icon.svg" alt="" className="size-6" />
            Raindown
          </p>
          {reason === 'not_done' ? (
            <Alert variant="danger" title="刚才的操作没有生效">
              登录已失效，请登录后再做一次。
            </Alert>
          ) : null}
          <div className="flex flex-col gap-3">
            <h1 className="text-title font-semibold wrap-anywhere">{title}</h1>
            <p className="text-muted-foreground">{how}</p>
            <CopyBlock copy="复制命令">raindown ui</CopyBlock>
            <p className="text-note text-muted-foreground">登录一次，{DAYS} 天内有效。</p>
          </div>
        </div>
      </main>
    </Document>
  )
}
