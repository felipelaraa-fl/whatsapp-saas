import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { transferirEquipoTool } from "./transferir-equipo.ts";
import type { ToolContext } from "../core/tool";

process.env.NEXT_PUBLIC_SUPABASE_URL = "https://fake.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-key";

const ctx: ToolContext = { workspaceId: "ws_1", conversationId: "conv_1", contactId: "contact_1" };

interface Call {
  method: string;
  url: string;
  body: string | null;
}

let state = "ai_active";
let calls: Call[] = [];

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function install(): void {
  calls = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : null;
    calls.push({ method, url, body });
    const headers = new Headers(init?.headers);
    const asObject = (headers.get("accept") ?? "").includes("vnd.pgrst.object");
    const rows = (row: unknown) => (asObject ? row : [row]);
    if (url.includes("/rest/v1/contacts")) return json(200, rows({ name: "Carolina", phone: "+56995553412" }));
    if (url.includes("/rest/v1/conversations") && method === "GET") {
      return json(200, rows({ state, workspace_id: "ws_1" }));
    }
    if (url.includes("/rest/v1/")) return json(201, []);
    if (url === "https://api.resend.com/emails") return json(200, { id: "em_1" });
    return json(500, { message: `unexpected ${method} ${url}` });
  }) as typeof fetch;
}

beforeEach(() => {
  state = "ai_active";
  delete process.env.RESEND_API_KEY;
  delete process.env.HANDOFF_NOTIFY_EMAIL;
  install();
});

const args = { nombre: "Carolina Pérez", motivo: "podología, uña encarnada", dias_horario: "lunes en la tarde" };

test("deja la nota, pasa el chat a handoff y no manda acuse", async () => {
  const r = await transferirEquipoTool.run(args, ctx);
  assert.equal(r.ok, true);
  const note = calls.find((c) => c.method === "POST" && c.url.includes("/rest/v1/messages"));
  assert.ok(note, "debe guardar la nota interna");
  const noteBody = JSON.parse(note.body!);
  assert.equal(noteBody.type, "system");
  assert.equal(noteBody.meta.internal, true);
  assert.match(noteBody.body, /Carolina Pérez/);
  assert.match(noteBody.body, /uña encarnada/);
  assert.match(noteBody.body, /lunes en la tarde/);
  assert.match(noteBody.body, /\+56995553412/);
  const patch = calls.find((c) => c.method === "PATCH" && c.url.includes("/rest/v1/conversations"));
  assert.ok(patch, "debe cambiar el estado");
  assert.equal(JSON.parse(patch.body!).state, "handoff_pending");
  // Sin acuse: el único mensaje saliente guardado es la nota interna.
  const outbound = calls.filter((c) => c.method === "POST" && c.url.includes("/rest/v1/messages"));
  assert.equal(outbound.length, 1);
});

test("sin RESEND_API_KEY igual transfiere y lo deja en events", async () => {
  const r = await transferirEquipoTool.run(args, ctx);
  assert.equal(r.ok, true);
  assert.ok(!calls.some((c) => c.url.includes("api.resend.com")));
  const ev = calls.filter((c) => c.method === "POST" && c.url.includes("/rest/v1/events"));
  assert.ok(ev.some((c) => c.body!.includes("handoff_team_email_skipped")));
});

test("con Resend configurado manda el correo al equipo", async () => {
  process.env.RESEND_API_KEY = "re_test";
  process.env.HANDOFF_NOTIFY_EMAIL = "equipo@example.test";
  const r = await transferirEquipoTool.run(args, ctx);
  assert.equal(r.ok, true);
  const mail = calls.find((c) => c.url === "https://api.resend.com/emails");
  assert.ok(mail);
  const body = JSON.parse(mail.body!);
  assert.deepEqual(body.to, ["equipo@example.test"]);
  assert.match(body.subject, /Carolina Pérez/);
  assert.match(body.text, /lunes en la tarde/);
});

test("si el correo falla, la transferencia sigue en pie", async () => {
  process.env.RESEND_API_KEY = "re_test";
  process.env.HANDOFF_NOTIFY_EMAIL = "equipo@example.test";
  const base = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === "https://api.resend.com/emails") return json(500, { message: "boom" });
    return base(input, init);
  }) as typeof fetch;
  const r = await transferirEquipoTool.run(args, ctx);
  assert.equal(r.ok, true);
  const ev = calls.filter((c) => c.method === "POST" && c.url.includes("/rest/v1/events"));
  assert.ok(ev.some((c) => c.body!.includes("handoff_team_email_failed")));
});

test("si el chat ya estaba con una persona, deja nota y aviso sin error", async () => {
  state = "human_active";
  const r = await transferirEquipoTool.run(args, ctx);
  assert.equal(r.ok, true);
  assert.equal((r.output as { estado: string }).estado, "sin_cambio");
  assert.ok(!calls.some((c) => c.method === "PATCH"));
});

test("exige nombre y motivo", () => {
  assert.equal(transferirEquipoTool.schema.safeParse({ nombre: "", motivo: "x" }).success, false);
  assert.equal(transferirEquipoTool.schema.safeParse({ nombre: "Ana", motivo: "" }).success, false);
  assert.equal(transferirEquipoTool.schema.safeParse({ nombre: "Ana", motivo: "implantes" }).success, true);
});
