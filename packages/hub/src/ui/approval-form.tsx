import { Button, Field, Textarea } from '@raindown/ui'
import type { FC } from 'react'
import { textareaValue } from './render.ts'

const REASON = '驳回理由（可不填）'

/**
 * 工具要你批准时的两个按钮（全部提醒、任务页共用）：驳回旁边可以写理由，理由会转给它；批准时不带。
 * 两张表单各交各的（“批准”用 `form` 指到自己那张），没有脚本也能用。
 */
export const ApprovalForm: FC<{
  /** 同一页上不重复。 */
  id: string
  action: string
  /** 放"批准还是驳回"的字段名和放理由的字段名。 */
  kindName: string
  textName: string
  fields?: Record<string, string | number>
  /** 没交成时填回去的理由。 */
  draft?: string | undefined
}> = ({ id, action, kindName, textName, fields = {}, draft }) => {
  const approve = `${id}-approve`
  const hidden = (kind: 'approve' | 'deny') => (
    <>
      {Object.entries(fields).map(([k, v]) => (
        <input key={k} type="hidden" name={k} value={v} />
      ))}
      <input type="hidden" name={kindName} value={kind} />
    </>
  )
  const form = { method: 'post', action, encType: 'multipart/form-data' } as const
  return (
    <div>
      <form {...form} id={approve} data-form="approve">
        {hidden('approve')}
      </form>
      <form {...form} data-form="deny" className="flex flex-col gap-2 sm:flex-row sm:items-end">
        {hidden('deny')}
        <Field
          id={id}
          label={<span className="sr-only">{REASON}</span>}
          className="gap-0 sm:flex-1"
        >
          <Textarea
            name={textName}
            rows={1}
            maxLength={16_384}
            defaultValue={textareaValue(draft ?? '')}
            placeholder={REASON}
          />
        </Field>
        <div className="flex gap-2">
          <Button className="flex-1 sm:flex-none">驳回</Button>
          <Button variant="primary" form={approve} className="flex-1 sm:flex-none">
            批准
          </Button>
        </div>
      </form>
    </div>
  )
}
