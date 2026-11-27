# 设计（v0，2026-11-26）

> **状态：部分结论已被推翻，勿照做。** 本文写于拿到真实接口与真实渲染之前。以下几条已经不成立：
>
> | 文中说法 | 现状 |
> | --- | --- |
> | 视频走云端 MiniMax H3 API，费率为美元 | 已改为**本地自建**开源 H3，预算是 GPU 分钟 |
> | 480P 探索档 → 768P 定稿 → 2K 重生 的三级阶梯 | 开源版**没有 480P，也没有 2K 重生**，只有 768P |
> | 请求体是 content[] 多模态数组 | 本地是 prompt + conditions[]；两套 schema 的对照见 docs/API-DIFF.md |
> | 质检靠 visual 抽帧 | 已实现为两级：h3ctl stats（黑屏/死帧/重复）+ h3ctl frames（contact sheet） |
>
> 仍然有效的部分：五角色分工、三层边界（LLM 不碰网络 / agent 之间只传 JSON / 制片人不写 prompt）、劳动分工与闸门设计、成本阶梯的**思想**（便宜档位抽卡、贵档位定稿）。
>
> 当前实现与运行方式以 README.md 与 bundle/docs/DETAIL.md 为准。


> 目标：输入一个选题/脚本，自动产出 15–60 秒竖屏（9:16）成片；可批量、可复跑、花钱可控、失败可恢复。
> 本文档是设计规格，不是实现。文中 DSH 机制均对应本机已安装版本（`dsh-agent-preset`、`tool-subagent`、`workflow-ptc` 等）。

---

## 0. 结论先行

| 决策 | 选择 | 理由 |
|---|---|---|
| 架构 | **三层**：制片人（编排）→ 角色 Agent（创作/质检）→ `h3ctl`（确定性传输） | LLM 只做判断，不做轮询和重试 |
| 角色数 | **5 个**（编剧、分镜导演、质检、剪辑 + 制片人），调研复用现有 `researcher` | 再加角色只增加协调成本，不增加能力 |
| 状态 | **全部落在项目目录**（`project.json` / `shots.json` / `ledger.jsonl`） | 会话可丢，磁盘不可丢；断点续跑靠文件 |
| 契约 | 两个 JSON Schema：`Shot`（输入给 H3 的 payload）和 `Verdict`（质检结论） | 子 agent 之间只传结构化数据，不传散文 |
| 花钱 | **三档阶梯**：480P 探索 → 768P 定稿 → 2K 重生 | 2K 单价是 480P 的 5.2 倍，抽卡必须在便宜的档位抽 |
| 人工 | **3 个闸门**：脚本、风格锁定、终审 | 其余全部自动判定；闸门只放在"错了全废"的位置 |

一句话：**把钱花在确定性上，把不确定性留给便宜的档位。**

---

## 1. 为什么 H3 的规格直接决定了架构

| H3 事实 | 设计后果 |
|---|---|
| 单次 4–15 秒，整数秒 | 30 秒片 ≥ 5 个镜头，必须"分镜制"：镜头是最小生成单元，也是最小重抽单元 |
| 原生立体声、11 语种对话 | 省掉配音链路；但台词不可逐句控制 → 需要精确旁白时用 `generate_audio:false` + TTS |
| 支持首帧 / 尾帧 / 首尾帧 | **尾帧→下一镜首帧**是唯一可靠的转场手段（见 §7） |
| 参考图 ≤9、参考视频 ≤3、参考音频 ≤3，混合 ≤12 | "角色一致性"靠参考图锁定，不靠 prompt 描述 |
| 768P / 2K 两档；2K 只能直出或从 **768P** 重生 | 480P 抽的卡不能升 2K → 阶梯必须是 480P(探索) → 768P(定稿) → 2K(重生) |
| 异步任务 + 10 秒轮询 + `content.url` 直出 | 一个 CLI 就能包掉全部 I/O，不需要 MCP |
| 按输出秒计费，图片前 5 张免费/任务 | 成本与控制面成正比：**并发数、take 数、分辨率**是三个旋钮 |

---

## 2. 总体架构

```
                    ┌──────────────────────────────────────────┐
   选题/需求 ──────▶ │  制片人 video-producer（主会话，唯一有预算权）│
                    └───────┬──────────────────────────┬───────┘
                            │ 结构化任务（JSON）          │ 汇总 / 决策 / 闸门
        ┌───────────────────┼───────────────────┐      │
        ▼                   ▼                   ▼      ▼
   script-writer      shot-director       continuity-qa   editor
   （脚本+分镜表）      （H3 payload）       （看片打分）    （EDL+成片）
        │                   │                   │           │
        └──────────┬────────┴─────────┬─────────┘           │
                   ▼                  ▼                     ▼
              projects/<slug>/  ◀──  h3ctl（CLI，非 LLM）  ──▶ ffmpeg
              （唯一事实来源）         create/poll/download/regen/assemble
```

