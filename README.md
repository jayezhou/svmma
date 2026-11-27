# svmma

用 DeepSeek Harness 编排 **本地部署的开源 MiniMax H3**，生产竖屏短视频。

交付形态是一个 **DSH bundle**（`bundle/`）：五个 agent preset 组成一个剧组，外加一个确定性的 `h3ctl` CLI 负责所有与模型服务交互的部分。

设计文档：[`h3-studio/DESIGN.md`](h3-studio/DESIGN.md) · bundle 说明：[`bundle/docs/DETAIL.md`](bundle/docs/DETAIL.md)

## 三层 provider：视频本地、图像与 LLM 官方

| 层 | 走哪儿 | 模型 | 计费 | 用途 |
|---|---|---|---|---|
| 视频 | **本地开源**（SGLang `/v1/videos`；无卡时用 mock） | H3-Base FL2VA / Ref2VA | GPU 时间 | 镜头生成 |
| 图像 | **MiniMax 官方** | `MiniMax-H3-Image` | 按张（2K ≈ $0.03） | 关键帧、角色定妆、产品图 |
| LLM | **MiniMax 官方** | `MiniMax-M3.1-Flash` | 按 token：$0.15 / $0.60 每 M（入/出） | 五个角色 agent |

图像和 LLM 都走官方，视频走本地——"钱"因此分成三笔可分别审计的账：GPU 分钟、张数、token。

**LLM 只用 M3.1-Flash，不用 M3**：两者都是 1M 上下文、都支持图像输入，但 Flash 单价正好是 M3 的一半（M3 为 $0.30 / $1.20）。短视频流水线里，写 prompt、读 contact sheet、写质检结论都用不上 M3 的额外智力。一条片子的 agent 开销约 100k 入 + 20k 出：Flash **$0.027**，M3 **$0.054**。

配 MiniMax 当 agent 模型的补丁片段在 [`docs/minimax-provider.yml`](docs/minimax-provider.yml)，粘到 profile 的 `cordis.patch.yml` 即可。**关键点**：`llm-pi-ai` 那一行是整行覆盖，必须把原有 provider 一起重述，否则会把已有模型抹掉。

## 为什么不是调云 API

云端按输出秒计费（768P $0.08/s），30 秒片子抽两次卡就 $5 起；实际生产用本地开源 H3，成本变成 GPU 时间——**单卡串行，一次 768P 渲染就是几分钟**。这改变了两条设计原则：

1. **预算是 GPU 分钟，不是美元**。`project.json` 里写 `cap_gpu_minutes`，`h3ctl` 用它拒单。
2. **没有便宜的探索档**。开源模型只有 768P，探索靠缩短秒数和减少 take，而不是降分辨率。480P/1080P/2K 都是云平台的分级，本地不存在。

云端与本地**不是同一套 schema**，逐项对照见 [`docs/API-DIFF.md`](docs/API-DIFF.md)。摘要：

| | 云端 `/v2` | 本地 `/v1/videos` |
|---|---|---|
| 请求体 | `content[]` 多模态数组 | `prompt` + `conditions[]` + `target` |
| 首尾帧 | `role: first_frame/last_frame` | `role: keyframe` + `frame_index: 0/-1` |
| 状态 | `succeeded` | `completed` |
| 取片 | `task.content.url` | `GET /v1/videos/{id}/content` 直接回 MP4 |
| 2K | 支持（Regenerate-2K） | **不支持** |
| 采样参数 | 平台托管 | `steps/flow_shift/seed/quality` 可调 |

能力边界（写在 `src/lib/capabilities.mjs`，提交前校验，不靠事后发现）：

| 项 | 上限 |
|---|---|
| 单镜时长 | 4–15 秒；实际按 `17k+5` 帧网格吸附（5s → 124 帧 = 5.167s） |
| 分辨率 | 本地固定 768 短边；2K 仅云端 |
| 参考图 / 视频 / 音频 | ≤9 / ≤3（2–15s，总 ≤15s）/ ≤3（总 ≤15s） |
| 混合输入 | ≤12 个文件 |
| 提示词 | ≤7000 字符 |

## 没有 GPU 也能开发：mock 服务端

