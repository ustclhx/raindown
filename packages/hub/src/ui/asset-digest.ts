import { createHash } from 'node:crypto'

/** 内容摘要：构建时写进清单和地址，中枢启动时照它核对文件。 */
export const assetDigest = (text: string) =>
  createHash('sha256').update(text).digest('hex').slice(0, 12)
