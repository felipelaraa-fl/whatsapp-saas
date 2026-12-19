import assert from "node:assert/strict";
import { test } from "node:test";
import { addAnthropicCacheControl, withAnthropicPromptCache } from "./prompt-cache.ts";

const split = (model: string) =>
  JSON.stringify({
    model,
    messages: [
      { role: "system", content: "STABLE" },
      { role: "system", content: "DYNAMIC" },
      { role: "user", content: "hola" },
    ],
    tools: [{ type: "function", function: { name: "t" } }],
  });

test("Claude: the stable system part gets a breakpoint and automatic caching is on", () => {
  const out = JSON.parse(addAnthropicCacheControl(split("anthropic/claude-sonnet-4.6"))!);
  assert.deepEqual(out.cache_control, { type: "ephemeral" });
  assert.equal(out.messages.length, 2);
  assert.deepEqual(out.messages[0], {
    role: "system",
    content: [
      { type: "text", text: "STABLE", cache_control: { type: "ephemeral" } },
      { type: "text", text: "DYNAMIC" },
    ],
  });
  assert.deepEqual(out.messages[1], { role: "user", content: "hola" });
  assert.equal(out.tools.length, 1);
});

test("Claude with a single system string: only automatic caching", () => {
  const body = JSON.stringify({
    model: "anthropic/claude-haiku-4.5",
    messages: [{ role: "system", content: "ALL" }, { role: "user", content: "u" }],
  });
  const out = JSON.parse(addAnthropicCacheControl(body)!);
  assert.deepEqual(out.messages[0], { role: "system", content: "ALL" });
  assert.deepEqual(out.cache_control, { type: "ephemeral" });
});

test("other models and non-JSON bodies are left alone", () => {
  assert.equal(addAnthropicCacheControl(split("google/gemini-3.5-flash")), null);
  assert.equal(addAnthropicCacheControl(split("openai/gpt-4.1-mini")), null);
  assert.equal(addAnthropicCacheControl("not json"), null);
});

test("a 400 on the cached request is retried once with the original body", async () => {
  const bodies: string[] = [];
  const fake = (async (_input: unknown, init?: RequestInit) => {
    bodies.push(String(init?.body));
    return new Response("bad", { status: bodies.length === 1 ? 400 : 200 });
  }) as typeof fetch;
  const original = split("anthropic/claude-sonnet-4.6");
  const res = await withAnthropicPromptCache(fake)("https://x", { method: "POST", body: original });
  assert.equal(res.status, 200);
  assert.equal(bodies.length, 2);
  assert.match(bodies[0], /cache_control/);
  assert.equal(bodies[1], original);
});

test("a non-Claude request goes through unchanged, once", async () => {
  const bodies: string[] = [];
  const fake = (async (_input: unknown, init?: RequestInit) => {
    bodies.push(String(init?.body));
    return new Response("ok", { status: 400 });
  }) as typeof fetch;
  const original = split("google/gemini-3.5-flash");
  await withAnthropicPromptCache(fake)("https://x", { method: "POST", body: original });
  assert.deepEqual(bodies, [original]);
});
