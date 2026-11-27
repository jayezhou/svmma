# Short-video studio (H3)

Five agent presets for producing vertical short videos with a **locally deployed open MiniMax H3** model. The bundle contributes an agent roster and the rules those agents follow; the transport is a plain CLI in a checkout next to it.

## What you get

| Preset | Owns | Never does |
|---|---|---|
| 执行器 `sv-executor` | runs the pipeline, stops at unapproved gates, reports numbers | write prompts, decide the cut |
| 编剧 `sv-writer` | script.md and the shots.json skeleton from a one-line brief | write prompts, render |
| 分镜导演 `sv-director` | `payload` of each shot, first/last-frame chains | change shot ids, call the server |
| 质检 `sv-qa` | `qa/<shot>.json` verdicts | edit shots, renders, project.json |
| 剪辑 `sv-editor` | timeline, subtitles, master cut | use unselected takes |

## Requirements

- A local H3 deployment that accepts `POST /v2/video_generation`, returns a `task_id`, and answers `GET /v2/query/video_generation/{id}`. Point the CLI at it with `H3_PROVIDER=local` and `H3_LOCAL_BASE_URL`.
- `h3ctl` from the `svmma` checkout (`node src/h3ctl.mjs …`). Set `SVMMA_HOME` if the checkout is not `E:/GitHub/svmma`.
- ffmpeg on `tools/*/bin` or `PATH` for assembly and frame extraction.

## Running the mock

`h3ctl mock` starts the contract-faithful stand-in in the foreground and prints the `H3_LOCAL_BASE_URL` to use. It is not auto-started: the bundle's own mock row is `disabled` on purpose, because mounting the plugin at Host scope registers a second global `h3ctl` tool that no agent can see and that can collide with the preset-scoped one.

Start it per session, in a terminal tab or as a background job. It dies with the DSH process, so a restart means starting it again.

## Mock service (no GPU needed)

The bundle ships a contract-faithful stand-in for the local SGLang endpoint. It is a second plugin row in the same package, **disabled by default** so installing the bundle never occupies a port.

Enable it in the profile patch:

```yaml
- id: sv-mock
  name: '@local/svmma'
  config:
    enabled: true
    port: 30010
    latencyMs: 4000
    failRate: 0
    warmupMs: 0
```

| Field | Meaning |
|---|---|
| `port` | listens on `127.0.0.1:<port>` |
| `latencyMs` | simulated generation time before `completed` |
| `failRate` | 0–1 chance a job ends `failed`, for exercising the failure path |
| `warmupMs` | `/health` returns 503 for this long, imitating model warmup |
| `fixture` | MP4 returned by `/content`; defaults to the bundled `mock/fixture.mp4` |

Point the CLI at it from the shell the agents use (`H3_LOCAL_BASE_URL=http://127.0.0.1:30010`, `H3_PROVIDER=local`).

It implements `POST /v1/videos`, `GET /v1/videos/{id}`, `GET /v1/videos/{id}/content`, `GET /health` — and it **validates**: `t2va` with conditions, `fl2va` with a wrong `frame_index` order, `ref2va` without a reference, `short_edge != 768`, and out-of-range durations all return 400 with the same wording the real server uses. That is the point: a schema drift fails here instead of after a ten-minute render.

It cannot replace a real card: latency, model quality, FL2VA/Ref2VA partition behaviour, OOM, and warmup duration are all unverified by it.

## Boundaries the presets enforce

4–15 s integer clips · 24 fps · 768P native, 2K only by regeneration · exactly one `text` item per payload · any image/video input forces `ratio=adaptive` · `last_frame` needs `first_frame` · ≤9 reference images, ≤3 videos (2–15 s each, ≤15 s total), ≤3 audios (≤15 s total), ≤12 files · prompt ≤7000 chars.

The presets reject an out-of-range request up front: one 768P render costs minutes of GPU time, and discovering a limit after the fact is the expensive failure.

## Reproducible delivery

The final cut is not an agent decision. `h3ctl cut` takes the QA verdicts, selects the passing take per shot, chains the last frames, times the timeline, and assembles — in that order, every run, with no discretion. A shot that has neither a QA pass nor a human selection stops the cut instead of being filled in.