云端和本地是两套 schema，所以不能拿云端"模拟"本地。仓库里有一个**契约忠实的假服务端**，它按 SGLang `/v1/videos` 的 schema 校验请求并返回真 MP4。两种用法：

```bash
# A. 用 CLI 起（推荐）：h3ctl 自带 node 探测，PATH 里没有 node 也行
h3ctl mock                                  # 默认 :30010，按 fixture 回放
h3ctl mock --port 30010 --latency 8000 --fail-rate 0.3 --warmup 5000

# 或者直接用 node
node bundle/bin/mock.mjs
```

在会话里让它常驻：用后台任务跑 `h3ctl mock`（agent 侧）或在右侧终端里开一个标签页。**DSH 重启会杀掉这些进程，需要重新起。**

```yaml
# B. 随 bundle 装（默认关闭，装完不会占端口）
- id: sv-studio
  name: '@local/svmma'
  config: { enabled: true, port: 30010, latencyMs: 4000, failRate: 0 }
```

然后让 h3ctl 指向它：`H3_PROVIDER=local`、`H3_LOCAL_BASE_URL=http://127.0.0.1:30010`。

它故意**会拒绝**不合规的请求：`t2va` 带 conditions、`fl2va` 的 `frame_index` 顺序错、`ref2va` 缺 reference、`short_edge != 768`、时长越界——报错文案与真实服务一致，好让 agent 在本地就把边界学会。

自测：

```bash
node bundle/bin/h3ctl.mjs selftest   # 纯逻辑：帧网格、schema 映射、能力边界
node bundle/test/lint-bundle.mjs     # bundle 结构：preset 完整性、名册引用
node bundle/test/plugin-harness.mjs  # 插件：注入运行入口、mock 启停、校验、取片（12 条断言）
node bundle/test/smoke-local.mjs     # 端到端：mock → render → 抽帧 → 接链 → 成片（14 条断言）
```

**mock 证明不了的**：真实模型质量、真机延迟、FL2VA/Ref2VA 分区行为、OOM 与 warmup 时长。这些只有上真卡才能验。

## 目录

```
bundle/                       ← 唯一交付物，自包含
  package.json                dsh.bundle.patch + bin 入口
  cordis.patch.yml            5 个 preset + sv-studio 插件（+ 可选 mock 行）
  index.js                    Host 插件：把 h3ctl 绝对路径与 node 注入 agent 上下文；起停 mock
  bin/h3ctl.mjs               CLI：render/select/chain/timeline/assemble/frames/stats/image/regen
  bin/mock.mjs                独立起 mock 的薄壳
  lib/                        api / capabilities / ffmpeg / ledger / pricing / project / request
  mock/                       契约实现 + fixture.mp4
  test/                       lint-bundle / plugin-harness / smoke-local
  locale/  icon.svg  docs/DETAIL.md
examples/demo-01/             示例项目（只有剧本与配置，无产物）
docs/                         API-DIFF.md（云 vs 本地接口差异）
                              minimax-provider.yml（LLM 路由补丁片段）
                              DESIGN.md（v0 设计，含已推翻结论的标注）
.local/                       ← 本地产物（gitignored）：渲染、ledger、qa、成片
```

产物一律落在 `.local/` 或任意外部目录，不进仓库；`examples/` 只存会进版本控制的配置与剧本。

## 快速开始

```bash
# 1) 指向本地部署（SGLang 默认端口 30010）；没有卡就指向 mock
export H3_PROVIDER=local
export H3_LOCAL_BASE_URL=http://127.0.0.1:30010

# 2) 不花钱自检
node bundle/bin/h3ctl.mjs health
node bundle/bin/h3ctl.mjs selftest
node bundle/bin/h3ctl.mjs cost  --project examples/demo-01

# 3) 校验 + 批闸门（不批就不让渲）
node bundle/bin/h3ctl.mjs validate --project .local/demo
node bundle/bin/h3ctl.mjs gate --project .local/demo --name script --approve

# 4) 出片
node bundle/bin/h3ctl.mjs render   --project .local/demo --tier final --only shot-01
node bundle/bin/h3ctl.mjs select   --project .local/demo --shot shot-01 --take 1
node bundle/bin/h3ctl.mjs chain    --project .local/demo     # 末帧 → 下一镜首帧
node bundle/bin/h3ctl.mjs timeline --project .local/demo     # 按剧本时长裁尾
node bundle/bin/h3ctl.mjs cut      --project .local/demo     # 按 qa pass 自动选片+接链+裁尾+出片
node bundle/bin/h3ctl.mjs manifest --project .local/demo     # 记录每个 take 与成片的哈希
node bundle/bin/h3ctl.mjs review   --project .local/demo     # 审片包：一张 storyboard + 一页数字
node bundle/bin/h3ctl.mjs next     --project .local/demo     # 状态机：下一步谁做什么

# 5) 质检（两级）
node bundle/bin/h3ctl.mjs stats  --project .local/demo       # 黑屏/死帧/重复
node bundle/bin/h3ctl.mjs frames --project .local/demo       # 3×2 contact sheet
```