三条边界，违反任何一条都会烂：

1. **LLM 不碰网络**：所有 H3 调用、轮询、下载、重试都在 `h3ctl` 里。Agent 只会说"渲染 shot-03，final 档"。
2. **Agent 之间不聊天**：产物是文件，指令是 JSON。`workflow` 脚本负责排序，`subagent` 只负责单点任务。
3. **主会话不写 prompt**：制片人只读 `shots.json`、记账、开闸门；写 prompt 的是 `shot-director`。

---

## 3. 角色表

| preset id | 职责 | 输入 | 产物 | 工具（最小集） | 模型档位 |
|---|---|---|---|---|---|
| `video-producer` | 编排、预算、闸门、汇报 | 需求 | `project.json`、决策记录 | fs / pwsh / jobs / todo / subagent / workflow / ask_user / present | 强，长上下文 |
| `script-writer` | 钩子、结构、口播词、逐镜意图 | `brief.md` | `script.md` + `shots.json`（意图字段） | fs（读写）| 中/快，便宜 |
| `shot-director` | 逐镜写 H3 payload：`content[]`、ratio、duration、首尾帧链 | `shots.json` | `shots.json`（payload 字段）+ `keyframes/` | fs / pwsh（调 `h3ctl upload`）| 中，需要审图能力 |
| `continuity-qa` | 抽帧看片，逐条打分 | `renders/**` | `qa/<shot>.json` | fs / pwsh(ffmpeg) / read_image | **强 + 视觉** |
| `editor` | 时间线、字幕、混音、导出 | `timeline.json` | `out/master.mp4`、`out/*.srt` | fs / pwsh(ffmpeg) | 中 |
| `researcher` | 选题、平台热点、竞品钩子 | 关键词 | `research.md` | fs / web | 便宜，可复用现有 |

**为什么质检必须是独立角色**：写 prompt 的人给自己打分，一定过。质检只能读 `qa/` 目录、不能改 `shots.json`，这条要靠 preset 的工具集硬隔离，不能靠嘱咐。

---

## 4. 状态与契约

### 4.1 目录布局（一个片子一个目录）

```
projects/<slug>/
  project.json          # 品牌、平台、时长、比例、预算、档位策略
  brief.md  script.md   # 人和 agent 都读的散文
  shots.json            # 唯一的结构化真相（镜头表 + payload + 状态）
  keyframes/            # 角色/场景锁定帧（≤9 张/任务）
  renders/shot-03/take-1.mp4
  qa/shot-03.json       # 质检结论
  timeline.json         # EDL：用了哪个 take、入出点、字幕、音乐
  ledger.jsonl          # 追加写：每次任务一行（含成本），不可改写
  out/master.mp4  out/cover.jpg  out/cap.srt
```

### 4.2 `project.json`

```json
{
  "slug": "2026-11-serum-launch",
  "platform": "douyin", "ratio": "9:16", "target_sec": 30,
  "style_bible": { "palette": "...", "lens": "35mm", "grain": "fine",
                   "characters": ["keyframes/hero.png"], "banned": ["text overlay in-video"] },
  "budget": { "cap_usd": 12, "tier_policy": "explore-480p-then-768p", "max_takes_per_shot": 2 },
  "gates": { "script": "approved", "style_lock": "pending", "final": "pending" }
}
```

### 4.3 `shots.json`（核心契约）

```json
{
  "shot_id": "shot-03",
  "beat": "痛点：熬夜后皮肤暗沉",
  "intent": "近景，女主对镜自检，光线从冷转暖",
  "duration": 5,
  "chain": { "from": "shot-02", "mode": "last_frame" },
  "payload": {
    "model": "MiniMax-H3",
    "content": [
      { "type": "text", "text": "Close-up, she touches her cheek, cold light shifts warm [slow push in]" },
      { "type": "image_url", "image_url": { "url": "<uploaded keyframes/hero.png>" }, "role": "first_frame" }
    ],
    "duration": 5, "resolution": "768P", "ratio": "9:16", "generate_audio": true
  },
  "takes": [
    { "take": 1, "tier": "explore", "task_id": "…", "file": "renders/shot-03/take-1.mp4",
      "cost_usd": 0.12, "status": "rejected", "reason": "手部崩坏" }
  ],
  "selected": 2
}
```

