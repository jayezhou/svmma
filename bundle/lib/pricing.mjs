// 官方价目（USD / 输出秒），来源 platform.minimax.io/docs/pricing（2026-11 抓取）。
// 价格变了只改这里；未知型号/分辨率直接报错，不猜。
export const PRICES = {
  'MiniMax-H3': { '2K': 0.13, '768P': 0.08 },
  'MiniMax-H3-Highspeed': { '768P': 0.06, '480P': 0.04 },
  'MiniMax-H3-Lite': { '768P': 0.04, '480P': 0.025 },
};

// 768P → 2K 重生单独计费
export const REGEN_2K_PER_SEC = 0.05;

export function unitPrice(model, resolution) {
  const row = PRICES[model];
  if (!row) throw new Error(`未知模型 ${model}；请在 src/lib/pricing.mjs 补价格后再渲染`);
  const price = row[resolution];
  if (price == null) throw new Error(`${model} 不支持 ${resolution}，可选：${Object.keys(row).join(' / ')}`);
  return price;
}

export function estimateCost(payload) {
  const unit = unitPrice(payload.model, payload.resolution);
  return { unitPerSec: unit, seconds: payload.duration, usd: Number((unit * payload.duration).toFixed(4)) };
}
