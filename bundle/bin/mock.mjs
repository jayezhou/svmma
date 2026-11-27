#!/usr/bin/env node
// 单独跑 mock 服务的 CLI 外壳：node mock/h3-server.mjs
import { startMockServer } from '../mock/server.mjs';

const env = process.env;
const server = await startMockServer({
  port: Number(env.MOCK_PORT ?? 30010),
  latencyMs: Number(env.MOCK_LATENCY_MS ?? 4000),
  failRate: Number(env.MOCK_FAIL_RATE ?? 0),
  warmupMs: Number(env.MOCK_WARMUP_MS ?? 0),
  ...(env.MOCK_FIXTURE ? { fixture: env.MOCK_FIXTURE } : {}),
  ...(env.MOCK_HOST ? { host: env.MOCK_HOST } : {}),
});

console.log(`mock H3 on ${server.url}（契约：/v1/videos、/v1/videos/{id}、/v1/videos/{id}/content、/health）`);
console.log(`h3ctl 指向它：H3_PROVIDER=local H3_LOCAL_BASE_URL=${server.url}`);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await server.close();
    process.exit(0);
  });
}
