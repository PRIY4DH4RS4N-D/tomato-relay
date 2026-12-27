import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
for (const k of [
  "VERCEL_URL",
  "BLOB_READ_WRITE_TOKEN",
  "UPSTASH_REDIS_REST_URL",
  "VERCEL_OIDC_TOKEN",
])
  delete process.env[k];
Object.assign(process.env, {
  ADMIN_TOKEN: "test-admin",
  OPENAI_API_KEY: "test",
  GEMINI_API_KEY: "test",
  ENABLE_EVAL_HOOKS: "1",
  SHADOW_RATE: "0",
});
let server,
  origin,
  handler,
  seen = [];
const mock = createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const b = JSON.parse(raw);
  seen.push(b);
  if (raw.includes("throttle") && req.url.startsWith("/gemini")) {
    res.writeHead(429);
    return res.end();
  }
  if (raw.includes("upstream_failure") && req.url.startsWith("/gemini")) {
    res.writeHead(503);
    return res.end();
  }
  const usage = { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 };
  if (b.stream) {
    await new Promise((r) => setTimeout(r, 40));
    return res.end(
      "data: " +
        JSON.stringify({ choices: [{ delta: { content: "yes" } }], usage }) +
        "\n\ndata: [DONE]\n\n",
    );
  }
  let message = { role: "assistant", content: "yes" };
  if (b.response_format)
    message.content = raw.includes("Correct the JSON")
      ? '{"answer":true}'
      : "bad";
  if (b.tools) {
    const n = b.messages.filter((m) => m.role === "tool").length;
    if (n < 2)
      message = {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "c" + n,
            type: "function",
            function: {
              name: ["get_order", "refund_order"][n],
              arguments: '{"order_id":"TOM-1001"}',
            },
          },
        ],
      };
  }
  res.end(JSON.stringify({ choices: [{ message }], usage }));
});
async function listen(server) {
  server.listen(0);
  await once(server, "listening");
  return "http://localhost:" + server.address().port;
}
before(async () => {
  process.env.TEST_ORIGIN = await listen(mock);
  handler = (await import("./api/index.js")).default;
  server = createServer(handler);
  origin = await listen(server);
  process.env.PORT = String(server.address().port);
});
after(() => {
  server.close();
  mock.close();
});
async function api(path, data, key = "test-admin", headers = {}) {
  const r = await fetch(origin + path, {
    method: data ? "POST" : "GET",
    headers: {
      authorization: "Bearer " + key,
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(data),
  });
  return { status: r.status, ...(await r.json()) };
}
async function team(settings = {}) {
  return (await api("/api/eval/team", settings)).api_key;
}
const request = (key, text, more = {}, header = {}) =>
  api(
    "/v1/chat/completions",
    { model: "auto", messages: [{ role: "user", content: text }], ...more },
    key,
    header,
  );
test("authentication and policy deny before provider access", async () => {
  assert.equal((await api("/api/dashboard", undefined, "wrong")).status, 401);
  const key = await team({ blocked_topics: ["politics"] });
  assert.equal((await request(key, "Politics")).status, 400);
  assert.equal(
    (await request(await team({ budget_inr: 0 }), "hi")).status,
    429,
  );
  assert.equal(seen.length, 0);
});
test("redaction, isolated cache and forced fallback bypass", async () => {
  const a = await team(),
    b = await team();
  const msg = "Reach ९८७६५४३२१० a@a.org ABCDE1234F 1234 5678 9123";
  const opts = { temperature: 0 };
  await request(a, msg, opts);
  assert.equal(
    seen.at(-1).messages[0].content,
    "Reach [PHONE] [EMAIL] [PAN] [AADHAAR]",
  );
  assert.equal((await request(a, msg, opts)).tomato.cache_hit, true);
  assert.equal((await request(b, msg, opts)).tomato.cache_hit, false);
  const out = await request(a, msg, opts, {
    "X-Tomato-Chaos": "fail-provider=gemini",
  });
  assert.equal(out.tomato.provider, "openai");
  assert.ok(out.tomato.fallback);
});
test("RPM enforced under concurrency", async () => {
  const key = await team({ rpm: 2 });
  const result = await Promise.all(
    Array.from({ length: 8 }, () => request(key, "test")),
  );
  assert.equal(result.filter((x) => x.status === 429).length, 6);
});
test("retry 429 then switch provider", async () => {
  const n = seen.length;
  assert.equal(
    (await request(await team(), "throttle")).tomato.provider,
    "openai",
  );
  assert.equal(seen.length - n, 3);
});
test("schema repair and reconciliation", async () => {
  const t = await api("/api/teams", {});
  const result = await request(t.api_key, "check", {
    response_format: {
      type: "json_schema",
      json_schema: {
        schema: {
          type: "object",
          required: ["answer"],
          properties: { answer: { type: "boolean" } },
        },
      },
    },
  });
  assert.equal(result.choices[0].message.content, '{"answer":true}');
  assert.equal(
    (await api("/api/dashboard")).teams.find((x) => x.id === t.team_id).tokens,
    26,
  );
});
test("eval comparison, promotion and variable interpolation", async () => {
  for (const template of ["first", "next {{style}}"])
    await api("/api/prompts", { id: "p", template });
  await api("/api/prompts/p/2/promote", {});
  await request((await api("/api/teams", {})).api_key, "hi", {
    prompt_id: "p",
    prompt_variables: { style: "brief" },
  });
  assert.equal(seen.at(-1).messages[0].content, "next brief");
  const data = await api("/api/datasets", {
    cases: [{ input: "hi", expected: "yes" }],
  });
  const job = await api("/api/evals", { dataset_id: data.id, prompt_id: "p" });
  for (let i = 0; i < 50; i++) {
    const r = await api("/api/evals/" + job.id);
    if (r.status === "done") {
      assert.equal(r.rows.length, 4);
      assert.ok(r.rows.every((x) => x.accuracy === 1));
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail("eval did not complete");
});
test("agent uses gateway tools and prevents duplicate refund", async () => {
  const body = { api_key: await team(), order: "TOM-1001" };
  const a = await api("/api/refund", body),
    b = await api("/api/refund", body);
  assert.ok(a.order.refunded);
  assert.match(a.answer, /INR 480/);
  assert.equal(a.order.receipt, b.order.receipt);
  assert.equal(a.traces.length, 3);
});
test("50 concurrent SSE completions", async () => {
  const key = await team({ rpm: 60 });
  const times = await Promise.all(
    Array.from({ length: 50 }, async () => {
      const start = performance.now();
      const r = await fetch(origin + "/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: "Bearer " + key,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          messages: [{ role: "user", content: "bench" }],
          stream: true,
          max_tokens: 16,
        }),
      });
      assert.equal(r.status, 200);
      assert.match(await r.text(), /\[DONE\]/);
      return performance.now() - start;
    }),
  );
  const rows = (await api("/api/dashboard")).traces.slice(0, 50);
  assert.equal(rows.filter((r) => r.tokens === 13).length, 50);
  const p95 = (x) => Math.round(x.sort((a, b) => a - b)[47]);
  const report = {
    streams: 50,
    provider: "local HTTP mock with 40ms delay",
    storage: "memory",
    clientP95: p95(times),
    gatewayP95: p95(rows.map((r) => r.ms - r.upstreamMs)),
  };
  console.log(report);
  if (process.env.RECORD)
    writeFileSync("benchmark.json", JSON.stringify(report, null, 2) + "\n");
});