Reproducing a take is separate from re-rendering it. Every submit archives the exact request body under `payloads/<shot>-take-<n>.json` (provider, base URL, seed, steps, and the verbatim body). `h3ctl reproduce` re-submits that body byte-for-byte; `render` would produce a new take, not the same one.

`h3ctl manifest` then records the sha256 of every selected take and of the master, together with the provider and Node version. Two deliveries are the same delivery when their manifests match.

What still varies between machines: the SGLang build, quantisation, and sampling defaults on the server. The manifest records what the client sent, not what the server ran — pin the server image and revision separately.

## Known constraint: one plugin hides the whole preset

Mounting `@deepseek-ai/dsh-tool-fs-search` in a preset makes that preset silently disappear from the preset picker on this DSH build: the declaration row still reports `active`, `--dump-config` still composes it, and nothing prints a diagnostic. Established by nine single-delta probe presets, 2026-11-26.

The executor therefore mounts `tool-fs` only. `lint-bundle` now rejects `tool-fs-search` inside any preset, so this cannot regress quietly.

## Sequencing lives in the CLI

`h3ctl next --project <dir>` reads the project state and prints the next action: which role acts, which tool to call, the commands to run, and (when a role is needed) the prompt to give it. `--json` emits the same thing for programs.

The executor preset is therefore a console, not a director: its persona tells it to run `next` and obey. Ordering is data, testable without a GPU, and identical no matter which model runs the session.

`next` never writes files, renders, or spends. When a shot has used its take budget and still fails QA, it reports `blocked` instead of scheduling another render.

## Why there is no workflow script

An earlier version shipped `workflows/produce.js` and assigned roles per phase with `agent({ agent_preset: ... })`. That does not work on this DSH build: the workflow `agent()` accepts only `label`, `phase`, `schema`, `provider`, and `model` — a preset option is rejected at once, and children inherited the caller's toolset instead of the role's.

Role isolation only exists on the `subagent` tool, which takes `agent_preset` when the calling preset lists `allowedAgentPresets`. So the executor drives the pipeline itself, in a fixed order, and delegates each role through `subagent`:

brief -> writer -> validate -> script gate -> director -> validate -> one style-lock render -> style_lock gate -> render -> stats -> frames -> qa -> at most one revision -> cut -> manifest

Determinism comes from two places instead of a script: the CLI refuses the expensive mistakes (render past a gate, cut with no QA pass, 2K on a local deployment), and the persona fixes the order. The gap that remains: an executor that ignores its persona can still reorder the cheap steps.

## Reproducible delivery

The final cut is not an agent decision. `h3ctl cut` takes the QA verdicts, selects the passing take per shot, chains the last frames, times the timeline, and assembles — in that order, every run, with no discretion. A shot that has neither a QA pass nor a human selection stops the cut instead of being filled in.

Reproducing a take is separate from re-rendering it. Every submit archives the exact request body under `payloads/<shot>-take-<n>.json` (provider, base URL, seed, steps, and the verbatim body). `h3ctl reproduce` re-submits that body byte-for-byte; `render` would produce a new take, not the same one.

`h3ctl manifest` then records the sha256 of every selected take and of the master, together with the provider and Node version. Two deliveries are the same delivery when their manifests match.

What still varies between machines: the SGLang build, quantisation, and sampling defaults on the server. The manifest records what the client sent, not what the server ran — pin the server image and revision separately.

## Orchestration

`workflows/produce.js` is a workflow script for the `workflow` tool. Pass it as `script` with args:

```json
{ "project": ".local/demo", "tier": "final", "maxTakes": 2, "revise": true }
```

Give it `brief` and it starts one phase earlier: the writer turns that brief into script.md plus the shots.json skeleton. Its phases were: entry check -> brief (writer) -> precheck -> payloads (director) -> render -> QA -> one revision -> cut.

The script has no filesystem or network access by design; every action goes through an agent that carries a preset. It also stops before spending when the precheck finds an unapproved gate or a validation error, so a broken shot list never reaches a render.

