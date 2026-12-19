/**
 * Detects the automatic messages that the WhatsApp Business App sends by
 * itself (away message, greeting message). They come back as echoes exactly
 * like a message typed by a person, but nobody picked up the phone, so they
 * must not hand the conversation to a human and silence the agent.
 *
 * The phrases come from business_info.structured.business_app_auto_replies
 * (a list of fragments of those messages). When the setting is missing, the
 * default covers the usual Spanish away message.
 */
export const DEFAULT_AUTO_REPLY_PHRASES = [
  "fuera de nuestro horario de atención",
];

function normalize(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function autoReplyPhrases(structured: unknown): string[] {
  const list =
    structured && typeof structured === "object"
      ? (structured as { business_app_auto_replies?: unknown })
          .business_app_auto_replies
      : undefined;
  if (Array.isArray(list)) {
    return list.filter(
      (p): p is string => typeof p === "string" && p.trim().length > 0,
    );
  }
  return DEFAULT_AUTO_REPLY_PHRASES;
}

export function isBusinessAppAutoReply(
  text: string | null,
  phrases: string[],
): boolean {
  if (!text) return false;
  const body = normalize(text);
  return phrases.some((p) => {
    const needle = normalize(p);
    return needle.length > 0 && body.includes(needle);
  });
}
