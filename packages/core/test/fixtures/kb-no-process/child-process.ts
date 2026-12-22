// 故意违规的夹具：直接引用 node:child_process。
import { execFile } from 'node:child_process'

export const run = () => execFile('ls')
