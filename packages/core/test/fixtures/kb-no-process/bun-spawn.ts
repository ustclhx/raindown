// 故意违规的夹具：直接用 Bun.spawn。
export const run = () => Bun.spawn(['ls'])