规则：
- `payload` 是**原样发给 API 的 body**，不做二次翻译，避免"导演说的"和"实际发的"漂移。
- `duration` 是整数；`ratio` 在 i2v/fl2v 时必须为 `adaptive`（由首帧决定）。
- 每次提交前对 `payload` 做 sha256，作为幂等键：同 hash 已有成功 take 就不再花钱。

### 4.4 `qa/<shot>.json`

```json
{ "shot_id": "shot-03", "take": 2,
  "checks": [
    { "id": "subject", "verdict": "pass", "note": "面部与 hero.png 一致" },
    { "id": "motion",  "verdict": "fail", "note": "要求推镜，实际固定机位" },
    { "id": "hands",   "verdict": "pass" },
    { "id": "audio",   "verdict": "pass", "note": "环境音可用，无爆音" },
    { "id": "safe",    "verdict": "pass", "note": "字幕区无关键信息" }
  ],
  "overall": "revise",
  "fix": "把 [slow push in] 提到句首并去掉 competing 运镜词，第二版只改这一处"
}
```

`overall ∈ pass | revise | reject`；`fix` 必须**只给一条可执行改动**，否则下一轮会同时改五件事，无法归因。

---

## 5. 编排：谁在什么时候跑

### 5.1 主流程（一次成片）

```
S0 选题      researcher            → brief.md
S1 脚本      script-writer          → script.md + shots.json(意图)      ┐
                                                                    ├─ 闸门 G1（人）
S2 分镜+关键帧 shot-director        → payload + keyframes/             ┘
S3 探索档     h3ctl（后台 job）      → 480P 每镜 1–2 take
S4 风格锁定   continuity-qa          → qa/*.json                          ┐ 闸门 G2（人，只看 1 镜 + 3 图）
S5 定稿档     h3ctl（后台 job）      → 768P 选中 take 重渲
S6 质检循环   continuity-qa ↔ shot-director（最多 1 轮修订）
S7 2K 重生    h3ctl regen            → 只对 hero 镜
S8 剪辑      editor                 → timeline.json → out/master.mp4
S9 终审      video-producer + 人     → 闸门 G3 → present + 复盘
```

### 5.2 渲染队列不进 LLM 循环

`h3ctl render` 自己带并发（3）、轮询（10s）、退避、下载、ledger；跑成 DSH 后台 job，制片人只在 `job_output` 里看进度。LLM 参与轮询的唯一结果，是把 token 烧在"还在 Processing"上，并且把会话上下文撑爆。

### 5.3 workflow 脚本骨架（扇出用，不用手点 N 次 subagent）

```js
// 只做创作扇出 + 质检矩阵；渲染由后台 job 承担
phase('逐镜写 payload')
const payloads = await parallel(shots.map(s => () => agent(
  `读 projects/${slug}/shots.json 里的 ${s.shot_id} 与 style_bible。只输出该镜的 payload JSON：` +
  `content[]（text 必须含运镜标签，参考图用 role=first_frame/last_frame）、duration、ratio、generate_audio。`,
  { agent_preset: 'shot-director', label: s.shot_id },
)))

phase('写入 + 渲染')
await agent(`把以下 payload 合并进 shots.json，然后运行 h3ctl render --project ${slug} --tier explore --concurrency 3`,
  { agent_preset: 'video-producer', label: 'render' })

phase('质检')
const verdicts = await pipeline(shots, s => agent(
  `用 ffmpeg 从 renders/${s.shot_id}/take-*.mp4 各抽 6 帧成 contact sheet，逐条打分，只输出 qa/${s.shot_id}.json。`,
  { agent_preset: 'continuity-qa', label: `qa-${s.shot_id}` }))

return { payloads, verdicts, needsRevision: verdicts.filter(v => /revise|reject/.test(v)) }
```

`pipeline` 而不是 `parallel`：每镜的"写 payload → 质检"互不依赖，不需要等齐。

---

## 6. 成本：三档阶梯的账

官方按输出秒计价（2026-11 定价页）：

| 档位 | 单价 | 用途 |
|---|---|---|
| H3-Lite 480P | $0.025/s | 探索：验证运动、构图、节奏 |
| H3-Lite 768P | $0.04/s | 低成本备选 |
| H3 768P | $0.08/s | 定稿 |
| H3 2K | $0.13/s | 直出旗舰（可不走重生） |
| Regeneration 768P→2K | $0.05/s | 已选 take 升 2K |
| H3-Context-IR | $0.90 / $3.60 每 M token | prompt 增强，单次数美分 |
| 图片 | ~$0.022–0.03/张 | 关键帧；每任务前 5 张免费 |

