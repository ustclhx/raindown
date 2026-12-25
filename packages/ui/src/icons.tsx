/** @jsxImportSource react */
import type { LucideIcon } from 'lucide-react'
import BookOpen from 'lucide-react/icons/book-open'
import Bot from 'lucide-react/icons/bot'
import Box from 'lucide-react/icons/box'
import CalendarDays from 'lucide-react/icons/calendar-days'
import Check from 'lucide-react/icons/check'
import ChevronDown from 'lucide-react/icons/chevron-down'
import ChevronLeft from 'lucide-react/icons/chevron-left'
import ChevronRight from 'lucide-react/icons/chevron-right'
import CircleAlert from 'lucide-react/icons/circle-alert'
import CircleCheck from 'lucide-react/icons/circle-check'
import Info from 'lucide-react/icons/info'
import Link from 'lucide-react/icons/link'
import List from 'lucide-react/icons/list'
import LogOut from 'lucide-react/icons/log-out'
import Plus from 'lucide-react/icons/plus'
import Kanban from 'lucide-react/icons/square-kanban'
import User from 'lucide-react/icons/user'
import X from 'lucide-react/icons/x'
import { cn } from './cn.ts'

export interface IconProps {
  /** 颜色和大小，默认跟随文字颜色、16 像素。 */
  className?: string
  /** 图标单独表示意思（旁边没有文字）时写，读屏会念。 */
  label?: string
}

const icon = (Glyph: LucideIcon) =>
  function Icon({ className, label }: IconProps) {
    return (
      <Glyph
        className={cn('size-4 shrink-0', className)}
        strokeWidth={1.6}
        {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
      />
    )
  }

/** 图标只从这里取；要新的，在这里加一行。 */
export const AlertIcon = icon(CircleAlert)
export const BackIcon = icon(ChevronLeft)
export const BoardIcon = icon(Kanban)
export const BotIcon = icon(Bot)
export const CheckIcon = icon(Check)
export const CloseIcon = icon(X)
export const DoneIcon = icon(CircleCheck)
export const ExpandIcon = icon(ChevronRight)
export const InfoIcon = icon(Info)
export const KnowledgeIcon = icon(BookOpen)
export const LinkIcon = icon(Link)
export const ListIcon = icon(List)
export const LogOutIcon = icon(LogOut)
export const PlusIcon = icon(Plus)
export const ProjectIcon = icon(Box)
export const ReportIcon = icon(CalendarDays)
export const SelectIcon = icon(ChevronDown)
export const UserIcon = icon(User)
