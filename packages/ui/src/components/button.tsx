/** @jsxImportSource react */
import { Button as ButtonPrimitive } from '@base-ui/react/button'
import { cva } from 'class-variance-authority'
import type { ReactNode } from 'react'
import { cn } from '../cn.ts'

const buttonVariants = cva(
  'inline-flex shrink-0 cursor-pointer items-center justify-center rounded-control border border-transparent font-medium whitespace-nowrap no-underline select-none focus-ring disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50',
  {
    variants: {
      variant: {
        primary: 'bg-primary text-primary-foreground hover:opacity-90',
        outline: 'border-border-strong bg-card text-foreground hover:bg-muted',
        ghost: 'bg-transparent text-foreground hover:bg-muted',
        danger: 'bg-destructive text-destructive-foreground hover:opacity-90',
      },
      size: {
        default: 'h-control gap-1.5 px-3 text-body touch:h-touch',
        sm: 'h-control-sm gap-1.5 px-3 text-note touch-target',
      },
      icon: { true: 'px-0', false: '' },
    },
    compoundVariants: [
      { icon: true, size: 'default', className: 'w-control touch:w-touch' },
      { icon: true, size: 'sm', className: 'w-control-sm' },
    ],
  },
)

/** 外观：主要操作（一处一个）、次要操作、不抢眼的、危险且不能恢复的。 */
export type ButtonVariant = 'primary' | 'outline' | 'ghost' | 'danger'
/** 36 像素；`sm` 32 像素，放在行里或工具条里。 */
export type ButtonSize = 'default' | 'sm'

interface ButtonLook {
  variant?: ButtonVariant
  size?: ButtonSize
  /** 只有图标时必须写：读屏念它，鼠标停留时显示它。内容放图标。 */
  iconLabel?: string
  /** 只放布局类，如外边距、`w-full`。 */
  className?: string
  children: ReactNode
}

const look = ({
  variant = 'outline',
  size = 'default',
  iconLabel,
  className,
}: Omit<ButtonLook, 'children'>) => ({
  'data-slot': 'button',
  className: cn(buttonVariants({ variant, size, icon: iconLabel !== undefined }), className),
  ...(iconLabel === undefined ? {} : { 'aria-label': iconLabel, title: iconLabel }),
})

export interface ButtonProps extends ButtonLook {
  /** 默认 `submit`：页面上的按钮都是提交表单的。 */
  type?: 'submit' | 'button'
  id?: string
  /** 一个表单有几个提交按钮时，用它们区分点了哪个。 */
  name?: string
  value?: string
  /** 按钮不在表单里面时，写表单的 id。 */
  form?: string
  formAction?: string
  disabled?: boolean
}

/** 按钮的样子，给原生 `summary` 这类不能用 `Button` 的元素。 */
export const buttonLook = (variant: ButtonVariant, size: ButtonSize) =>
  cn(buttonVariants({ variant, size, icon: false }))

/** 提交表单的按钮。去别的页面用 `ButtonLink`。 */
export function Button({
  variant,
  size,
  iconLabel,
  className,
  type = 'submit',
  ...props
}: ButtonProps) {
  return (
    <ButtonPrimitive
      type={type}
      {...props}
      {...look({ variant, size, iconLabel, className } as ButtonLook)}
    />
  )
}

export interface ButtonLinkProps extends ButtonLook {
  href: string
  id?: string
  /** 在新标签页打开，用于别的网站。 */
  external?: boolean
}

/** 样子是按钮的链接：打开另一个页面。 */
export function ButtonLink({
  variant,
  size,
  iconLabel,
  className,
  external,
  ...props
}: ButtonLinkProps) {
  return (
    <a
      {...props}
      {...(external ? { target: '_blank', rel: 'noreferrer' } : {})}
      {...look({ variant, size, iconLabel, className } as ButtonLook)}
    />
  )
}
