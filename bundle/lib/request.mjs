// 云端 /v2 与本地 SGLang /v1/videos 的接口差异，以及两边的请求映射。
// 依据：platform.minimax.io/docs/guides/video-generation（云）
//       platform.minimax.io/docs/guides/local-deploy-h3 + docs.sglang.io/cookbook/diffusion/MiniMax/MiniMax-H3（本地）
//
// 结论：两者不是同一套 schema。云端是 content[] 多模态数组；本地是 prompt + conditions[]，
// 并且在 target 里描述画幅和时长。中间必须有这一层翻译，否则换 provider 就要改业务代码。

export const FRAME_GRID = 17; // 帧数 = 17k + 5（24fps 下 4–15 秒）

export function framesFor(seconds) {
  const raw = Math.round(seconds * 24);
  // k 的下限 6 = 107 帧（模型最短约 4.46s），上限 21 = 362 帧（15s）
  const k = Math.min(21, Math.max(6, Math.round((raw - 5) / FRAME_GRID)));
  return FRAME_GRID * k + 5;
}

/** 时长会被模型吸附到帧网格：请求 5s 实际得到 124 帧 = 5.167s。 */
export function snappedSeconds(seconds) {
  return Number((framesFor(seconds) / 24).toFixed(3));
}

const ROLE_BY_POSITION = { first: 'first_frame', last: 'last_frame' };

/**
 * 规范请求（与 provider 无关）：
 * {
 *   prompt, duration, aspectRatio,
 *   keyframes: { first?: uri, last?: uri },
 *   references: [{ type: 'image'|'video'|'audio', uri }],
 *   generateAudio, seed
 * }
 */
export function toLocalRequest(shot) {
  const hasKeyframes = Boolean(shot.keyframes?.first || shot.keyframes?.last);
  const refs = shot.references ?? [];
  const task = refs.length > 0 ? 'ref2va' : hasKeyframes ? 'fl2va' : 't2va';

  const conditions = [];
  if (shot.keyframes?.first) {
    conditions.push({ type: 'image', uri: shot.keyframes.first, role: 'keyframe', frame_index: 0 });
  }
  if (shot.keyframes?.last) {
    conditions.push({ type: 'image', uri: shot.keyframes.last, role: 'keyframe', frame_index: -1 });
  }
  for (const ref of refs) {
    conditions.push({ type: ref.type, uri: ref.uri, role: 'reference', ...(ref.startTimeSeconds ? { start_time_seconds: ref.startTimeSeconds } : {}) });
  }

  const body = {
    // 本地服务的 model 是 Hub 仓库 id，不是 MiniMax-H3
    model: process.env.H3_LOCAL_MODEL ?? 'MiniMaxAI/MiniMax-H3',
    prompt: shot.prompt,
    seconds: shot.duration,
    task,
    conditions,
    target: {
      short_edge: 768,
      // 有 keyframe 时比例由素材决定；ref2va 的 auto 会回落到 16:9
      aspect_ratio: hasKeyframes && refs.length === 0 ? 'auto' : shot.aspectRatio,
      duration_seconds: shot.duration,
    },
    num_outputs_per_prompt: 1,
    num_inference_steps: shot.steps ?? Number(process.env.H3_STEPS ?? 50),
    flow_shift: shot.flowShift ?? 12.0,
    audio_flow_shift: shot.audioFlowShift ?? 3.0,
    seed: shot.seed ?? 1101,
    ...(shot.generateAudio === false ? { generate_audio: false } : {}),
  };
  return body;
}

export function toCloudRequest(shot) {
  const content = [{ type: 'text', text: shot.prompt }];
  if (shot.keyframes?.first) content.push({ type: 'image_url', image_url: { url: shot.keyframes.first }, role: 'first_frame' });
  if (shot.keyframes?.last) content.push({ type: 'image_url', image_url: { url: shot.keyframes.last }, role: 'last_frame' });
  for (const ref of shot.references ?? []) {
    const key = `${ref.type}_url`;
    content.push({ type: key, [key]: { url: ref.uri }, role: `reference_${ref.type}` });
  }

  const hasMedia = content.length > 1;
  const body = {
    model: shot.model,
    content,
    duration: Math.round(shot.duration),
    resolution: shot.resolution,
  };
  body.ratio = hasMedia ? 'adaptive' : shot.aspectRatio;
  if (shot.generateAudio !== undefined) body.generate_audio = shot.generateAudio;
  return body;
}

/** 统一解析任务状态：本地 completed / 云端 succeeded。 */
export function parseTask(provider, json) {
  const t = json.task ?? json.data ?? json;
  const raw = String(t.status ?? '').toLowerCase();
  const status = {
    completed: 'succeeded', succeeded: 'succeeded', success: 'succeeded',
    failed: 'failed', error: 'failed',
    cancelled: 'cancelled', canceled: 'cancelled',
  }[raw] ?? raw;
  return {
    status,
    // 云端给 URL；本地只给 id + /content 端点
    url: t.content?.url ?? t.video_url ?? t.url ?? null,
    error: t.error ?? t.message ?? json.error ?? null,
  };
}
