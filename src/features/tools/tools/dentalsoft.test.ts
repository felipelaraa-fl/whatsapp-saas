import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { dentalsoftCheckAvailabilityTool } from "./dentalsoft-check-availability.ts";
import { dentalsoftBookTool } from "./dentalsoft-book.ts";
import { dentalsoftManageTool } from "./dentalsoft-manage.ts";
import { celularCandidatos, fueraDeHorarioAtencion, salaExcluida, horaMinimaHoy, parseRut, resetDentalsoftCache } from "../lib/dentalsoft.ts";
import type { ToolContext } from "../core/tool";

process.env.NEXT_PUBLIC_SUPABASE_URL = "https://fake.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-key";

const ctx: ToolContext = {
  workspaceId: "ws_1",
  conversationId: "conv_1",
  contactId: "contact_1",
};

const API = "https://ds.test/external";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface Call {
  method: string;
  url: string;
  body: string | null;
  auth: string | null;
}

type Handler = (c: Call) => Response | undefined;

function install(handler: Handler): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const c: Call = {
      method: init?.method ?? "GET",
      url: String(input),
      body: typeof init?.body === "string" ? init.body : null,
      auth: headers.get("authorization"),
    };
    calls.push(c);
    const pre = handler(c);
    if (pre) return pre;
    if (c.url === `${API}/external/access_token`) {
      return json(200, { token_type: "Bearer", expires_in: "3600", access_token: "tok_1" });
    }
    if (c.url.startsWith(`${API}/agenda/bloque/largo`)) return json(200, { largo: 15, unidad: "minutos" });
    if (c.url.startsWith(`${API}/sucursal/listado`)) {
      return json(200, [{ id: 7, nombre: "Las Cruces", estado: 1, estado_texto: "Activa" }]);
    }
    if (c.url.includes("/rest/v1/contacts")) return json(200, [{ phone: "+56911112222" }]);
    if (c.url.includes("/rest/v1/rpc/get_dentalsoft_credentials")) {
      return json(200, vaultRow ? [vaultRow] : [{ client_id: null, client_secret: null, rut_clinica: null }]);
    }
    return json(500, { mensaje: `unexpected ${c.method} ${c.url}` });
  }) as typeof fetch;
  return calls;
}

let vaultRow: { client_id: string; client_secret: string; rut_clinica: string } | null = null;

function setEnv(on = true) {
  if (on) {
    process.env.DENTALSOFT_CLIENT_ID = "cid";
    process.env.DENTALSOFT_CLIENT_SECRET = "csecret";
    process.env.DENTALSOFT_RUT_CLINICA = "77678529";
    process.env.DENTALSOFT_API_URL = API;
  } else {
    delete process.env.DENTALSOFT_CLIENT_ID;
    delete process.env.DENTALSOFT_CLIENT_SECRET;
    delete process.env.DENTALSOFT_RUT_CLINICA;
  }
}

// Fecha futura fija para no depender de "hoy".
const FUT = "2099-01-05";

beforeEach(() => {
  resetDentalsoftCache();
  vaultRow = null;
  setEnv(true);
});

test("parseRut valida el dígito verificador", () => {
  assert.equal(parseRut("12.345.678-5")?.dashed, "12345678-5");
  assert.equal(parseRut("123456785")?.compact, "123456785");
  assert.equal(parseRut("12.345.678-4"), null);
  assert.equal(parseRut("hola"), null);
  assert.equal(parseRut("7.676.008-k")?.dv, "K");
});

test("disponibilidad sin credenciales: no ofrece horas", async () => {
  setEnv(false);
  install(() => undefined);
  const r = await dentalsoftCheckAvailabilityTool.run({ fecha_desde: FUT }, ctx);
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /no está conectado/);
});

test("sin variables de entorno usa las credenciales de Supabase Vault", async () => {
  setEnv(false);
  process.env.DENTALSOFT_API_URL = API;
  vaultRow = { client_id: "vault_id", client_secret: "vault_secret", rut_clinica: "77678529" };
  const calls = install((c) => (c.url.includes("/disponibilidad/") ? json(200, []) : undefined));
  const r = await dentalsoftCheckAvailabilityTool.run({ fecha_desde: FUT }, ctx);
  assert.equal(r.ok, true, r.error);
  const tokenCall = calls.find((c) => c.url.endsWith("/external/access_token"))!;
  assert.match(tokenCall.body ?? "", /client_id=vault_id/);
  assert.match(tokenCall.body ?? "", /client_secret=vault_secret/);
  // Las credenciales quedan en caché: un segundo uso no vuelve a leer Vault.
  await dentalsoftCheckAvailabilityTool.run({ fecha_desde: FUT }, ctx);
  assert.equal(calls.filter((c) => c.url.includes("get_dentalsoft_credentials")).length, 1);
});

