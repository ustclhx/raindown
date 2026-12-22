// 故意违规的夹具：从 Bun 解构出 spawnSync。
const { spawnSync } = Bun

export const run = () => spawnSync(['ls'])