**一条 30 秒片（6 镜 × 5s）的真实账**：

| 项 | 秒数 | 单价 | 小计 |
|---|---|---|---|
| 探索 480P（每镜 1.3 take ≈ 8 take） | 40s | 0.025 | $1.00 |
| 定稿 768P（6 take） | 30s | 0.08 | $2.40 |
| 2K 重生（只升 3 个 hero 镜） | 15s | 0.05 | $0.75 |
| 关键帧 6 张 | — | ~0.025 | $0.15 |
| **合计** | | | **≈ $4.30** |

对照：**直接 2K 抽卡**（1.5 take/镜 = 45s × 0.13）$5.85 起，且每次重抽都是 2K 价。阶梯不只是省钱，更重要的是**把返工成本压到 1/5**，让"多抽两次"从奢侈变成默认。

三个旋钮，制片人必须显式设定：`concurrency ≤ 3`、`max_takes_per_shot ≤ 2`、`resolution` 由闸门决定而非 agent 随手改。`h3ctl` 在 `ledger` 累计超过 `budget.cap_usd` 时直接拒单（需 `--allow-over-budget` + 人工批准）。

---

## 7. 连续性：靠机制，不靠运气

1. **Style bible 只写一次**：`project.json.style_bible` 是全片唯一风格来源，任何 agent 不得自行发明调色/镜头语言。
2. **尾帧链**：shot-N 的选中 take 最后一帧 → 抽帧 → 作为 shot-(N+1) 的 `first_frame`。H3 的 fl2v 是唯一能保证"接着上一镜"的能力，比在 prompt 里写"continuity"可靠得多。
3. **角色锁帧**：主角先出 3 张定妆图（`keyframes/hero-{front,side,action}.png`），后续镜头用 `role: "reference_image"` 引用；不要用文字描述长相。
4. **运镜标签写在 text 里**，每镜至多一个（`[slow push in]` / `[static]` / `[pan left]`）；两个以上必然打架。
5. **比例链**：全片 `9:16`；i2v 时 ratio 传 `adaptive`，由首帧决定，别硬写。

---

## 8. 闸门、失败与恢复

### 8.1 三个人工闸门（`ask_user_question`）

| 闸门 | 看什么 | 成本 | 为什么在这里 |
|---|---|---|---|
| G1 脚本 | 6 行镜头表 + 钩子 + CTA | $0 | 方向错了，后面全废 |
| G2 风格锁定 | 1 个 768P 镜头 + 3 张关键帧 | ~$0.4 | 锁定后再批量，避免 6 镜一起跑偏 |
| G3 终审 | contact sheet + 成片 | 已花完 | 交付前的最后否决点 |

### 8.2 失败分类（决定谁来修，而不是"重试"）

| 症状 | 归因 | 动作 |
|---|---|---|
| 审核拒绝 / 内容违规 | prompt | 回 `shot-director` 改写，不重试原 prompt |
| 媒体校验失败（参考图/视频） | 素材 | 重新上传、换格式（H.264/AAC），不重抽 |
| 5xx / 超时 | 传输 | `h3ctl` 内退避重试 2 次，仍失败则标记 `blocked` |
| 画面崩坏 / 运动不符 | 生成 | 质检出 `fix`，改一处重抽 1 次 |
| 超预算 | 制片 | 停，报 `ledger` 明细，等人决定 |

### 8.3 断点续跑

- `ledger.jsonl` 只追加；启动时重放 → 已知成功 take、在飞 `task_id`、累计花费。
- 在飞任务用 List Tasks 查最近 7 天（API 窗口），不必重新提交。
- 任何 agent 崩溃都不影响：新会话读 `shots.json` + `ledger.jsonl` 即可接着跑。**会话是可抛弃的**。

---

## 9. DSH 落地清单

### 9.1 扩展你现有的 `lead-and-subs.patch.yml`

已在 workspace 的 `dsh-lead-and-subs/lead-and-subs.patch.yml` 就是模板：`allowedAgentPresets` 就是"可选子 agent 名册"，`workflow-ptc` 提供扇出。加 5 个 `@deepseek-ai/dsh-agent-preset` 行，并把 id 全加进制片人的名册：

```yaml
- id: tool-subagent
  name: '@deepseek-ai/dsh-tool-subagent'
  config:
    provider: spawn
    allowedAgentPresets: [script-writer, shot-director, continuity-qa, editor, researcher]
```

