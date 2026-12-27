import type { ReactNode } from 'react'
import { cn } from '../cn.ts'
import { Button } from '../components/button.tsx'
import { Field } from '../components/field.tsx'
import type { SelectOption } from '../components/select.tsx'
import { Textarea } from '../components/textarea.tsx'
import { Select } from './interactive.tsx'
import type { DataAttributes } from './page.tsx'

export interface ChatBubbleProps extends DataAttributes {
  /** 本人说的靠右，别人说的靠左。 */
  mine: boolean
  /** 上面一行：谁说的、发给谁、什么时候，用 `MetaLine`。 */
  meta: ReactNode
  /** 这一句能做的，排在下面。 */
  actions?: ReactNode
  children: ReactNode
}

/** 对话里的一句。 */
export const ChatBubble = ({ mine, meta, actions, children, ...data }: ChatBubbleProps) => (
  <div
    {...data}
    className={cn('flex w-full min-w-0 flex-col gap-1', mine ? 'items-end pl-12' : 'items-start')}
  >
    {meta}
    <div
      className={cn(
        'max-w-form min-w-0 rounded-card px-4 py-3 text-body wrap-anywhere text-foreground',
        mine ? 'bg-accent' : 'bg-card shadow-card',
      )}
    >
      {children}
    </div>
    {actions ? <div className="flex flex-wrap gap-1">{actions}</div> : null}
  </div>
)

const TONE = {
  quiet: cn('text-muted-foreground'),
  waiting: cn('text-waiting-text'),
  danger: cn('text-destructive'),
} as const

export interface ChatStateProps extends DataAttributes {
  /** 平常、等太久了、出错了。 */
  tone?: keyof typeof TONE
  /** 一两句话：到哪了、为什么。 */
  text: ReactNode
  /** 接着能点的。 */
  children?: ReactNode
}

/** 跟在本人的话后面：这几句到哪了。 */
export const ChatState = ({ tone = 'quiet', text, children, ...data }: ChatStateProps) => (
  <div {...data} className="flex w-full min-w-0 flex-col items-end gap-2 pl-12 text-body">
    <div className={cn('text-right wrap-anywhere', TONE[tone])}>{text}</div>
    {children ? (
      <div className="flex max-w-full flex-wrap items-start justify-end gap-2">{children}</div>
    ) : null}
  </div>
)

export interface ComposerBarProps {
  action: string
  /** 隐藏字段。 */
  hidden?: ReactNode
  /** 这张表单叫什么（见 `DraftScope`）；写了没交的字按它带回来。 */
  keep?: string
  /** 输入框上面的提醒；没有时不占地方。 */
  notice?: ReactNode
  to: { name: string; options: SelectOption[]; defaultValue: string }
  text: { name: string; limit: number; defaultValue?: string; placeholder?: string }
  /** 没发出去的原因。 */
  error?: ReactNode
}

/** 对话的输入框，放进 `PageBody` 的 `footer`：桌面吸底，手机在底部栏上方。上面始终写着发给谁。 */
export const ComposerBar = ({
  action,
  hidden,
  keep,
  notice,
  to,
  text,
  error,
}: ComposerBarProps) => (
  <form
    method="post"
    action={action}
    encType="multipart/form-data"
    data-form="send"
    data-keep={keep}
    className="above-tabbar sticky z-10 border-t border-border bg-background"
  >
    {hidden}
    <div className="flex w-full max-w-detail flex-col gap-2 px-4 py-3 md:px-6">
      {notice}
      <div className="flex items-center gap-2">
        <span className="shrink-0 text-body font-medium">发给：</span>
        <Select
          name={to.name}
          aria-label="发给谁"
          placeholder="请选一个 bot"
          options={to.options}
          defaultValue={to.defaultValue}
          className="max-w-dialog flex-1"
        />
      </div>
      <div className="flex items-end gap-2">
        <Field
          id="composer"
          label={<span className="sr-only">要说的话</span>}
          error={error}
          className="flex-1 gap-0"
        >
          <Textarea
            name={text.name}
            rows={2}
            maxLength={text.limit}
            {...(text.defaultValue === undefined ? {} : { defaultValue: text.defaultValue })}
            {...(text.placeholder === undefined ? {} : { placeholder: text.placeholder })}
          />
        </Field>
        <Button variant="primary">发送</Button>
      </div>
    </div>
  </form>
)
