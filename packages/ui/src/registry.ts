import type { ComponentType } from 'react'
import { AlertDialogControl, type AlertDialogProps } from './components/alert-dialog.tsx'
import { SelectControl, type SelectControlProps } from './components/select.tsx'
import type { NativeElement } from './dom.ts'
import { CopyButton, type CopyButtonProps } from './raindown/copy-button.tsx'

/** 属性要写进网页再读回来，只能是数据：写成函数的那一项变成 `never`，传不进来。 */
type DataOnly<T> = T extends (...args: never[]) => unknown
  ? never
  : T extends object
    ? { [K in keyof T]: DataOnly<T[K]> }
    : T

/** 要在浏览器里接管的部件和它们的属性；两边按同一个名字找。 */
export type IslandProps = DataOnly<{
  select: SelectControlProps
  'alert-dialog': AlertDialogProps
  copy: CopyButtonProps
}>

/** `native` 是服务端出的原生版本。 */
export type EnhancedPart<P> = ComponentType<P & { native: NativeElement }>

export const ISLANDS: { [K in keyof IslandProps]: EnhancedPart<IslandProps[K]> } = {
  select: SelectControl,
  'alert-dialog': AlertDialogControl,
  copy: CopyButton,
}