test("disponibilidad: token, bloques, especialidad y filtros", async () => {
  const calls = install((c) => {
    if (c.url.startsWith(`${API}/especialidad/listado`)) {
      return json(200, [
        { id: 3, nombre: "Ortodoncia", activo: true },
        { id: 4, nombre: "Odontología General", activo: true },
      ]);
    }
    if (c.url.startsWith(`${API}/agenda/disponibilidad/fecha/${FUT}/7/2`)) {
      return json(200, [
        {
          fecha: FUT, inicio: "15:00", fin: "15:30", id_profesional: 11,
          nombre_profesional: "Karin", apellido_paterno_profesional: "Martinez",
          id_sala: 2, nombre_sala: "Box 1", id_especialidad: 3, nombre_especialidad: "Ortodoncia",
        },
      ]);
    }
    return undefined;
  });

  const r = await dentalsoftCheckAvailabilityTool.run(
    { fecha_desde: FUT, hora_desde: "15:00", especialidad: "ortodóncia", duracion_minutos: 30 },
    ctx,
  );
  assert.equal(r.ok, true, r.error);
  const out = r.output as { horas_libres: { id_profesional: number; profesional: string }[] };
  assert.equal(out.horas_libres.length, 1);
  assert.equal(out.horas_libres[0].profesional, "Karin Martinez");

  const tokenCall = calls.find((c) => c.url.endsWith("/external/access_token"))!;
  assert.match(tokenCall.body ?? "", /grant_type=client_credentials/);
  assert.match(tokenCall.body ?? "", /scope=77678529/);
  const disp = calls.find((c) => c.url.includes("/agenda/disponibilidad/"))!;
  const u = new URL(disp.url);
  assert.equal(u.searchParams.get("id_especialidad"), "3");
  assert.equal(u.searchParams.get("hora"), "15:00");
  assert.equal(disp.auth, "Bearer tok_1");
});

test("disponibilidad: especialidad inexistente no consulta agenda", async () => {
  const calls = install((c) =>
    c.url.startsWith(`${API}/especialidad/listado`) ? json(200, [{ id: 3, nombre: "Ortodoncia" }]) : undefined,
  );
  const r = await dentalsoftCheckAvailabilityTool.run({ fecha_desde: FUT, especialidad: "cardiología" }, ctx);
  assert.equal(r.ok, false);
  assert.ok(!calls.some((c) => c.url.includes("/disponibilidad/")));
});

test("disponibilidad: error de la API se informa sin inventar horas", async () => {
  install((c) => (c.url.includes("/disponibilidad/") ? json(500, { mensaje: "boom" }) : undefined));
  const r = await dentalsoftCheckAvailabilityTool.run({ fecha_desde: FUT }, ctx);
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /persona/);
});

const BOOK = {
  fecha: FUT,
  inicio: "15:00",
  id_profesional: 11,
  id_sala: 2,
  rut: "12.345.678-5",
  nombre: "Ana",
  apellido_paterno: "Pérez",
  motivo: "Evaluación general",
};

test("agendar paciente existente: no crea ficha y crea la cita", async () => {
  const calls = install((c) => {
    if (c.url.startsWith(`${API}/paciente/datos`)) {
      return json(200, { id: 55, cedula: "12345678-5", nombre: "Ana Pérez" });
    }
    if (c.method === "POST" && c.url === `${API}/agenda/cita`) {
      return json(200, { mensaje: "ok", id_cita: 900 });
    }
    return undefined;
  });
  const r = await dentalsoftBookTool.run(BOOK, ctx);
  assert.equal(r.ok, true, r.error);
  assert.equal((r.output as { id_cita: number }).id_cita, 900);
  assert.ok(!calls.some((c) => c.url.includes("/paciente/nuevo")));
  const cita = JSON.parse(calls.find((c) => c.url === `${API}/agenda/cita`)!.body!);
  assert.deepEqual(
    { s: cita.sucursal, p: cita.profesional, sa: cita.sala, pa: cita.paciente, b: cita.bloques },
    { s: 7, p: 11, sa: 2, pa: 55, b: 2 },
  );
  assert.match(cita.observacion, /WhatsApp/);
});