CLI 只依赖 Node 20+，无第三方包。ffmpeg 放在 `tools/*/bin` 会自动探测。

## 安装 bundle

Plugins → Add plugin → 选择 `bundle/` 目录 → 新会话里 Agent preset 选「执行器」。

插件激活后会把 `h3ctl` 的绝对路径和 `node` 可执行文件写进 agent 的系统提示，所以三个角色在任何机器上都不用找脚本、也不依赖 `node` 在 PATH 上。

四个角色各管一段，都不碰别人的活：

| preset | 做什么 | 不做什么 |
|---|---|---|
| `sv-executor` 执行器 | 读 `h3ctl next` 照做、跑命令、汇报数字 | 定顺序、写 prompt、批闸门、选片 |
| `sv-writer` 编剧 | 一句话需求 → `script.md` + 镜头骨架 | 写 H3 prompt、碰渲染 |
| `sv-director` 分镜导演 | 写每镜 payload、接首尾帧 | 调服务、改 shot_id |
| `sv-qa` 质检 | 先 `stats` 再 `frames`，写 `qa/*.json` | 改 shots / renders / project |

剪辑不是角色，是 `h3ctl cut`——交付必须可复现，不能有裁量。

**待验证**：从非 bundle 的会话（如 `standard`）能否派生 bundle 里的 preset。若能，执行器这个入口就是多余的，可删；若不能，它是唯一授权入口。这条只有装上跑一次才知道。

## 已实测（云 provider，仅用于验证传输层）

| 项 | 数值 |
|---|---|
| 768P 5s t2v | 93.7s 端到端，1.2 MB，768×1344 |
| 480P 5s t2v（云端限定档） | 21.5s，338 KB |
| `generate_audio:false` | 无 `mp4a` 轨，体积降至 1/3 |

这些数字用于校准**云端**；本地部署的墙钟时间必须重测，`H3_WALL_SEC_PER_SEC`（默认 16）就是留给它的旋钮。

## 待办

- [x] 能力边界集中到 `capabilities.mjs` 并在提交前校验
- [x] provider 抽象（local / cloud），预算单位由 `project.json` 声明
- [x] bundle：5 个 preset + mock 插件 + lint
- [x] `frames`：3×2 contact sheet，质检的唯一输入
- [x] `chain`：选中 take 末帧 → 下一镜 `keyframes.first`
- [x] `timeline` + 裁剪：5.167s 容器按剧本 5s 切
- [ ] 本地服务联调：确认真实 create/query 字段
- [x] 闸门由 CLI 强制（`h3ctl gate`），渲染前拦人
- [x] 契约校验（`h3ctl validate`），提交前报错
- [x] 定位到 preset 静默消失的元凶：预设作用域里挂 `tool-fs-search`（9 个探针二分确认），已移除并加入 lint 禁止
- [ ] 编排：workflow 的 agent() 不支持 agent_preset（已实测），顺序改由执行器 persona 固定，角色靠 subagent 派生
- [x] 确定性交付：`cut` + `manifest` + `reproduce`
- [x] 人机交互：`review` 审片包 + 具名审批（`--by human:<name>` 写入 approvals）
- [ ] 参考资产表：角色/产品定妆图先锁，再批分镜（行业惯例，目前只有逐镜 chain）
- [ ] 交叉淡化与 BGM 混音（现在只有硬切）
- [ ] 视觉质检需要多模态路由：本会话模型无图像输入，`read_image` 不可用
