import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function ledgerPath(projectDir) {
  return join(projectDir, 'ledger.jsonl');
}

export function appendEntry(projectDir, entry) {
  const file = ledgerPath(projectDir);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, 'utf8');
}

export function readLedger(projectDir) {
  const file = ledgerPath(projectDir);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { status: 'corrupt', raw: line };
      }
    });
}

export function totalSpent(entries) {
  return Number(
    entries
      .filter((e) => e.status === 'succeeded')
      .reduce((sum, e) => sum + (Number(e.cost_usd) || 0), 0)
      .toFixed(4),
  );
}

/** 本地部署的预算单位：GPU 秒（按任务实测墙钟计）。 */
export function totalGpuSeconds(entries) {
  return entries
    .filter((e) => e.status === 'succeeded')
    .reduce((sum, e) => sum + (Number(e.gpu_seconds) || 0), 0);
}

/** 幂等：同一份 payload 已成功过就不再花钱 */
export function findSuccess(entries, payloadSha) {
  return entries.find((e) => e.status === 'succeeded' && e.payload_sha === payloadSha);
}

export function inFlightTaskIds(entries) {
  const done = new Set(entries.filter((e) => e.status === 'succeeded').map((e) => e.payload_sha));
  return new Map(
    entries
      .filter((e) => e.status === 'submitted' && !done.has(e.payload_sha))
      .map((e) => [e.payload_sha, e.task_id]),
  );
}