Two things it deliberately does not do: it never approves a gate (that is a human decision), and it never retries a failed shot more than once per run.

## Human review

Humans approve an artifact, not a chat message. `h3ctl review` writes `review/storyboard.jpg` (one frame per shot, stacked into a single image) plus `review/packet.md` (durations, take ids, QA verdicts, camera tag, gate state, approval log). The executor shows that image and asks one question with three answers: pass, change shot N, redo the batch.

Approvals are attributable. `h3ctl gate --approve --by human:<name>` and `h3ctl select --by human:<name>` record a name and a timestamp in `project.json.approvals` and in the ledger; `cut` accepts a shot only when its QA verdict is pass or its selection was made by a human. `--by agent` is the default, so an agent cannot quietly mark its own work approved.

Reference assets are meant to be locked before a storyboard is approved: approving a frame is meaningless if the character or product drifts later. `h3ctl chain` covers shot-to-shot continuity; a character/product reference sheet step is still missing.

## Approval records, not gate strings

A gate counts as approved only when `project.json.approvals` holds an entry for it, which only `h3ctl gate --approve --by human:<name>` writes. Editing `gates.script = "approved"` by hand has no effect: the CLI treats it as pending and says so. The same applies to raising `cap_usd` or `cap_gpu_minutes` by hand — the guard reads the file, but the audit trail is what makes an approval real.

## A gate must show its material

Before any take exists, `h3ctl review` prints a text shot list (id, beat, seconds, one line of what is seen) instead of failing on "nothing to review". The executor is instructed to paste that table into the approval question: asking a human to approve a file path is not a gate, it is a formality.

## The style-lock bootstrap

The first render cannot require `style_lock`, because that shot is the material the human approves the style from. `render` detects "no take has succeeded yet" and exempts `style_lock` for that one run, printing why. As soon as any take exists, the gate applies again — the exemption cannot be reused to slip a batch through.

## Gates and validation

Two things the CLI enforces so the presets do not have to be trusted:

- **Gates.** `project.json.gates` holds `script`, `style_lock`, and `final`. A render of the `explore` tier requires `script: approved`; `final` and `hero` also require `style_lock: approved`. `render` exits with code 2 and names the blocking gate instead of spending GPU time. `h3ctl gate --project <dir>` lists them; `--name <gate> --approve` approves one.
- **Validation.** `h3ctl validate --project <dir>` builds every shot's payload without submitting it, and reports: out-of-range duration, missing prompt, duplicate shot ids, a `selected` take that did not succeed, a take file that no longer exists, and a `keyframes.*` URI pointing at a missing file. Run it before a batch, not after.

Both are also enforced at the persona level — the executor is told to validate and to approve gates only after a human looked, and the director is told to validate after editing a shot — but the CLI is what actually refuses.

## Cost model

Three separate budgets, because the three layers bill differently:

| Layer | Runs where | Billed in | Control |
|---|---|---|---|
| Video | local SGLang H3 | GPU minutes | `budget.cap_gpu_minutes`; serial, one GPU |
| Image | MiniMax official (H3-Image) | per image, ~$0.03 at 2K | `budget.cap_usd`; `--dry-run` before a batch |
| LLM | MiniMax official (M3.1-Flash) | per token | model choice: Flash at $0.15/$0.60 per M token |

Exploration comes from shorter clips and fewer retakes, not from a cheaper resolution tier — the open model has no 480P tier. Images are cheap enough to use as keyframes but not as a substitute for retakes.

M3.1-Flash is the default on purpose: same 1M context and the same image input as M3, at half the price. It always thinks and that thinking is billed, so a role that only needs to rewrite one prompt should be given a narrow task rather than an open-ended one.

## Limits

- Presets are prompt and tool scoping. A determined agent can still run `h3ctl` badly; the CLI's budget guard is the enforcement point, not the persona.
- Nothing here merges or trims automatically beyond `h3ctl assemble`; the editor preset does the rest with ffmpeg.
- The local deployment's task schema is assumed, not verified against your build. If your server returns `url` instead of `content.url`, the CLI already accepts both; other differences need a mapping change.
