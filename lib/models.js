import { sequence, price } from "../public/rules.js";
export { price };
import { getVercelOidcTokenSync } from "@vercel/oidc";
export function oidc() {
  try {
    return getVercelOidcTokenSync();
  } catch {
    return null;
  }
}
import { fail } from "./store.js";
import { scrub } from "./policy.js";
const env = process.env;
// Compatibility with a production secret whose name cannot be edited in place.
export function providerKey(provider) {
  return (
    env[provider.toUpperCase() + "_API_KEY"] ||
    (provider === "openai" ? env.OPENAII_API_KEY : undefined)
  )?.trim();
}
export const models = {
  openai: env.OPENAI_MODEL || "gpt-4o-mini",
  gemini: env.GEMINI_MODEL || "gemini-3.5-flash-lite",
};
export const names = Object.keys(models);
const origins = {
  openai: "https://api.openai.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
};
const stats = { openai: { ms: 900 }, gemini: { ms: 800 } };
export function order(policy, model) {
  return sequence(policy, model, models, stats);
}
export async function infer(provider, params) {
  const state = stats[provider],
    start = Date.now();
  if (state.until > start || state.probe) fail(503, "circuit_open");
  const direct = providerKey(provider);
  const token = direct || oidc();
  if (!token) fail(503, "credentials_missing");
  const url = env.TEST_ORIGIN
    ? env.TEST_ORIGIN + "/" + provider
    : direct
      ? origins[provider]
      : "https://ai-gateway.vercel.sh/v1";
  const model =
    (direct ? "" : provider === "openai" ? "openai/" : "google/") +
    models[provider];
  if (state.until) state.probe = true;
  try {
    const r = await fetch(url + "/chat/completions", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...scrub(params),
        model,
        ...(params.stream ? { stream_options: { include_usage: true } } : {}),
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) {
      const detail = (await r.json().catch(() => null))?.error;
      const code = detail?.code;
      if (
        r.status === 429 &&
        /quota|billing|credits/i.test(detail?.message || "")
      )
        fail(429, "insufficient_quota");
      if (r.status === 429 && code === "rate_limit_exceeded")
        fail(429, "rate_limit_exceeded");
      if (code === "insufficient_quota") fail(429, "insufficient_quota");
      fail(
        r.status,
        r.status === 403 && !direct
          ? "gateway_access_denied"
          : "upstream_" + r.status,
      );
    }
    const value = params.stream ? r.body : await r.json();
    Object.assign(state, {
      ms: state.ms * 0.7 + 0.3 * (Date.now() - start),
      errors: 0,
      until: 0,
    });
    return value;
  } catch (e) {
    if (!e.status || e.status === 429 || e.status >= 500) {
      state.errors = (state.errors || 0) + 1;
      if (
        state.errors >= 3 ||
        state.probe ||
        e.message === "insufficient_quota"
      )
        state.until = Date.now() + 30000;
    }
    if (e.status) throw e;
    fail(504, "transport_error");
  } finally {
    state.probe = false;
  }
}
export async function route(list, params, chaos, attempts = []) {
  let last;
  for (const provider of list) {
    if (provider === chaos) {
      attempts.push({ provider, outcome: "simulated outage", ms: 0 });
      continue;
    }
    for (let i = 0; i < 2; i++) {
      const start = Date.now();
      try {
        const result = await infer(provider, params);
        attempts.push({
          provider,
          outcome: "accepted",
          ms: Date.now() - start,
        });
        return { provider, result };
      } catch (e) {
        attempts.push({
          provider,
          outcome: e.status ? e.message : "transport_error",
          ms: Date.now() - start,
        });
        last = e;
        if (
          e.message === "credentials_missing" ||
          e.message === "circuit_open" ||
          e.message === "insufficient_quota" ||
          [401, 403, 404].includes(e.status)
        )
          break;
        if (e.status < 500 && e.status !== 429) throw e;
        if (!i)
          await new Promise((resolve) =>
            setTimeout(resolve, 80 + Math.random() * 60),
          );
      }
    }
  }
  fail(503, last?.message || "no_provider");
}

export async function catalog(provider) {
  const token = providerKey(provider);
  if (!token) return { provider, status: "not_configured" };
  const result = await fetch(origins[provider] + "/models", {
    headers: { authorization: "Bearer " + token },
    signal: AbortSignal.timeout(8000),
  });
  const data = await result.json().catch(() => null);
  return {
    provider,
    status: result.status,
    available: data?.data
      ?.map((m) => m.id)
      .filter((id) => /flash|gpt-4o-mini/.test(id)),
  };
}
