import assert from "node:assert/strict";
import { beforeEach, test, mock } from "node:test";

process.env.NEXT_PUBLIC_SUPABASE_URL = "https://fake.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-key";

type Row = Record<string, unknown>;
const db: Record<string, Row[]> = { contacts: [], conversations: [], messages: [], business_info: [] };
const UNIQUE: Record<string, string[]> = {
  contacts: ["workspace_id", "phone"],
  conversations: ["workspace_id", "contact_id", "channel"],
  messages: ["workspace_id", "wamid"],
};
let nextId = 1;

function matches(row: Row, filters: Array<[string, unknown]>): boolean {
  return filters.every(([k, v]) => row[k] === v);
}

// Just enough of the Supabase query builder for processOutboundEcho.
const fakeSvc = {
  from: (table: string) => ({
    select: () => {
      const filters: Array<[string, unknown]> = [];
      const q: any = {
        eq: (k: string, v: unknown) => (filters.push([k, v]), q),
        maybeSingle: async () => ({
          data: (db[table] ?? []).find((r) => matches(r, filters)) ?? null,
          error: null,
        }),
      };
      return q;
    },
    upsert: (row: Row, opts: { onConflict?: string; ignoreDuplicates?: boolean } = {}) => {
      const keys = UNIQUE[table] ?? [];
      const existing = (db[table] ?? []).find((r) => keys.every((k) => r[k] === row[k]));
      let stored: Row | null = null;
      if (existing && opts.ignoreDuplicates) {
        stored = null;
      } else if (existing) {
        Object.assign(existing, row);
        stored = existing;
      } else {
        stored = { id: `${table}_${nextId++}`, ...row };
        db[table].push(stored);
      }
      const result = {
        select: () => ({
          single: async () =>
            stored
              ? { data: stored, error: null }
              : { data: null, error: { code: "PGRST116", message: "no rows" } },
        }),
        then: (resolve: (v: unknown) => void) => resolve({ data: stored, error: null }),
      };
      return result;
    },
    update: (patch: Row) => {
      const filters: Array<[string, unknown]> = [];
      const q: any = {
        eq: (k: string, v: unknown) => (filters.push([k, v]), q),
        then: (resolve: (v: unknown) => void) => {
          for (const r of db[table].filter((x) => matches(x, filters))) Object.assign(r, patch);
          resolve({ error: null });
        },
      };
      return q;
    },
    insert: async () => ({ error: null }),
  }),
};
mock.module("@supabase/supabase-js", { exports: { createClient: () => fakeSvc } });

const { processOutboundEcho } = await import("./normalizer.ts");

const echo = (text: string, wamid = "wamid.out1") =>
  ({
    to: "+56912345678",
    from: "+56959754108",
    type: "text",
    text,
    wamid,
    createTime: "2026-12-20T14:20:00.000Z",
  }) as any;

beforeEach(() => {
  for (const t of Object.keys(db)) db[t] = [];
  nextId = 1;
});

test("a phone message to a number with no chat creates the chat already with the human", async () => {
  const result = await processOutboundEcho("ws_1", echo("Hola, por un error tu hora quedó el lunes 28"));

  assert.equal(result.inserted, true);
  assert.equal(result.aiDisabled, true);
  assert.ok(result.conversationId);

  // Contact exists, but it is NOT opted in: an outbound is no consent.
  assert.equal(db.contacts.length, 1);
  assert.equal(db.contacts[0].opt_in, false);
  assert.equal(db.contacts[0].source, "business_app_outbound");

  // The chat is born with the human, so the patient's reply does not wake the agent.
  assert.equal(db.conversations.length, 1);
  assert.equal(db.conversations[0].state, "human_active");
  assert.equal(db.conversations[0].ai_enabled, false);

  assert.equal(db.messages.length, 1);
  assert.deepEqual(db.messages[0].meta, { origin: "business_app" });
});

test("an away message to a number with no chat does not start one", async () => {
  const result = await processOutboundEcho(
    "ws_1",
    echo("Estamos fuera de nuestro horario de atención, te responderemos pronto"),
  );
  assert.equal(result.conversationId, null);
  assert.equal(result.inserted, false);
  assert.equal(db.contacts.length, 0);
  assert.equal(db.conversations.length, 0);
});

test("an existing human chat is left as it is", async () => {
  db.contacts.push({ id: "c1", workspace_id: "ws_1", phone: "+56912345678", opt_in: true });
  db.conversations.push({
    id: "cv1",
    workspace_id: "ws_1",
    contact_id: "c1",
    channel: "whatsapp",
    state: "human_active",
    ai_enabled: false,
  });
  const result = await processOutboundEcho("ws_1", echo("Hola otra vez"));
  assert.equal(result.conversationId, "cv1");
  assert.equal(result.inserted, true);
  assert.equal(result.aiDisabled, false);
  assert.equal(db.contacts.length, 1);
  assert.equal(db.contacts[0].opt_in, true);
  assert.equal(db.conversations.length, 1);
});

test("a repeated delivery of the same echo is not recorded twice", async () => {
  await processOutboundEcho("ws_1", echo("Hola"));
  const again = await processOutboundEcho("ws_1", echo("Hola"));
  assert.equal(again.inserted, false);
  assert.equal(db.messages.length, 1);
});
