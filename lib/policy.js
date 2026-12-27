import { providerKey } from "./models.js";
import { oidc } from "./models.js";
import { digest, read, append, fail } from "./store.js";
export function clean(s) {
  return s
    .replace(/[\u0966-\u096f]/g, (c) => String(c.charCodeAt(0) - 2406))
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "[EMAIL]")
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/gi, "[PAN]")
    .replace(/(?<!\d)(?:\+?91[ -]?)?[6-9]\d{4}[ -]?\d{5}(?!\d)/g, "[PHONE]")
    .replace(/\b\d{4}[ -]?\d{4}[ -]?\d{4}\b/g, "[AADHAAR]");
}
export const scrub = (x) =>
  JSON.parse(
    JSON.stringify(x, (_, v) => (typeof v === "string" ? clean(v) : v)),
  );
export function filter(t, x) {
  const text = JSON.stringify(x).toLowerCase();
  if (t.blocked_topics.some((k) => text.includes(k.toLowerCase())))
    fail(400, "blocked_topic");
  return scrub(x);
}
export const render = (s, v) =>
  s.replace(/{{\s*([\w.]+)\s*}}/g, (_, k) => String(v?.[k] ?? ""));
export async function lookup(team, params, route) {
  const { messages, ...options } = params;
  const final = messages.at(-1);
  if (
    !team.ttl ||
    options.stream ||
    options.tools ||
    options.response_format ||
    !(options.temperature <= 0.2) ||
    final.role !== "user" ||
    typeof final.content !== "string"
  )
    return {};
  const query = final.content;
  const anchors = query.match(
    /\b(?:[\w-]*\d[\w-]*|no|not|never|cancel|deny|refund|approve|without|don't|can't)\b|[^\x00-\x7f]+/gi,
  );
  const scope = digest(
    JSON.stringify([route, options, messages.slice(0, -1), anchors]),
  );
  const exact = digest(query);
  const key = "answers:" + team.id;
  const rows = (await read(key, [])).filter(
    (r) => r.scope === scope && r.ts + team.ttl * 1000 > Date.now(),
  );
  const same = rows.find((r) => r.exact === exact);
  if (same) return { hit: same.answer, type: "exact" };
  let vector;
  const gemini = providerKey("gemini");
  const embeddingModel = gemini
    ? "gemini-embedding-2"
    : "text-embedding-3-small";
  if (gemini && !process.env.TEST_ORIGIN) {
    try {
      const response = await fetch(
        "https://generativelanguage.googleapis.com/v1beta/models/" +
          embeddingModel +
          ":embedContent",
        {
          method: "POST",
          headers: {
            "x-goog-api-key": gemini,
            "Content-Type": "application/json",
          },
          signal: AbortSignal.timeout(3500),
          body: JSON.stringify({
            content: { parts: [{ text: query }] },
            outputDimensionality: 768,
          }),
        },
      );
      if (response.ok) {
        const values = (await response.json()).embedding.values;
        const norm = Math.hypot(...values);
        if (norm > 0) vector = values.map((v) => v / norm);
      }
    } catch {}
  }
  const auth = !gemini && (providerKey("openai") || oidc());
  if (auth && !process.env.TEST_ORIGIN) {
    try {
      const res = await fetch(
        providerKey("openai")
          ? "https://api.openai.com/v1/embeddings"
          : "https://ai-gateway.vercel.sh/v1/embeddings",
        {
          method: "POST",
          signal: AbortSignal.timeout(1800),
          headers: {
            Authorization: "Bearer " + auth,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            input: query,
            model: providerKey("openai")
              ? "text-embedding-3-small"
              : "openai/text-embedding-3-small",
            dimensions: 256,
          }),
        },
      );
      if (res.ok) vector = (await res.json()).data[0].embedding;
    } catch {}
  }
  if (vector) {
    let best = team.threshold,
      hit;
    for (const r of rows)
      if (
        r.embeddingModel === embeddingModel &&
        r.vector?.length === vector.length
      ) {
        const score = vector.reduce((a, b, i) => a + b * r.vector[i], 0);
        if (score >= best) {
          best = score;
          hit = r.answer;
        }
      }
    if (hit) return { hit, type: "semantic" };
  }
  return {
    put: (answer) =>
      append(
        key,
        { ts: Date.now(), exact, scope, vector, embeddingModel, answer },
        40,
      ),
  };
}
