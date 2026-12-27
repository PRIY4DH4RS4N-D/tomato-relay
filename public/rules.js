export function clean(s) {
  return s
    .replace(/[\u0966-\u096f]/g, (c) => String(c.charCodeAt(0) - 2406))
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "[EMAIL]")
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/gi, "[PAN]")
    .replace(
      /(?<!\d)(?:\+?91[ -]?)?[6-9](?:\d{4}[ -]?\d{5}|\d{2}[ -]\d{3}[ -]\d{4})(?!\d)/g,
      "[PHONE]",
    )
    .replace(/(?<!\d)\d{4}[ -]?\d{4}[ -]?\d{4}(?!\d)/g, "[AADHAAR]");
}

export function blocked(text, topics) {
  const normalize = (s) =>
    s
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[\u200b-\u200d\ufeff]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  const source = normalize(text);
  return topics.some((t) => normalize(t) && source.includes(normalize(t)));
}
export function sequence(policy, model, models, stats) {
  const names = Object.keys(models);
  const first =
    names.find((n) => model === n || models[n] === model) ||
    (policy === "quality"
      ? "openai"
      : policy === "fastest" && stats.openai.ms < stats.gemini.ms
        ? "openai"
        : "gemini");
  return [first, ...names.filter((n) => n !== first)];
}
export function price(n, input, output) {
  const rates = n === "openai" ? [13, 52] : [9, 35];
  return (input * rates[0] + output * rates[1]) / 1e6;
}