test("agendar: si el paciente ya tiene hora ese día, no crea otra", async () => {
  const calls = install((c) => {
    if (c.url.startsWith(`${API}/paciente/datos`)) {
      return json(200, { id: 55, cedula: "12345678-5", nombre: "Ana Pérez" });
    }
    if (c.url.includes("/agenda/dia_sucursal/")) {
      return json(200, [
        { id: 1, id_paciente: 99, inicio: "10:00:00", estado_texto: "No confirmado" },
        { id: 2, id_paciente: 55, inicio: "11:00:00", estado_texto: "No confirmado" },
      ]);
    }
    return undefined;
  });
  const r = await dentalsoftBookTool.run(BOOK, ctx);
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /YA tiene una hora .* 11:00/);
  assert.ok(!calls.some((c) => c.method === "POST" && c.url === `${API}/agenda/cita`));
});

test("agendar: una cita cancelada ese día no impide agendar", async () => {
  install((c) => {
    if (c.url.startsWith(`${API}/paciente/datos`)) {
      return json(200, { id: 55, cedula: "12345678-5", nombre: "Ana Pérez" });
    }
    if (c.url.includes("/agenda/dia_sucursal/")) {
      return json(200, [{ id: 2, id_paciente: 55, inicio: "11:00:00", estado_texto: "Cancelado" }]);
    }
    if (c.method === "POST" && c.url === `${API}/agenda/cita`) return json(200, { mensaje: "ok", id_cita: 902 });
    return undefined;
  });
  const r = await dentalsoftBookTool.run(BOOK, ctx);
  assert.equal(r.ok, true, r.error);
});

test("agendar paciente nuevo sin email: pide el email y no crea nada", async () => {
  const calls = install((c) => (c.url.startsWith(`${API}/paciente/datos`) ? json(404, { mensaje: "no" }) : undefined));
  const r = await dentalsoftBookTool.run(BOOK, ctx);
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /email/);
  assert.ok(!calls.some((c) => c.method === "POST" && c.url !== `${API}/external/access_token`));
});

test("agendar paciente nuevo: crea ficha con el celular del chat y luego la cita", async () => {
  const calls = install((c) => {
    if (c.url.startsWith(`${API}/paciente/datos`)) return json(404, { mensaje: "no existe" });
    if (c.url === `${API}/paciente/nuevo`) return json(200, { mensaje: "ok", paciente: 77 });
    if (c.url === `${API}/agenda/cita`) return json(200, { mensaje: "ok", id_cita: 901 });
    return undefined;
  });
  const r = await dentalsoftBookTool.run({ ...BOOK, email: "ana@example.com" }, ctx);
  assert.equal(r.ok, true, r.error);
  const nuevo = JSON.parse(calls.find((c) => c.url === `${API}/paciente/nuevo`)!.body!);
  assert.equal(nuevo.cedula, "12345678-5");
  assert.equal(nuevo.celular, "911112222"); // solo dígitos, sin +56
  const cita = JSON.parse(calls.find((c) => c.url === `${API}/agenda/cita`)!.body!);
  assert.equal(cita.paciente, 77);
});

test("agendar con RUT inválido no llama a la API", async () => {
  const calls = install(() => undefined);
  const r = await dentalsoftBookTool.run({ ...BOOK, rut: "12.345.678-4" }, ctx);
  assert.equal(r.ok, false);
  assert.equal(calls.length, 0);
});

test("cancelar: solo toca la cita del paciente del RUT", async () => {
  const calls = install((c) => {
    if (c.url.startsWith(`${API}/paciente/datos`)) return json(200, { id: 55, cedula: "12345678-5", nombre: "Ana" });
    if (c.url === `${API}/agenda/dia_sucursal/${FUT}/7`) {
      return json(200, [
        { id: 1, fecha: FUT, id_paciente: 99, inicio: "10:00", cancelable: true },
        { id: 2, fecha: FUT, id_paciente: 55, inicio: "15:00", cancelable: true },
      ]);
    }
    if (c.method === "PUT" && c.url === `${API}/agenda/cita/cambia_estado`) return json(200, { mensaje: "ok", id: 2 });
    return undefined;
  });
  const r = await dentalsoftManageTool.run({ accion: "cancelar", rut: "12.345.678-5", fecha: FUT }, ctx);
  assert.equal(r.ok, true, r.error);
  const put = JSON.parse(calls.find((c) => c.method === "PUT")!.body!);
  assert.deepEqual(put, { id: 2, estado: "cancelar" });
});

