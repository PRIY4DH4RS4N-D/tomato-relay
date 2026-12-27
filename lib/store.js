import { get, put, BlobPreconditionFailedError } from "@vercel/blob";
export const blob = !!process.env.BLOB_READ_WRITE_TOKEN;
async function snapshot(key) {
  const path = "state/" + digest(key) + ".json";
  const item = await get(path, { access: "private", useCache: false });
  return {
    path,
    etag: item?.blob.etag,
    data: item ? await new Response(item.stream).json() : null,
  };
}
import { Redis } from "@upstash/redis";
import { randomBytes, createHash } from "node:crypto";
export const uid = () => randomBytes(18).toString("base64url");
export const digest = (x) => createHash("sha256").update(x).digest("hex");
export function fail(status, message) {
  throw Object.assign(Error(message), { status });
}
export const redis = process.env.UPSTASH_REDIS_REST_URL
  ? Redis.fromEnv({ automaticDeserialization: false })
  : null;
const memory = new Map();
export async function read(key, fallback = null) {
  if (blob) return (await snapshot(key)).data ?? fallback;
  const raw = redis ? await redis.get(key) : memory.get(key);
  return raw ? JSON.parse(raw) : fallback;
}
// Mutators may run again after contention. Keep provider calls outside this loop.
export async function change(key, fn) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (blob) {
      const { path, etag, data } = await snapshot(key);
      const next = fn(data);
      try {
        await put(path, JSON.stringify(next), {
          access: "private",
          addRandomSuffix: false,
          allowOverwrite: !!etag,
          ...(etag ? { ifMatch: etag } : {}),
        });
        return next;
      } catch (e) {
        if (
          !(e instanceof BlobPreconditionFailedError) &&
          !e.message.includes("already exists")
        )
          throw e;
        await new Promise((r) => setTimeout(r, Math.random() * 100));
        continue;
      }
    }
    const raw = redis ? await redis.get(key) : memory.get(key);
    const value = fn(raw ? JSON.parse(raw) : null);
    const next = JSON.stringify(value);
    if (!redis) {
      memory.set(key, next);
      return value;
    }
    const ok = await redis.eval(
      "if (redis.call('get',KEYS[1]) or '') == ARGV[1] then redis.call('set',KEYS[1],ARGV[2]); return 1 end return 0",
      [key],
      [raw || "", next],
    );
    if (ok) return value;
    await new Promise((r) => setTimeout(r, Math.random() * 30));
  }
  fail(503, "storage_busy");
}
export const save = (key, v) => change(key, () => v);
export const append = (key, item, n = 100) =>
  change(key, (old) => [item, ...(old || [])].slice(0, n));
export function settings(x) {
  const cfg = {};
  for (const [k, max] of Object.entries({
    rpm: 10000,
    budget_inr: 1e6,
    token_budget: 1e9,
    ttl: 86400,
    threshold: 1,
  })) {
    if (k in x) {
      if (!Number.isFinite(x[k]) || x[k] < 0 || x[k] > max)
        fail(400, "invalid_" + k);
      cfg[k] = x[k];
    }
  }
  if ("blocked_topics" in x) {
    if (
      !Array.isArray(x.blocked_topics) ||
      x.blocked_topics.some((t) => typeof t !== "string" || !t.trim())
    )
      fail(400, "invalid_topics");
    cfg.blocked_topics = x.blocked_topics;
  }
  if (x.policy) {
    if (!["quality", "fastest", "cheapest"].includes(x.policy))
      fail(400, "invalid_policy");
    cfg.policy = x.policy;
  }
  return cfg;
}
export async function issue(id) {
  const api_key = "tr_" + uid(),
    key = digest(api_key);
  await save("key:" + key, id);
  await change("team:" + id, (t) => ({ ...t, keys: [...t.keys, key] }));
  return { api_key, team_id: id };
}
export function hooksEnabled() {
  const end = process.env.EVAL_UNTIL;
  return (
    process.env.ENABLE_EVAL_HOOKS === "1" &&
    (!end || Date.now() < Date.parse(end))
  );
}
// One shared allowance, even across fresh teams. Count reserved tokens before
// dispatch, including retries of client requests. Never rely on a client ID.
export async function takeAllowance(field, count) {
  if (!hooksEnabled()) fail(403, "evaluation_closed");
  const cap = field === "teams" ? 64 : 120000;
  return change("public-eval-allowance", (old) => {
    const usage = old || { teams: 0, tokens: 0 };
    if (usage[field] + count > cap) fail(429, "evaluation_limit");
    usage[field] += count;
    return usage;
  });
}
export async function create(x, evaluation = false) {
  const config = settings(x);
  if (evaluation) await takeAllowance("teams", 1);
  const id = uid();
  await save("team:" + id, {
    id,
    name: String(x.name || "Team " + id.slice(0, 5)).slice(0, 60),
    policy: "cheapest",
    rpm: 60,
    budget_inr: 50,
    token_budget: 100000,
    ttl: 600,
    threshold: 0.96,
    blocked_topics: [],
    ...config,
    evaluation,
    keys: [],
    routes: {},
    cost: 0,
    tokens: 0,
    holds: {},
    windows: {},
  });
  await append("teams", id, 500);
  return issue(id);
}
export async function reserve(id, key, request, tokens, cost) {
  return change("team:" + id, (t) => {
    const now = Date.now();
    if (!t?.keys.includes(key)) fail(401, "revoked_key");
    const hits = (t.windows[key] || []).filter((ts) => ts > now - 60000);
    if (hits.length >= t.rpm) fail(429, "rpm_exceeded");
    for (const [k, h] of Object.entries(t.holds)) {
      if (h.until < now) delete t.holds[k];
    }
    const pending = Object.values(t.holds);
    if (
      pending.reduce((n, h) => n + h.tokens, t.tokens + tokens) >
        t.token_budget ||
      pending.reduce((n, h) => n + h.cost, t.cost + cost) > t.budget_inr
    )
      fail(429, "budget_exceeded");
    t.windows[key] = [...hits, now];
    t.holds[request] = { tokens, cost, until: now + 180000 };
    return t;
  });
}
export const settle = (id, request, tokens, cost) =>
  change("team:" + id, (t) => {
    if (t.holds[request]) {
      delete t.holds[request];
      t.tokens += tokens;
      t.cost += cost;
    }
    return t;
  });