test("public teams share a limit and lose access when evaluation closes", async () => {
  const key = await team();
  assert.ok(key);
  assert.equal((await request(key, "hi", { prompt_id: "p" })).status, 403);
  const { takeAllowance } = await import("./lib/store.js");
  await assert.rejects(takeAllowance("tokens", 120001), /evaluation_limit/);
  process.env.ENABLE_EVAL_HOOKS = "0";
  try {
    assert.equal((await request(key, "hi")).status, 403);
    assert.equal(
      (await api("/api/eval/providers", undefined, "anonymous")).status,
      401,
    );
  } finally {
    process.env.ENABLE_EVAL_HOOKS = "1";
  }
});

test("mask grouped identifiers and normalize blocked words", async () => {
  const { clean, blocked } = await import("./public/rules.js");
  assert.equal(clean("8123 4567 8901"), "[AADHAAR]");
  assert.equal(clean("+91 987-654-3210"), "[PHONE]");
  assert.ok(blocked("football bet\u200bting", ["betting"]));
});
test("trace explains failover without persisting input or phone numbers", async () => {
  const key = await team();
  const result = await request(
    key,
    "sensitive_message",
    { route: "9876543210", model: "openai" },
    { "X-Tomato-Chaos": "fail-provider=openai" },
  );
  const trace = (await api("/api/dashboard")).traces.find(
    (t) => t.id === result.tomato.trace_id,
  );
  assert.deepEqual(
    trace.attempts.map((a) => a.outcome),
    ["simulated outage", "accepted"],
  );
  assert.doesNotMatch(JSON.stringify(trace), /9876543210|sensitive_message/);
});
test("route settings select providers and revocation stops the key", async () => {
  const team = await api("/api/teams", { policy: "cheapest" });
  const base = "/api/teams/" + team.team_id;
  await api(base + "/routes", { route: "support", policy: "quality" });
  const result = await request(team.api_key, "route test", {
    route: "support",
  });
  assert.equal(result.tomato.provider, "openai");
  const dashboard = await api("/api/dashboard");
  const digest = dashboard.teams.find((t) => t.id === team.team_id).keys[0];
  const deleted = await fetch(origin + base + "/keys/" + digest, {
    method: "DELETE",
    headers: { authorization: "Bearer test-admin" },
  });
  assert.equal(deleted.status, 200);
  assert.equal((await request(team.api_key, "denied")).status, 401);
});
test("5xx opens the circuit and a single successful probe restores it", async () => {
  const key = await team();
  for (let i = 0; i < 2; i++) {
    const out = await request(key, "upstream_failure");
    assert.equal(out.tomato.provider, "openai");
  }
  const n = seen.length;
  const bypass = await request(key, "normal");
  assert.equal(bypass.tomato.provider, "openai");
  assert.equal(seen.length - n, 1);
  const now = Date.now;
  try {
    Date.now = () => now() + 31000;
    const { infer } = await import("./lib/models.js");
    const params = { messages: [{ role: "user", content: "probe" }] };
    const probe = infer("gemini", params);
    await assert.rejects(infer("gemini", params), /circuit_open/);
    await probe;
  } finally {
    Date.now = now;
  }
  assert.equal((await request(key, "normal")).tomato.provider, "gemini");
});