test("confirmar: sin cita de ese paciente no cambia nada", async () => {
  const calls = install((c) => {
    if (c.url.startsWith(`${API}/paciente/datos`)) return json(200, { id: 55, cedula: "12345678-5", nombre: "Ana" });
    if (c.url.includes("/agenda/dia_sucursal/")) return json(200, [{ id: 1, fecha: FUT, id_paciente: 99, inicio: "10:00" }]);
    return undefined;
  });
  const r = await dentalsoftManageTool.run({ accion: "confirmar", rut: "12345678-5", fecha: FUT }, ctx);
  assert.equal(r.ok, false);
  assert.ok(!calls.some((c) => c.method === "PUT"));
});

test("un 401 renueva el token y reintenta una vez", async () => {
  let first = true;
  const calls = install((c) => {
    if (c.url.includes("/disponibilidad/")) {
      if (first) {
        first = false;
        return json(401, { mensaje: "expirado" });
      }
      return json(200, []);
    }
    return undefined;
  });
  const r = await dentalsoftCheckAvailabilityTool.run({ fecha_desde: FUT }, ctx);
  assert.equal(r.ok, true, r.error);
  assert.equal(calls.filter((c) => c.url.endsWith("/external/access_token")).length, 2);
});

test("token: si /external/external/access_token no existe, usa /external/access_token y deja el detalle en debug", async () => {
  const calls = install((c) => {
    if (c.url === `${API}/external/access_token`) return json(404, { mensaje: "no existe" });
    if (c.url === `${API}/access_token`) {
      return json(200, { token_type: "Bearer", expires_in: "3600", access_token: "tok_2" });
    }
    if (c.url.includes("/disponibilidad/")) return json(400, { mensaje: "fecha inválida" });
    return undefined;
  });
  const r = await dentalsoftCheckAvailabilityTool.run({ fecha_desde: FUT }, ctx);
  assert.equal(r.ok, false);
  assert.ok(calls.some((c) => c.url === `${API}/access_token`));
  assert.ok(calls.filter((c) => c.auth).every((c) => c.auth === "Bearer tok_2"));
  assert.match(r.debug ?? "", /Dentalsoft 400 GET \/agenda\/disponibilidad.*fecha inválida/);
});

test("disponibilidad: solo ofrece horas en la grilla de 30 minutos", async () => {
  install((c) => {
    if (c.url.includes("/disponibilidad/")) {
      return json(200, ["10:00", "10:05", "10:10", "10:15", "10:30", "10:35", "11:00"].map((h) => ({
        fecha: FUT, inicio: h, fin: h, id_profesional: 9, nombre_profesional: "Cristina", id_sala: 1,
      })));
    }
    return undefined;
  });
  const r = await dentalsoftCheckAvailabilityTool.run({ fecha_desde: FUT, cantidad: 3 }, ctx);
  assert.equal(r.ok, true, r.error);
  const out = r.output as { horas_libres: { inicio: string }[] };
  assert.deepEqual(out.horas_libres.map((h) => h.inicio), ["10:00", "10:30", "11:00"]);
});

