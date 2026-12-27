import { read, save, change, fail, uid } from "./store.js";
import { names, infer, price } from "./models.js";
import { render } from "./policy.js";
export async function evaluate(id, spec) {
  try {
    const p = await read("prompt:" + spec.prompt_id),
      cases = await read("dataset:" + spec.dataset_id);
    if (!p || !cases?.length) fail(400, "missing_dataset_or_prompt");
    const rows = [];
    for (const v of spec.versions || [1, 2]) {
      const template = p.versions[v - 1];
      if (!template) fail(400, "missing_version");
      for (const provider of names) {
        let hits = 0,
          errors = 0,
          cost = 0;
        const start = Date.now();
        for (const c of cases) {
          try {
            const result = await infer(provider, {
              messages: [
                { role: "system", content: render(template, c.variables) },
                { role: "user", content: c.input },
              ],
              temperature: 0,
              max_tokens: 180,
            });
            const u = result.usage;
            cost += price(provider, u.prompt_tokens, u.completion_tokens);
            if (
              result.choices[0].message.content
                .toLowerCase()
                .includes(c.expected.toLowerCase())
            )
              hits++;
          } catch {
            errors++;
          }
        }
        rows.push({
          v,
          provider,
          accuracy: hits / cases.length,
          errors,
          cost,
          ms: (Date.now() - start) / cases.length,
        });
      }
    }
    await save("job:" + id, { status: "done", rows });
  } catch (e) {
    await save("job:" + id, {
      status: "failed",
      error: e.status ? e.message : "job_error",
    });
  }
}
export async function refund(order, token, origin) {
  const prices = { "TOM-1001": 480, "TOM-1002": 225, "TOM-1003": 740 };
  if (!Object.hasOwn(prices, order)) fail(404, "unknown_order");
  const key = "order:" + order;
  const seed = {
    order,
    amount: prices[order],
    delivered: order !== "TOM-1003",
    refunded: false,
  };
  const tools = ["get_order", "refund_order"].map((name) => ({
    type: "function",
    function: {
      name,
      parameters: {
        type: "object",
        properties: { order_id: { type: "string" } },
        required: ["order_id"],
      },
    },
  }));
  const messages = [
    {
      role: "system",
      content:
        "Always call get_order first. Use refund_order only for delivered, unpaid refunds. Summarize the tool outcome.",
    },
    { role: "user", content: "Refund " + order },
  ];
  let checked = false;
  const traces = [];
  for (let i = 0; i < 5; i++) {
    const r = await fetch(origin + "/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "auto",
        route: "refund",
        tools,
        messages,
        max_tokens: 300,
      }),
    });
    const data = await r.json();
    if (!r.ok) fail(r.status, data.error.message);
    traces.push(data.tomato.trace_id);
    const msg = data.choices[0].message;
    if (!msg.tool_calls?.length) {
      const state = await read(key, seed);
      const answer = state.refunded
        ? order + ": refund recorded for INR " + state.amount + "."
        : state.delivered
          ? order + ": no refund recorded."
          : order + ": not delivered, so no refund is available.";
      return { answer, order: state, traces };
    }
    messages.push(msg);
    for (const call of msg.tool_calls) {
      const f = call.function;
      let result = { error: "denied" };
      if (JSON.parse(f.arguments).order_id === order) {
        if (f.name === "get_order") {
          checked = true;
          result = await read(key, seed);
        }
        if (f.name === "refund_order" && checked) {
          const attempt = uid();
          const row = await change(key, (old) => {
            const current = old || seed;
            return current.delivered && !current.refunded
              ? { ...current, refunded: true, receipt: attempt }
              : current;
          });
          result =
            row.receipt === attempt
              ? { refunded: true, amount: row.amount }
              : { error: "ineligible_or_duplicate" };
        }
      }
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: JSON.stringify(result),
      });
    }
  }
  fail(502, "agent_step_limit");
}
