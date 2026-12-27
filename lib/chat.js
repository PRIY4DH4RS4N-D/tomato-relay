import { clean } from "../public/rules.js";
import Ajv from "ajv";
import { waitUntil } from "@vercel/functions";
import {
  hooksEnabled,
  takeAllowance,
  read,
  reserve,
  settle,
  append,
  digest,
  uid,
  fail,
} from "./store.js";
import { lookup, filter, render } from "./policy.js";
import { order, price, route } from "./models.js";
export const later = (p) =>
  waitUntil(p.catch((e) => console.error("background", e.status || 500)));
const estimate = (x) => Math.ceil(JSON.stringify(x).length / 3);
async function pump(body, res, trace) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    "x-tomato-provider": trace.provider,
    "x-trace-id": trace.id,
  });
  let tail = "",
    usage,
    received = 0;
  for await (const text of body.pipeThrough(new TextDecoderStream())) {
    received += text.length;
    res.write(text);
    const lines = (tail + text).split("\n");
    tail = lines.pop();
    for (const line of lines)
      if (line.startsWith("data:") && line.includes('"usage"')) {
        try {
          usage = JSON.parse(line.slice(5)).usage || usage;
        } catch {}
      }
  }
  return usage || { completion_tokens: Math.ceil(received / 4) };
}
export async function chat(body, token, chaos, res) {
  const key = digest(token),
    id = await read("key:" + key);
  if (!id) fail(401, "unknown_key");
  const trace = {
    id: uid(),
    team: id,
    at: Date.now(),
    status: 200,
    tokens: 0,
    attempts: [],
    cost: 0,
    cache: false,
    fallback: false,
  };
  let held = false;
  try {
    const t = await read("team:" + id);
    if (!t.keys.includes(key)) fail(401, "revoked_key");
    if (t.evaluation) {
      if (!hooksEnabled()) fail(403, "evaluation_closed");
      if (JSON.stringify(body).length > 24000)
        fail(413, "evaluation_request_too_large");
      if (body.prompt_id) fail(403, "private_prompt");
    }
    let {
      messages,
      stream = false,
      tools,
      temperature,
      response_format,
      tool_choice,
    } = body;
    if (!Array.isArray(messages) || !messages.length)
      fail(400, "messages_required");
    if (body.prompt_id) {
      const p = await read("prompt:" + body.prompt_id);
      if (!p) fail(404, "unknown_prompt");
      messages = [
        {
          role: "system",
          content: render(p.versions[p.live - 1], body.prompt_variables),
        },
        ...messages,
      ];
      trace.version = p.live;
    }
    const limit = body.max_completion_tokens ?? body.max_tokens ?? 512;
    if (!Number.isInteger(limit) || limit < 1 || limit > 4096)
      fail(400, "invalid_limit");
    const schema = response_format?.json_schema?.schema;
    let valid;
    if (schema) {
      if (stream) fail(400, "schema_needs_buffering");
      try {
        valid = new Ajv({ strict: false }).compile(schema);
      } catch {
        fail(400, "invalid_schema");
      }
      messages = [
        {
          role: "system",
          content: "Respond in JSON matching " + JSON.stringify(schema),
        },
        ...messages,
      ];
      response_format = { type: "json_object" };
    }
    const args = filter(t, {
      messages,
      stream,
      tools,
      temperature,
      response_format,
      tool_choice,
      max_tokens: limit,
    });
    trace.route = body.route || "default";
    if (
      typeof trace.route !== "string" ||
      !/^[a-zA-Z0-9_.-]{1,64}$/.test(trace.route)
    ) {
      delete trace.route;
      fail(400, "invalid_route");
    }
    trace.route = clean(trace.route);
    const list = order(
      Object.hasOwn(t.routes, trace.route) ? t.routes[trace.route] : t.policy,
      body.model,
    );
    const input = estimate(args);
    const amount = schema ? 2 * input + limit + estimate(schema) + 40 : input,
      output = schema ? limit * 2 : limit;
    await reserve(
      id,
      key,
      trace.id,
      amount + output,
      price("openai", amount, output),
    );
    held = true;
    if (t.evaluation)
      await takeAllowance("tokens", Math.max(256, amount + output));
    const cache = chaos
      ? {}
      : await lookup(t, args, [list, trace.route, body.model]);
    if (cache.hit) {
      trace.cache = true;
      trace.cacheType = cache.type;
      trace.provider = cache.hit.provider;
      return {
        ...cache.hit.data,
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        tomato: {
          cache_hit: true,
          cache_type: cache.type,
          trace_id: trace.id,
          provider: trace.provider,
        },
      };
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const begin = Date.now();
      const { provider, result } = await route(
        list,
        args,
        chaos,
        trace.attempts,
      );
      trace.provider = provider;
      trace.fallback ||= provider !== list[0];
      const usage = stream ? await pump(result, res, trace) : result.usage;
      trace.upstreamMs = (trace.upstreamMs || 0) + Date.now() - begin;
      const answer = result.choices?.[0]?.message;
      const a = usage?.prompt_tokens ?? estimate(args),
        b = usage?.completion_tokens ?? estimate(answer || "");
      trace.tokens += a + b;
      trace.cost += price(provider, a, b);
      if (stream) return;
      if (valid) {
        let ok = false;
        try {
          ok = valid(JSON.parse(answer.content));
        } catch {}
        if (!ok) {
          if (attempt) fail(502, "schema_failed");
          args.messages.push(answer, {
            role: "user",
            content: "Correct the JSON to satisfy " + JSON.stringify(schema),
          });
          continue;
        }
      }
      if (cache.put)
        await cache
          .put({ provider, data: result })
          .catch(() => console.warn("cache unavailable"));
      if (
        !t.evaluation &&
        !chaos &&
        !tools &&
        !schema &&
        Math.random() < Number(process.env.SHADOW_RATE || 0)
      ) {
        const candidate = list.find((n) => n !== provider);
        later(compare(id, key, trace.id, args, candidate, answer?.content));
      }
      return {
        ...result,
        tomato: {
          provider,
          trace_id: trace.id,
          cache_hit: false,
          fallback: trace.fallback,
        },
      };
    }
  } catch (e) {
    trace.status = e.status || 500;
    trace.reason = e.status ? e.message : "internal_error";
    throw e;
  } finally {
    if (held) await settle(id, trace.id, trace.tokens, trace.cost);
    trace.ms = Date.now() - trace.at;
    later(append("traces", trace, 500));
    if (res.headersSent) res.end();
  }
}
async function compare(id, key, parent, args, candidate, answer) {
  const request = uid(),
    input = estimate(args);
  await reserve(
    id,
    key,
    request,
    input + args.max_tokens,
    price(candidate, input, args.max_tokens),
  );
  let tokens = 0,
    cost = 0;
  try {
    const start = Date.now();
    const { result } = await route([candidate], args);
    const a = result.usage?.prompt_tokens ?? input,
      b = result.usage?.completion_tokens ?? args.max_tokens;
    tokens = a + b;
    cost = price(candidate, a, b);
    await append("shadow", {
      parent,
      candidate,
      cost,
      ms: Date.now() - start,
      same: answer === result.choices?.[0]?.message.content,
    });
  } finally {
    await settle(id, request, tokens, cost);
  }
}