test("disponibilidad: si la primera consulta no alcanza, sigue desde la siguiente hora de la grilla", async () => {
  const calls = install((c) => {
    if (c.url.includes("/disponibilidad/")) {
      const hora = new URL(c.url).searchParams.get("hora") ?? "10:00";
      const [h, m] = hora.split(":").map(Number);
      const rows = Array.from({ length: 15 }, (_, i) => {
        const t = h * 60 + m + i * 5;
        const hh = `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
        return { fecha: FUT, inicio: hh, fin: hh, id_profesional: 9, id_sala: 1 };
      });
      return json(200, rows);
    }
    return undefined;
  });
  const r = await dentalsoftCheckAvailabilityTool.run({ fecha_desde: FUT, hora_desde: "10:00", cantidad: 4 }, ctx);
  assert.equal(r.ok, true, r.error);
  const out = r.output as { horas_libres: { inicio: string }[] };
  assert.deepEqual(out.horas_libres.map((x) => x.inicio), ["10:00", "10:30", "11:00", "11:30"]);
  const pedidas = calls.filter((c) => c.url.includes("/disponibilidad/"));
  assert.ok(pedidas.every((c) => new URL(c.url).searchParams.get("cantidad") === "15"));
  assert.equal(new URL(pedidas[1].url).searchParams.get("hora"), "11:30");
});

test("gestionar: sin RUT usa la cita del recordatorio de este chat", async () => {
  const calls = install((c) => {
    if (c.url.includes("/rest/v1/appointment_reminders")) {
      return json(200, { cita_id: 321, fecha: FUT, inicio: "10:30" });
    }
    if (c.method === "GET" && c.url === `${API}/agenda/cita/321`) {
      return json(200, { id: 321, fecha: FUT, inicio: "10:30", estado_texto: "Agendada", confirmable: true });
    }
    if (c.method === "PUT" && c.url === `${API}/agenda/cita/cambia_estado`) return json(200, { mensaje: "ok", id: 321 });
    return undefined;
  });
  const r = await dentalsoftManageTool.run({ accion: "confirmar" }, ctx);
  assert.equal(r.ok, true, r.error);
  const put = JSON.parse(calls.find((c) => c.method === "PUT")!.body!);
  assert.deepEqual(put, { id: 321, estado: "confirmar_wspp" });
  const q = calls.find((c) => c.url.includes("/rest/v1/appointment_reminders"))!;
  assert.ok(q.url.includes("conversation_id=eq.conv_1"));
});

test("gestionar: sin RUT y sin recordatorio pide el RUT y no cambia nada", async () => {
  const calls = install((c) => {
    if (c.url.includes("/rest/v1/appointment_reminders")) return json(200, null);
    return undefined;
  });
  const r = await dentalsoftManageTool.run({ accion: "cancelar" }, ctx);
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /RUT/);
  assert.ok(!calls.some((c) => c.method === "PUT"));
});

test("horaMinimaHoy: 1 h 30 de anticipación en hora de Chile", () => {
  // 12:00 UTC = 09:00 en Santiago (UTC-3 en diciembre).
  assert.equal(horaMinimaHoy("America/Santiago", new Date("2026-12-17T12:00:00Z")), "10:30");
  // 18:00 UTC = 15:00 → 16:30.
  assert.equal(horaMinimaHoy("America/Santiago", new Date("2026-12-17T18:00:00Z")), "16:30");
  // 23:00 en Santiago → ya no queda día.
  assert.equal(horaMinimaHoy("America/Santiago", new Date("2026-12-18T02:00:00Z")), null);
});

test("agendar después de las 17:30 no llama a la API", async () => {
  const calls = install(() => undefined);
  const r = await dentalsoftBookTool.run({ ...BOOK, inicio: "18:00" }, ctx);
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /17:30/);
  assert.ok(!calls.some((c) => c.url.includes("/agenda/cita")));
});

test("disponibilidad: no ofrece horas después de las 17:00", async () => {
  install((c) => {
    if (c.url.includes("/disponibilidad/")) {
      return json(200, ["16:30", "17:00", "17:30"].map((h) => ({
        fecha: FUT, inicio: h, fin: h, id_profesional: 9, nombre_profesional: "Cristina", id_sala: 1,
      })));
    }
    return undefined;
  });
  const r = await dentalsoftCheckAvailabilityTool.run({ fecha_desde: FUT, cantidad: 3 }, ctx);
  assert.equal(r.ok, true, r.error);
  const out = r.output as { horas_libres: { inicio: string }[] };
  assert.deepEqual(out.horas_libres.map((h) => h.inicio), ["16:30", "17:00"]);
});

test("disponibilidad: las 17:30 solo aparecen si el paciente las pidió", async () => {
  install((c) => {
    if (c.url.includes("/disponibilidad/")) {
      return json(200, ["17:00", "17:30"].map((h) => ({
        fecha: FUT, inicio: h, fin: h, id_profesional: 9, nombre_profesional: "Cristina", id_sala: 1,
      })));
    }
    return undefined;
  });
  const r = await dentalsoftCheckAvailabilityTool.run(
    { fecha_desde: FUT, hora_desde: "17:00", hora_pedida: "17:30", cantidad: 3 },
    ctx,
  );
  assert.equal(r.ok, true, r.error);
  const out = r.output as { horas_libres: { inicio: string }[] };
  assert.deepEqual(out.horas_libres.map((h) => h.inicio), ["17:00", "17:30"]);
});

test("disponibilidad: hora_pedida después de las 17:30 no abre más horas", async () => {
  install((c) => {
    if (c.url.includes("/disponibilidad/")) {
      return json(200, ["17:00", "17:30", "18:00"].map((h) => ({
        fecha: FUT, inicio: h, fin: h, id_profesional: 9, nombre_profesional: "Cristina", id_sala: 1,
      })));
    }
    return undefined;
  });
  const r = await dentalsoftCheckAvailabilityTool.run(
    { fecha_desde: FUT, hora_desde: "17:00", hora_pedida: "18:00", cantidad: 3 },
    ctx,
  );
  assert.equal(r.ok, true, r.error);
  const out = r.output as { horas_libres: { inicio: string }[] };
  assert.deepEqual(out.horas_libres.map((h) => h.inicio), ["17:00"]);
});

test("reagendar sin RUT: usa la ficha del recordatorio, agenda y cancela la anterior", async () => {
  const calls = install((c) => {
    if (c.url.includes("/rest/v1/appointment_reminders")) {
      return json(200, { cita_id: 321, fecha: FUT, inicio: "11:00" });
    }
    if (c.method === "GET" && c.url === `${API}/agenda/cita/321`) {
      return json(200, { id: 321, id_paciente: 55, fecha: FUT, inicio: "11:00", estado_texto: "Agendada" });
    }
    if (c.url.includes("/agenda/dia_sucursal/")) {
      // La cita del recordatorio es del mismo día: no debe bloquear el cambio.
      return json(200, [{ id: 321, id_paciente: 55, inicio: "11:00:00", estado_texto: "Agendada" }]);
    }
    if (c.method === "POST" && c.url === `${API}/agenda/cita`) return json(200, { mensaje: "ok", id_cita: 950 });
    if (c.method === "PUT" && c.url === `${API}/agenda/cita/cambia_estado`) return json(200, { mensaje: "ok" });
    return undefined;
  });
  const { rut: _rut, nombre: _n, apellido_paterno: _a, ...sinRut } = BOOK;
  const r = await dentalsoftBookTool.run({ ...sinRut, inicio: "12:00" }, ctx);
  assert.equal(r.ok, true, r.error);
  assert.ok(!calls.some((c) => c.url.includes("/paciente/")));
  const cita = JSON.parse(calls.find((c) => c.method === "POST" && c.url === `${API}/agenda/cita`)!.body!);
  assert.equal(cita.paciente, 55);
  const put = JSON.parse(calls.find((c) => c.method === "PUT")!.body!);
  assert.deepEqual(put, { id: 321, estado: "cancelar" });
  assert.equal((r.output as { cita_anterior: { cancelada: boolean } }).cita_anterior.cancelada, true);
});

test("agendar sin RUT y sin recordatorio pide el RUT y no agenda", async () => {
  const calls = install((c) => (c.url.includes("/rest/v1/appointment_reminders") ? json(200, null) : undefined));
  const { rut: _rut, ...sinRut } = BOOK;
  const r = await dentalsoftBookTool.run(sinRut, ctx);
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /RUT/);
  assert.ok(!calls.some((c) => c.method === "POST" && c.url.includes("/agenda/cita")));
});

test("celularCandidatos normaliza cualquier formato a solo dígitos", () => {
  assert.deepEqual(celularCandidatos("+56 9 8547 5837"), ["985475837", "85475837", "56985475837"]);
  assert.deepEqual(celularCandidatos("985475837"), ["985475837", "85475837", "56985475837"]);
  assert.deepEqual(celularCandidatos("85475837"), ["985475837", "85475837", "56985475837"]);
  assert.deepEqual(celularCandidatos("56985475837"), ["985475837", "85475837", "56985475837"]);
  assert.deepEqual(celularCandidatos(""), []);
});

test("agendar paciente nuevo: si Dentalsoft rechaza el formato, prueba el siguiente sin molestar al paciente", async () => {
  let intentos = 0;
  const calls = install((c) => {
    if (c.url.startsWith(`${API}/paciente/datos`)) return json(404, { mensaje: "no existe" });
    if (c.url === `${API}/paciente/nuevo`) {
      intentos++;
      return intentos === 1 ? json(400, { mensaje: "celular inválido" }) : json(200, { mensaje: "ok", paciente: 78 });
    }
    if (c.url === `${API}/agenda/cita`) return json(200, { mensaje: "ok", id_cita: 903 });
    return undefined;
  });
  const r = await dentalsoftBookTool.run({ ...BOOK, email: "ana@example.com" }, ctx);
  assert.equal(r.ok, true, r.error);
  const bodies = calls.filter((c) => c.url === `${API}/paciente/nuevo`).map((c) => JSON.parse(c.body!).celular);
  assert.deepEqual(bodies, ["911112222", "11112222"]);
});

test("fueraDeHorarioAtencion: almuerzo 13:30–15:00 y antes de las 10:00", () => {
  assert.equal(fueraDeHorarioAtencion("09:30"), true);
  assert.equal(fueraDeHorarioAtencion("10:00"), false);
  assert.equal(fueraDeHorarioAtencion("13:00"), false); // termina 13:30
  assert.equal(fueraDeHorarioAtencion("13:00", 60), true); // invade el almuerzo
  assert.equal(fueraDeHorarioAtencion("13:30"), true);
  assert.equal(fueraDeHorarioAtencion("14:30"), true);
  assert.equal(fueraDeHorarioAtencion("15:00"), false);
  assert.equal(fueraDeHorarioAtencion("17:30"), false);
});

test("disponibilidad: no ofrece horas de almuerzo aunque la API las muestre libres", async () => {
  install((c) => {
    if (c.url.includes("/disponibilidad/")) {
      return json(200, ["13:00", "13:30", "14:00", "14:30", "15:00"].map((h) => ({
        fecha: FUT, inicio: h, fin: h, id_profesional: 9, nombre_profesional: "Cristina", id_sala: 1,
      })));
    }
    return undefined;
  });
  const r = await dentalsoftCheckAvailabilityTool.run({ fecha_desde: FUT, cantidad: 5 }, ctx);
  assert.equal(r.ok, true, r.error);
  const horas = (r.output as { horas_libres: { inicio: string }[] }).horas_libres.map((h) => h.inicio.slice(0, 5));
  assert.deepEqual(horas, ["13:00", "15:00"]);
});

test("agendar a las 13:30 (almuerzo) no llama a la API", async () => {
  const calls = install(() => undefined);
  const r = await dentalsoftBookTool.run({ ...BOOK, inicio: "13:30" }, ctx);
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /horario de atención/);
  assert.ok(!calls.some((c) => c.url.includes("/agenda/cita")));
});

test("salaExcluida: ignora la agenda antigua Sala CRISTINA QUIROZ", () => {
  assert.equal(salaExcluida("Sala CRISTINA QUIROZ"), true);
  assert.equal(salaExcluida("  sala cristina quiróz "), true);
  assert.equal(salaExcluida("BOX CRISTINA"), false);
  assert.equal(salaExcluida(undefined), false);
});

test("disponibilidad: solo ofrece horas del Box, no de la Sala CRISTINA QUIROZ", async () => {
  install((c) => {
    if (c.url.includes("/disponibilidad/")) {
      return json(200, [
        { fecha: FUT, inicio: "13:00", fin: "13:30", id_profesional: 9, id_sala: 7, nombre_sala: "Sala CRISTINA QUIROZ" },
        { fecha: FUT, inicio: "15:00", fin: "15:30", id_profesional: 9, id_sala: 7, nombre_sala: "Sala CRISTINA QUIROZ" },
        { fecha: FUT, inicio: "15:00", fin: "15:30", id_profesional: 9, id_sala: 2, nombre_sala: "BOX CRISTINA" },
      ]);
    }
    return undefined;
  });
  const r = await dentalsoftCheckAvailabilityTool.run({ fecha_desde: FUT, cantidad: 5 }, ctx);
  assert.equal(r.ok, true, r.error);
  const out = (r.output as { horas_libres: { inicio: string; id_sala: number }[] }).horas_libres;
  assert.deepEqual(out.map((h) => [h.inicio.slice(0, 5), h.id_sala]), [["15:00", 2]]);
});

test("agendar en la Sala CRISTINA QUIROZ no llama a la API de citas", async () => {
  const calls = install((c) => {
    if (c.url.includes("/sala/listado")) {
      return json(200, [{ id: 2, nombre: "Sala CRISTINA QUIROZ" }, { id: 3, nombre: "BOX CRISTINA" }]);
    }
    return undefined;
  });
  const r = await dentalsoftBookTool.run({ ...BOOK, id_sala: 2 }, ctx);
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /no se usa/);
  assert.ok(!calls.some((c) => c.url.includes("/agenda/cita")));
});
