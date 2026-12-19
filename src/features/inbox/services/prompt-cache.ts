// Prompt caching for Claude models on OpenRouter.
//
// Every turn re-sends the same tools, business info and agent prompt, and a
// turn with tools calls the model up to 5 times with that same prefix. Claude
// bills a cached prefix at 0.1× the input price (a cache write costs 1.25×,
// and an entry lives 5 minutes after its last use), so marking it cuts most
// of the input cost. See https://openrouter.ai/docs/guides/best-practices/prompt-caching
//
// The AI SDK's OpenAI-compatible provider has no way to set `cache_control`,
// so this wraps its fetch and edits the JSON body of Claude requests:
//   - the leading system messages (stable part, then the per-turn part) are
//     merged into one system message whose first block carries a breakpoint,
//     so the stable part is reused across turns of every conversation;
//   - a top-level `cache_control` turns on automatic caching, which moves a
//     breakpoint to the end of the conversation, so the next step of the same
//     turn (after a tool call) reuses everything before it.
// Other models pass through untouched (Gemini and OpenAI cache on their own).
// If the provider rejects the edited request (400), it's sent again as it
// was, so caching can never be the reason a reply doesn't go out.

type FetchFn = typeof globalThis.fetch;

const EPHEMERAL = { type: "ephemeral" } as const;

interface ChatMessage {
  role: string;
  content: unknown;
  [key: string]: unknown;
}

/** Whether `model` is a Claude model on OpenRouter (anthropic/…). */
export function isAnthropicModel(model: unknown): boolean {
  return typeof model === "string" && model.startsWith("anthropic/");
}

/**
 * Returns the body with cache breakpoints added, or null when it should be
 * sent unchanged (not JSON, not a Claude model).
 */
export function addAnthropicCacheControl(body: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const request = parsed as Record<string, unknown>;
  if (!isAnthropicModel(request.model)) return null;

  const messages = Array.isArray(request.messages)
    ? (request.messages as ChatMessage[])
    : [];
  let leading = 0;
  while (
    leading < messages.length &&
    messages[leading]?.role === "system" &&
    typeof messages[leading]?.content === "string"
  ) {
    leading++;
  }

  let nextMessages = messages;
  // Two or more leading system messages = the prompt came split into a stable
  // part and a per-turn part: cache up to the end of the stable part.
  if (leading >= 2) {
    const blocks = messages.slice(0, leading).map((m, i) => ({
      type: "text",
      text: m.content as string,
      ...(i === 0 ? { cache_control: EPHEMERAL } : {}),
    }));
    nextMessages = [
      { role: "system", content: blocks },
      ...messages.slice(leading),
    ];
  }

  return JSON.stringify({
    ...request,
    messages: nextMessages,
    cache_control: request.cache_control ?? EPHEMERAL,
  });
}

/** Wraps `baseFetch` so Claude requests to OpenRouter use prompt caching. */
export function withAnthropicPromptCache(baseFetch: FetchFn): FetchFn {
  return async (input, init) => {
    const original = init?.body;
    if (typeof original !== "string") return baseFetch(input, init);
    const cached = addAnthropicCacheControl(original);
    if (cached === null) return baseFetch(input, init);

    const response = await baseFetch(input, { ...init, body: cached });
    if (response.status !== 400) return response;

    const detail = await response.text().catch(() => "");
    console.warn(
      "[prompt-cache] request with cache_control was rejected (400); retrying without it:",
      detail.slice(0, 500),
    );
    return baseFetch(input, init);
  };
}
