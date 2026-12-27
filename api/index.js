import { catalog, providerKey } from "../lib/models.js";
import {
  hooksEnabled,
  blob,
  redis,
  uid,
  read,
  save,
  change,
  append,
  create,
  issue,
  settings,
  fail,
} from "../lib/store.js";
import { models, names, oidc } from "../lib/models.js";
import { chat, later } from "../lib/chat.js";
import { evaluate, refund } from "../lib/jobs.js";
const env = process.env;
async function dispatch(req, res, path, b) {
  const post = req.method === "POST",
    token = req.headers.authorization?.replace(/^Bearer /, "") || "";
  if (path === "/health")
    return {
      ok: true,
      storage: blob ? "Private Blob" : redis ? "Redis" : "Temporary memory",
      providers: names.filter((n) => providerKey(n) || oidc()),
      eval: hooksEnabled(),
    };
  if (path === "/v1/models")
    return {
      object: "list",
      data: Object.values(models).map((id) => ({ id, object: "model" })),
    };
  if (post && path === "/v1/chat/completions")
    return chat(
      b,
      token,
      /^fail-provider=(openai|gemini)$/.exec(
        req.headers["x-tomato-chaos"],
      )?.[1],
      res,
    );
  if (hooksEnabled()) {
    if (path === "/api/eval/providers") return { providers: names };
    if (post && path === "/api/eval/team") {
      if (JSON.stringify(b).length > 2048) fail(413, "settings_too_large");
      return create(
        {
          rpm: Math.min(100, b.rpm ?? 30),
          budget_inr: Math.min(2, b.budget_inr ?? 1),
          blocked_topics: b.blocked_topics ?? [],
        },
        true,
      );
    }
  }
  if (!env.ADMIN_TOKEN || token !== env.ADMIN_TOKEN)
    fail(401, "admin_required");
  if (path === "/api/catalog") return Promise.all(names.map(catalog));
  if (post && path === "/api/teams") return create(b);
  const [, api, type, id, action, value] = path.split("/");
  if (type === "teams" && id) {
    if (!(await read("team:" + id))) fail(404, "missing_team");
    if (action === "keys" && post) return issue(id);
    if (action === "keys" && req.method === "DELETE")
      return change("team:" + id, (t) => ({
        ...t,
        keys: t.keys.filter((k) => k !== value),
      }));
    if (action === "routes" && post && b.route && b.policy)
      return change("team:" + id, (t) => ({
        ...t,
        routes: { ...t.routes, [b.route]: settings(b).policy },
      }));
    if (req.method === "PATCH")
      return change("team:" + id, (t) => ({ ...t, ...settings(b) }));
  }
  if (type === "prompts" && post) {
    if (value === "promote")
      return change("prompt:" + id, (p) => {
        if (!p?.versions[Number(action) - 1]) fail(404, "unknown_version");
        return { ...p, live: Number(action) };
      });
    if (!/^[\w-]{1,50}$/.test(b.id) || !b.template) fail(400, "invalid_prompt");
    const p = await change("prompt:" + b.id, (old) => ({
      id: b.id,
      live: old?.live || 1,
      versions: [...(old?.versions || []), b.template],
    }));
    await change("prompts", (x) => [...new Set([b.id, ...(x || [])])]);
    return p;
  }
  if (post && type === "datasets") {
    if (
      !b.cases?.length ||
      b.cases.length > 20 ||
      b.cases.some((c) => !c.input || !c.expected)
    )
      fail(400, "invalid_cases");
    const id = b.id || uid();
    await save("dataset:" + id, b.cases);
    return { id };
  }
  if (type === "evals") {
    if (post) {
      const id = uid();
      await save("job:" + id, { status: "queued" });
      later(evaluate(id, b));
      return { id };
    }
    return read("job:" + id);
  }
  if (post && type === "refund")
    return refund(
      b.order,
      b.api_key,
      env.VERCEL_URL
        ? "https://" + env.VERCEL_PROJECT_PRODUCTION_URL
        : "http://localhost:" + (env.PORT || 3000),
    );
  if (type === "dashboard" || type === "metrics" || type === "traces") {
    const traces = await read("traces", []);
    const teams = await Promise.all(
      (await read("teams", [])).map(async (id) => {
        const { windows, holds, ...t } = await read("team:" + id);
        const rows = traces.filter((r) => r.team === id),
          times = rows.map((r) => r.ms).sort((a, b) => a - b);
        const pct = (p) => times[Math.ceil(times.length * p) - 1] || 0;
        return {
          ...t,
          p50: pct(0.5),
          p95: pct(0.95),
          errors:
            rows.filter((r) => r.status >= 400).length / (rows.length || 1),
        };
      }),
    );
    return {
      teams,
      traces,
      shadow: await read("shadow", []),
      prompts: await Promise.all(
        (await read("prompts", [])).map((id) => read("prompt:" + id)),
      ),
    };
  }
  fail(404, "unknown_endpoint");
}
export default async function handler(req, res) {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  try {
    let body = req.body;
    if (body === undefined) {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      body = raw;
    }
    if (typeof body === "string") body = JSON.parse(body || "{}");
    const result = await dispatch(
      req,
      res,
      new URL(req.url, "http://localhost").pathname,
      body || {},
    );
    if (!res.headersSent) res.end(JSON.stringify(result));
  } catch (e) {
    if (res.headersSent) return res.end();
    res.statusCode = e.status || (e instanceof SyntaxError ? 400 : 500);
    res.end(
      JSON.stringify({
        error: {
          message: e.status ? e.message : "request_failed",
          code: res.statusCode,
        },
      }),
    );
  }
}
