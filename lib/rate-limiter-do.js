import { DurableObject } from 'cloudflare:workers';

export class RateLimiterDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS rate_limits (
          bucket_key TEXT PRIMARY KEY,
          window_start INTEGER NOT NULL,
          count INTEGER NOT NULL
        );
      `);
    });
  }

  async consume({ key = 'default', maxRequests = 30, windowMs = 60_000 } = {}) {
    const bucketKey = String(key || 'default').slice(0, 256);
    const safeMax = Math.max(1, Number(maxRequests) || 30);
    const safeWindow = Math.max(1000, Number(windowMs) || 60_000);
    const now = Date.now();

    const row = this.sql
      .exec('SELECT window_start, count FROM rate_limits WHERE bucket_key = ?', bucketKey)
      .toArray()[0];

    let windowStart = now;
    let count = 1;
    if (row && now < Number(row.window_start) + safeWindow) {
      windowStart = Number(row.window_start);
      count = Number(row.count) + 1;
    }

    this.sql.exec(
      `INSERT INTO rate_limits (bucket_key, window_start, count)
       VALUES (?, ?, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         window_start = excluded.window_start,
         count = excluded.count`,
      bucketKey,
      windowStart,
      count
    );

    const resetAt = windowStart + safeWindow;
    const remaining = Math.max(0, safeMax - count);
    const allowed = count <= safeMax;
    const retryAfterSec = allowed ? 0 : Math.max(1, Math.ceil((resetAt - now) / 1000));

    return {
      allowed,
      limit: safeMax,
      remaining,
      resetAt,
      retryAfterSec,
    };
  }

  async fetch(request) {
    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ error: 'Method not allowed' }), {
        status: 405,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const body = await request.json().catch(() => ({}));
    const result = await this.consume(body);
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}
