// 故意违规的夹具：经包入口 @raindown/core 取到 execCommand。
import { execCommand } from '@raindown/core'

export const run = () => execCommand('ls', [])
