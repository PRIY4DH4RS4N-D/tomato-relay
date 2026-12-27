# Tomato Relay

[Open the dashboard](https://tomato-relay-two.vercel.app) · [Architecture](ARCHITECTURE.md) · [Recorded mock benchmark](benchmark.json)

Relay routes OpenAI-compatible chat requests to OpenAI or Gemini. Teams get isolated keys, budgets, route policies and cache entries. The browser opens on labeled sample data. Connect with the deployment's admin token to load real traces. No credentials ship in the repository.

## Two-minute tour

1. Open **Policy demo** without signing in. Try the Hindi example, simulate a provider outage, then choose the blocked example. Redaction, policy checks and provider ordering share code with the gateway. Latencies and costs are illustrative. The demo makes no model calls.
2. On **Overview**, select a latency bar to see the request timeline. Filter the trace explorer by Fallback, inspect a trace ID, or export the filtered JSON. The public dataset is synthetic.
3. With an admin token, use **Teams & keys** to set token limits, cache lifetime and similarity, blocked topics and per-route overrides. **Prompt lab** shows accuracy, errors, latency and cost per version and provider.

## Run locally

Use Node 22 or newer. Run `npm ci`, copy .env.example to .env and set a long random ADMIN_TOKEN and both provider keys. Run `node --env-file=.env local.js` and open http://localhost:3000. Local state resets at restart unless you supply a private Vercel Blob token or Upstash Redis credentials. Run `npm test` for isolated mock tests without keys.

1. Connect and use Teams & keys to create a team. Save its key immediately. A new key is also filled into Playground.
2. Send a low-temperature message twice, then simulate a provider outage. The chaos header bypasses the cache. Refresh Overview to see traces.
3. Save two versions of the same prompt in Prompt lab. Include {{tone}} as a variable. Evaluate a synthetic case and promote one version. Evaluations send four model calls per case outside team quotas.
4. Run the refund agent from Playground with a team key. TOM-1001 and TOM-1002 are delivered. TOM-1003 is pending. Mock order state is shared across the demo.

```sh
curl "$BASE/v1/chat/completions" -H "Authorization: Bearer $TEAM_KEY" \
  -H 'Content-Type: application/json' -H 'X-Tomato-Chaos: fail-provider=gemini' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Explain routing in one sentence."}],"stream":true}'
```

## API map

- GET /health reports configured routes and storage. It does not call a model. GET /v1/models lists aliases.
- POST /v1/chat/completions accepts a team bearer key, model, messages, tools, tool_choice, stream, temperature, max_tokens or max_completion_tokens, response_format, route, prompt_id and prompt_variables. Unknown models follow team policy. JSON schema repair is buffered only.
- Admin bearer required for GET /api/dashboard, /api/traces and /api/metrics. They return the dashboard snapshot, including per-team percentiles, errors, spend, traces and shadow results.
- POST /api/teams, PATCH /api/teams/:id, POST /api/teams/:id/keys, DELETE /api/teams/:id/keys/:digest and POST /api/teams/:id/routes manage access. Settings include rpm, budget_inr, token_budget, policy, blocked_topics, ttl in seconds and threshold. A route accepts route and policy.
- POST /api/prompts accepts id and template. POST /api/prompts/:id/:version/promote swaps the live version. POST /api/datasets accepts cases with input, expected and variables. POST /api/evals accepts dataset_id, prompt_id and versions. Poll GET /api/evals/:id. Both models use case-insensitive substring scoring.
- POST /api/refund accepts order and api_key. The agent uses get_order and refund_order through gateway-driven tool calls.
- ENABLE_EVAL_HOOKS=1 exposes POST /api/eval/team and GET /api/eval/providers without authentication. Team creation returns api_key. Test budgets are capped at INR 2 and 100 RPM per team. Across public teams, a shared limit permits 64 teams and 120,000 reserved token estimates (minimum 256 per request, including cache hits). This does not guarantee a billing ceiling. Both hooks and issued evaluation keys require the flag and expire at EVAL_UNTIL when configured. Public teams cannot load private prompt IDs.

## Deployment and verification

Use the repository root as a Vercel project with the Other preset, public/ as static output and api/index.js as the function. Set ADMIN_TOKEN as a production secret. Connect a private Blob store or configure Upstash. Direct keys take precedence over Vercel AI Gateway OIDC. A configured identity still requires model access. Redeploy after editing environment variables.

On 27 Dec 2026 the public page, health endpoint, authenticated team creation, private storage and trace retrieval were verified. Live Gemini 3.5 Flash Lite chat, streaming, OpenAI-to-Gemini fallback and refund tools passed. OpenAI model discovery succeeded but generation returned insufficient_quota. Two-provider evaluation remains blocked by OpenAI quota. Production evaluation hooks are enabled through January 31, 2027 IST. Live tests confirmed provider discovery, public team creation, topic denial, RPM enforcement and both exact and semantic cache hits (punctuation variant). Shadow sampling remains off.

Thirteen local tests passed. With 50 concurrent SSE calls to a local 40 ms HTTP mock, **50/50 completed**. The p95 server overhead was **2 ms** and client p95 was **655 ms**. Server overhead subtracts upstream fetch through the last forwarded chunk, including forwarding work. Client time includes connection setup, queueing and upstream time. This benchmark uses in-memory state and does not predict Blob latency. Use RECORD=1 with npm test to regenerate benchmark.json.

## AI usage log

Codex generated the implementation, console, tests, deployment configuration and documentation from the competition requirements after reviewing an earlier project. This repository has separate history and does not import the earlier source tree. Codex ran the tests, deployed the application and diagnosed access failures. Git author metadata identifies the publishing account. It does not establish independent human authorship.
