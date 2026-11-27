# 云端 API 与本地开源 H3 的接口差异

调研日期 2026-11-26。依据：

- 云端：[Video Generation 指南](https://platform.minimax.io/docs/guides/video-generation)、[定价页](https://platform.minimax.io/docs/pricing/overview)
- 本地：MiniMax 官方 [Run and self-host MiniMax H3](https://platform.minimax.io/docs/guides/local-deploy-h3)（SGLang 路径）、[SGLang H3 Cookbook](https://docs.sglang.io/cookbook/diffusion/MiniMax/MiniMax-H3)

一句话结论：**这不是同一个 API 的两套部署，是两套 schema。** 换 provider 等于换一层翻译，业务代码不能直接复用。

## 1. 逐项对照

| 维度 | 云端 `/v2` | 本地 SGLang `/v1/videos` |
|---|---|---|
| 创建任务 | `POST /v2/video_generation` | `POST /v1/videos` |
| 提示词 | `content[{type:"text",text}]` 数组项 | 顶层 `prompt` 字符串 |
| 多模态输入 | `content[]` 混排：`image_url` / `video_url` / `audio_url` + `role` | `conditions[]`：`{type, uri, role, frame_index}` |
| 首帧 | `role: "first_frame"` | `role: "keyframe"` + `frame_index: 0` |
| 尾帧 | `role: "last_frame"` | `role: "keyframe"` + `frame_index: -1`（须与 0 配对，顺序 `[0, -1]`） |
| 参考素材 | `role: "reference_image" / "reference_video" / "reference_audio"` | `role: "reference"`，`type: image / video / video_audio / audio` |
| 素材寻址 | 公网 URL、`mm_file://{file_id}`、data URI | `http(s)://`、`file://`、data URI，或**服务端本地路径**（只读挂载） |
| 比例 | 顶层 `ratio`（9:16 等，有图必填 `adaptive`） | `target.aspect_ratio`（含 `auto`；有 keyframe 用 `auto`，ref2va 的 `auto` 回落 16:9） |
| 分辨率 | `resolution: 768P / 2K` | `target.short_edge: 768`（长边受 768×1344 面积上限约束） |
| 时长 | `duration` 整数秒 | `seconds` + `target.duration_seconds`（浮点，吸附到 `17k+5` 帧网格） |
| 返回 | `{task_id}` | `{id}` |
| 查询 | `GET /v2/query/video_generation/{id}` → `task.status = succeeded` | `GET /v1/videos/{id}` → `status = completed` |
| 取片 | `task.content.url` 再下载 | `GET /v1/videos/{id}/content` **直接返回 MP4 字节** |
| 2K | 支持（`/v2/video_regeneration`，或直出） | **不支持**：开源版不含 `H3-Regenerate-2K` |
| Context-IR | 支持 | **不支持**：开源版不含 `H3-Context-IR` |
| 采样控制 | 平台托管，不可调 | `num_inference_steps` / `flow_shift` / `audio_flow_shift` / `seed` / `num_outputs_per_prompt` / `quality` |
| 模型标识 | `MiniMax-H3` | Hub id：`MiniMaxAI/MiniMax-H3` |
| 鉴权 | `Authorization: Bearer <API key>` | 默认无（只监听 127.0.0.1），公网需自建反代 + 鉴权 |
| 就绪 | 无需探测 | `/health` 在 warmup 完成前返回 503，`/liveness` 不可靠 |
| 并发 | 平台限流 | `batching_max_size: 1`，单卡串行 |
| 分区 | 单一模型 | FL2VA（t2va/fl2va）与 Ref2VA（ref2va）是**两个 checkpoint**，需两个服务或 `--model-variant fl2va+ref2va` |

## 2. 五个会让人踩空的点

1. **`content[]` 不存在于本地**。本地是 `prompt` + `conditions[]`，把云端 payload 原样发过去只会 422。
2. **顶帧语义不同**：云端 `first_frame/last_frame` 是 role；本地是 `role: keyframe` 加 `frame_index: 0 / -1`，且顺序必须是 `[0, -1]`。
3. **`completed` ≠ `succeeded`**。状态词表都不一样，别在业务里直接比较字符串。
4. **本地没有 URL 可取**，只有 `/content` 端点；云端反过来只有 URL。取片逻辑必须分叉。
5. **本地没有 2K**。开源发布只有 H3-Base FL2VA / Ref2VA，`H3-Regenerate-2K` 和 `H3-Context-IR` 都是平台专属组件。任何"升 2K 更清晰"的策略在本地直接失效。

## 3. 时长吸附：为什么请求 5s 得到 5.17s

模型按 `17k + 5` 帧、24fps 出片：

| 请求 | 实际帧数 | 实际时长 |
|---|---|---|
| 4s | 107 (k=6) | 4.458s |
| 5s | 124 (k=7) | 5.167s |
| 10s | 243 (k=14) | 10.125s |
| 15s | 362 (k=21) | 15.083s |

这解释了我们早先在云端观察到的 5.17s 容器时长——不是封装余量，是**帧网格**。剪辑按 5.17s 切，或按 `17k+5` 反算每镜真实长度。

## 4. 对我们的影响（已落到代码）

| 改动 | 位置 |
|---|---|
| 规范请求层与两套翻译（`toLocalRequest` / `toCloudRequest`） | `src/lib/request.mjs` |
| 状态词表与取片分叉 | `src/lib/api.mjs`（`parseTask`、`downloadTask`） |
| 本地只允许 768P；ref2va + `auto` 会横屏，显式拒绝 | `src/lib/capabilities.mjs` |
| 帧网格换算与预览列 | `framesFor` / `snappedSeconds`，`plan` 输出 `124 / 5.167s` |
| `/health` 就绪等待（warmup 可能几分钟） | `h3ctl render` 前自动 `waitHealthy()` |

## 5. 还没覆盖

- **FL2VA / Ref2VA 双分区**：若一个项目既有纯文生镜又有参考镜，需要 `--model-variant fl2va+ref2va` 或两个服务两个端口；当前实现只有一个 base URL，按项目固定一个分区。
- **vLLM-Omni 路线**：也提供 `/v1/videos`（含同步 `/v1/videos/sync` 直接返回 MP4），字段与 SGLang 接近但不完全一致，未单独适配。
- **`quality` / `--lora-path`**：本地方案里的 Turbo LoRA 能显著降延迟（4090 上 3.5×），属于部署侧决策，未进请求层。
