import { type ClassValue, clsx } from 'clsx'
import { extendTailwindMerge } from 'tailwind-merge'

/** 我们自己起名的取值要登记，合并时才分得清 `text-body` 是字号、`text-foreground` 是颜色。 */
const merge = extendTailwindMerge({
  extend: {
    theme: {
      text: ['title', 'group', 'section', 'body', 'note', 'tag'],
      radius: ['tag', 'control', 'card'],
      container: ['dialog', 'form', 'detail'],
      shadow: ['card', 'popup'],
      spacing: ['control', 'control-sm', 'touch', 'bar', 'sidebar'],
    },
  },
})

/** 拼类名；同一种样式写了两次时后面的生效。 */
export const cn = (...inputs: ClassValue[]) => merge(clsx(inputs))
