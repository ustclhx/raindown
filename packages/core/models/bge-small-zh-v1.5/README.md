# bge-small-zh-v1.5

检索"按意思找"用的小模型（`packages/core/src/search/meaning.ts`）。文件随仓库走，安装和运行时都不下载。

- 原模型：[BAAI/bge-small-zh-v1.5](https://huggingface.co/BAAI/bge-small-zh-v1.5)，MIT 许可证，原文见 `LICENSE`（取自 [FlagOpen/FlagEmbedding](https://github.com/FlagOpen/FlagEmbedding/blob/master/LICENSE)）。
- 这里的文件：[Xenova/bge-small-zh-v1.5](https://huggingface.co/Xenova/bge-small-zh-v1.5) 转成 ONNX 并压缩到 8 位的版本，提交 `75c43b069aac4d136ba6bc1122f995fedcfd2781`，没有改动。

| 文件 | SHA-256 |
|---|---|
| `model_quantized.onnx`（上游在 `onnx/` 下） | `15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc` |
| `tokenizer.json` | `48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26` |
| `tokenizer_config.json` | `e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a` |
| `config.json` | `d4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f` |

换模型或换文件，要升 `search/index-db.ts` 的 `INDEX_VERSION`，让存着的向量重算。
