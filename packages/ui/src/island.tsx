/** @jsxImportSource react */
import type { ReactNode } from 'react'
import { cn } from './cn.ts'
import type { IslandProps } from './registry.ts'

export interface IslandElementProps<K extends keyof IslandProps> {
  name: K
  props: IslandProps[K]
  /** 原生的、不用脚本就能用的版本。 */
  children: ReactNode
  /** 接管后原生的怎么藏：`hidden` 不占地方；`covered` 留在原位但看不见，仍由它提交和校验。 */
  native: 'hidden' | 'covered'
  className?: string | undefined
}

/**
 * 标出要在浏览器里接管的部件：服务端先出原生的版本，`client.ts` 接管成功后才换成新的；脚本没加载或出错时原生的一直能用。
 * 两者叠在同一格里，换的时候大小不变。页面不直接用它，用已经包好的 `Select`、`AlertDialog`。
 */
export function Island<K extends keyof IslandProps>({
  name,
  props,
  children,
  native,
  className,
}: IslandElementProps<K>) {
  return (
    <div
      data-island={name}
      data-props={JSON.stringify(props)}
      className={cn('grid min-w-0 grid-cols-1', className)}
    >
      <div
        data-island-native=""
        className={cn(
          'col-start-1 row-start-1 min-w-0',
          native === 'hidden'
            ? 'enhanced:hidden'
            : 'enhanced:pointer-events-none enhanced:opacity-0',
        )}
      >
        {children}
      </div>
      <div data-island-root="" className="col-start-1 row-start-1 min-w-0 empty:hidden" />
    </div>
  )
}
