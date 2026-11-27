// H3 能力边界（开源权重决定的部分）+ provider 差异（云 vs 本地）。
// 一条规则只写一次：所有请求构造都走 validateShot，别在别处再判一遍。

export const LIMITS = {
  duration: { min: 4, max: 15 },
  promptChars: 7000,
  fps: 24,
  // 开源 H3-Base：768 短边，长边受 768×1344 面积上限约束
  shortEdge: 768,
  maxArea: 768 * 1344,
  aspectRatios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16', 'auto'],
  audio: { sampleRate: 32000, channels: 2, languages: 11 },
  reference: {
    maxImages: 9,
    maxVideos: 3,
    maxAudios: 3,
    maxFiles: 12,
    perVideoSeconds: [2, 15],
    totalVideoSeconds: 15,
    totalAudioSeconds: 15,
  },
};

export class CapabilityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CapabilityError';
  }
}

/** 本地开源版没有 H3-Regenerate-2K，2K 只存在于云端。 */
export const RESOLUTIONS = {
  local: ['768P'],
  cloud: ['768P', '2K'],
};

export function validateShot(shot, { provider = 'local', where = 'shot' } = {}) {
  const fail = (msg) => {
    throw new CapabilityError(`${where}: ${msg}`);
  };

  if (!shot.prompt || typeof shot.prompt !== 'string') fail('缺少 prompt');
  if (shot.prompt.length > LIMITS.promptChars) fail(`prompt 上限 ${LIMITS.promptChars} 字符，收到 ${shot.prompt.length}`);

  const { duration } = shot;
  if (typeof duration !== 'number' || Number.isNaN(duration)) fail(`duration 缺失或不是数字：${duration}`);
  if (duration < LIMITS.duration.min || duration > LIMITS.duration.max) {
    fail(`duration 必须在 ${LIMITS.duration.min}–${LIMITS.duration.max}s，收到 ${duration}`);
  }
  if (provider === 'cloud' && !Number.isInteger(duration)) fail(`云端 duration 必须是整数秒，收到 ${duration}`);

  const allowed = RESOLUTIONS[provider] ?? RESOLUTIONS.local;
  if (shot.resolution && !allowed.includes(shot.resolution)) {
    fail(`${provider} 只支持 ${allowed.join(' / ')}，收到 ${shot.resolution}${provider === 'local' ? '（开源版不含 2K 重生模块）' : ''}`);
  }

  const hasKeyframe = Boolean(shot.keyframes?.first || shot.keyframes?.last);
  const refs = shot.references ?? [];
  const ratio = shot.aspectRatio;
  if (ratio && !LIMITS.aspectRatios.includes(ratio)) fail(`aspectRatio 非法：${ratio}`);
  if (ratio === 'auto' && !hasKeyframe) fail('没有关键帧时不能使用 auto 比例');
  if (!ratio) fail('缺少 aspectRatio');

  const counts = { image: 0, video: 0, audio: 0 };
  for (const ref of refs) {
    if (!(ref.type in counts)) fail(`未知参考类型 ${ref.type}`);
    if (!ref.uri) fail(`${ref.type} 参考缺少 uri`);
    counts[ref.type] += 1;
  }
  if (counts.image > LIMITS.reference.maxImages) fail(`参考图上限 ${LIMITS.reference.maxImages}，收到 ${counts.image}`);
  if (counts.video > LIMITS.reference.maxVideos) fail(`参考视频上限 ${LIMITS.reference.maxVideos}，收到 ${counts.video}`);
  if (counts.audio > LIMITS.reference.maxAudios) fail(`参考音频上限 ${LIMITS.reference.maxAudios}，收到 ${counts.audio}`);
  const total = counts.image + counts.video + counts.audio;
  if (total > LIMITS.reference.maxFiles) fail(`混合输入上限 ${LIMITS.reference.maxFiles}，收到 ${total}`);
  // 只有首帧、只有尾帧都合法；两者都给时必须 first → last（toLocalRequest 已按此顺序生成）

  // 本地 ref2va 的 auto 会回落到 16:9，素材是竖屏时会静默变横屏
  if (provider === 'local' && total > 0 && ratio === 'auto') {
    throw new CapabilityError(`${where}: 本地 ref2va 的 auto 会回落 16:9，竖屏项目请显式写 9:16`);
  }

  return { provider, keyframes: hasKeyframe, references: total };
}
