/** `@raindown/ui` 对外的唯一入口：页面只从这里取组件。 */
export { cn } from './cn.ts'
export { Alert, type AlertProps } from './components/alert.tsx'
export type { AlertDialogProps } from './components/alert-dialog.tsx'
export { Badge, type BadgeProps } from './components/badge.tsx'
export {
  Button,
  ButtonLink,
  type ButtonLinkProps,
  type ButtonProps,
  type ButtonSize,
  type ButtonVariant,
} from './components/button.tsx'
export {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  type CardHeaderProps,
} from './components/card.tsx'
export { Checkbox, type CheckboxProps } from './components/checkbox.tsx'
export { Disclosure, type DisclosureProps } from './components/disclosure.tsx'
export { Field, type FieldProps } from './components/field.tsx'
export { Input, type InputProps } from './components/input.tsx'
export { Label, type LabelProps } from './components/label.tsx'
export { RadioGroup, type RadioGroupProps } from './components/radio-group.tsx'
export { Segmented, type SegmentedProps } from './components/segmented.tsx'
export type { SelectGroup, SelectOption } from './components/select.tsx'
export {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  type TableProps,
  TableRow,
} from './components/table.tsx'
export { Textarea, type TextareaProps } from './components/textarea.tsx'
export * from './icons.tsx'
export type { Mark, Marked } from './marks.ts'
export {
  AppShell,
  type AppShellProps,
  type Crumb,
  LogoutButton,
  type SiteSection,
  sectionCrumb,
} from './raindown/app-shell.tsx'
export { CopyBlock, type CopyBlockProps } from './raindown/copy-block.tsx'
export { type DiffRow, DiffView } from './raindown/diff-view.tsx'
export { AlertDialog, Select, type SelectProps } from './raindown/interactive.tsx'
export { ItemRow, type ItemRowProps, ItemRows } from './raindown/item-rows.tsx'
export {
  EmptyState,
  type EmptyStateProps,
  KeyValue,
  type KeyValueProps,
  MetaLine,
  type MetaLineProps,
  PageBody,
  type PageBodyProps,
  PageHeader,
  type PageHeaderProps,
  Section,
  type SectionProps,
} from './raindown/page.tsx'
export { SignOffBar, type SignOffBarProps } from './raindown/sign-off-bar.tsx'
export {
  STATUSES,
  type Status,
  StatusBadge,
  type StatusBadgeProps,
  StatusIcon,
  type StatusIconProps,
  statusLabel,
} from './raindown/status.tsx'
export { TaskCard, TaskRow, type TaskRowProps, TaskRows } from './raindown/task.tsx'
export { TextLink, type TextLinkProps } from './raindown/text-link.tsx'