制片人的工具组 = `tool-fs` + `tool-fs-search` + `tool-pwsh` + `tool-jobs` + `tool-todo` + `tool-ask-user` + `present` + delegation 组；`continuity-qa` 必须有 `tool-fs` + `tool-pwsh`（ffmpeg 抽帧），且**不给 write 权限到 `shots.json` 所在路径**（靠目录约定 + persona 约束；要硬隔离就让它只挂 `tool-fs` 的只读能力或仅 pwsh）。

### 9.2 `h3ctl`（Phase 1 用 CLI，Phase 3 再包成 Host 工具插件）

```
h3ctl upload  --file keyframes/hero.png            # 本地图 → 可引用 URL
h3ctl render  --project <dir> --tier explore|final --concurrency 3 [--dry-run]
h3ctl regen   --project <dir> --shot shot-03 --take 2 --to 2k
h3ctl status  --project <dir>
h3ctl assemble --project <dir> --timeline timeline.json
h3ctl cost    --project <dir>
```

硬性行为：`--dry-run` 打印每个 payload + 预估花费（**第一次一定先 dry-run**）；幂等键 = payload sha；失败退出码 + 结构化 JSON 错误；`ledger` 超预算拒单。

包成 Host 工具的价值不在"能调"，而在：参数 schema 校验、花费超阈值走 `approval`、返回值裁剪成 `{task_id, file, cost}`（符合 `tool-design.md` 的"有界输出"）。MVP 不必上。

### 9.3 Skill（省上下文的关键）

`skills/h3-prompting/SKILL.md`：运镜标签表、首尾帧链写法、参考图角色用法、常见崩坏与改法。
`skills/short-video/SKILL.md`：3 秒钩子结构、9:16 安全区、字幕样式、平台时长偏好。
按需加载，别塞进系统提示——六个角色的提示词加起来会挤爆每个子 agent 的上下文。

### 9.4 其他 DSH 机制

| 机制 | 用在 |
|---|---|
| `jobs` | `h3ctl render` 长队列后台跑（30 分钟级），`job_output` 看进度 |
| `schedule_create` | 每周固定出片：周一 9:00 自动跑 S0–S2，产出待审脚本 |
| `goal` | "这个月出 30 条"这类跨天目标，自动续跑 |
| `present` | 交付 `out/master.mp4` + `out/cover.jpg` + 分镜表 |
| `credentials-local` | `MINIMAX_API_KEY` 进 `$DSH_HOME/.env`，`h3ctl` 读环境变量；key 永不进 prompt、不进 `shots.json` |
| `AGENTS.md` | 项目级约定（目录、schema、品牌禁区），所有子 agent 自动读 |

---

## 10. 常见坑

1. **让 agent 轮询**：token 与上下文双爆。轮询只属于 CLI。
2. **一镜 15 秒**：剪辑没有腾挪空间，且一次崩坏损失最大。5–8 秒一镜最稳。
3. **用 prompt 描述长相**：换镜就变脸。必须参考图 + 首尾帧链。
4. **一次改五处再重抽**：无法归因，永远收敛不了。`fix` 只允许一条。
5. **480P 抽卡后想升 2K**：不支持，只能 768P 重生。阶梯顺序别搞反。
6. **把 `content[]` 交给 LLM 自由发挥**：结构漂移（role 写错、ratio 传错）。payload 必须过 schema 校验。
7. **M Plan 跑 H3**：H3 需按量付费 API，订阅额度不覆盖。
8. **音频策略不早定**：要精确旁白就 `generate_audio:false` + TTS；要环境声就用原生音频。两头都要，就在剪辑里分轨，别指望一次生成。

---

## 11. 路线图

| 阶段 | 工作量 | 交付 | 验收 |
|---|---|---|---|
| P0 单 agent 打通 | 半天 | `h3ctl`（upload/create/poll/download）+ 一个手动镜头 | 能出 1 个 5 秒 768P 片段，ledger 有账 |
| P1 五个角色 | 1–2 天 | 5 个 preset + `shots.json` schema + G1 | 6 镜 30 秒片，人工只改脚本 |
| P2 自动质检 | 2–3 天 | 抽帧 + `qa/*.json` + 修订环（≤1 轮） | 一次通过率 ≥60%，返工不超预算 |
| P3 工具化 | 2 天 | `h3_render` Host 工具 + 花费审批 + `--dry-run` 强制 | 花钱前必有人批 |
| P4 批量与系列 | 1 天 | workflow 扇出 + 定时任务 + 成本看板 | 一周 5 条，单条成本稳定 |

**先做 P0 的意义**：把 H3 的真实延迟、审核尺度、失败率测出来，再决定要不要 5 个角色。设计里所有数字（并发 3、2 take、30 秒账）都应该被 P0 的实测替换一次。
