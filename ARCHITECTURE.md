# Relay architecture

```mermaid
flowchart LR
 Browser --> Admin[Control API]
 Admin --> Store[(Private Blob or Redis)]
 Admin --> Eval[Background evaluation]
 Eval --> Models[OpenAI and Gemini]
 Browser --> Agent[Refund tools]
 Agent --> Gateway[Chat handler]
 SDK --> Gateway
 Gateway --> Store
 Gateway --> Models
 Gateway -. waitUntil .-> Trace[Trace writer]
 Trace --> Store
 Gateway -. sampled .-> Shadow[Candidate call]
 Shadow --> Models
```

## Where does the hot path end?

One Vercel function dispatches separate modules. The gateway hashes the bearer key, resolves the active prompt, rejects blocked topics and masks Indian phone numbers, Aadhaar, PAN and emails, including Devanagari digits. It reserves spend and RPM before cache lookup. Each reservation has a three-minute lease. Successful calls reconcile reported usage, including both schema attempts. Estimates and static INR rates are approximate. A lost stream can leave unreported provider charges.

The gateway schedules a bounded trace history with waitUntil. It does not wait for the trace write. This is best-effort background work, not a durable message queue. The eval runner also uses waitUntil and can leave a queued job if the function times out. Online payloads are omitted from traces. Cached responses, prompt templates and evaluation cases are stored and should only contain appropriate data.

## Data model and contention

Team documents contain key digests, settings, per-key sliding windows, usage and outstanding holds. Separate records store digest-to-team mappings, prompts and live pointers, datasets, jobs, mock orders, traces, cache entries and shadow results. Blob filenames are hashed. Conditional writes use the previous ETag and retry contention. Redis uses compare-and-set via Lua. Multi-document creation is not transactional. The local adapter is process memory.

## Why can the cache miss?

A hit needs a team match, valid TTL, matching route, model, generation options, conversation history and identifier or negation anchors. Only low-temperature, unstructured, nonstreaming, tool-free requests qualify. Exact text hashes work offline. Normalized Gemini embedding vectors (OpenAI when no Gemini key is configured) are compared by dot product when available. Similarity can still misclassify intent. Set ttl to zero for sensitive routes at team level. Embedding charges are outside the token ledger.

## How does failover work?

Quality favors OpenAI. Cheapest uses the lower bundled Gemini price estimate. Fastest uses smoothed local timing. A retryable error gets one jittered retry before failover. Three failures open an instance-local circuit for 30 seconds. One probe can close it or reopen it on failure. Chaos skips only the specified provider for that request. Streaming cannot fail over after output starts.

SHADOW_RATE is a fraction from zero to one. Sampled ordinary text calls reserve additional team limits, run after scheduling and record candidate cost, latency and exact agreement keyed by parent trace. Agreement alone cannot assess answer quality.

## What fails first at ten times traffic?

Blob contention on team holds and the shared 500-trace history. Switch the state adapter to Redis, partition trace ingestion, move eval jobs to a durable queue, monitor the shared evaluator allowance and measure provider throughput before increasing concurrency. The current deployment combines service boundaries into a single function for ease of deployment.
