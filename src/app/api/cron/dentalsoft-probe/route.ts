import { timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import {
  DATE_RE,
  debugOf,
  dsRequest,
  getDentalsoftEnv,
  getSucursalId,
  todayIn,
} from "@/features/tools/lib/dentalsoft";
import { addDays, type DsCitaDia } from "@/features/reminders/lib/reminder-helpers";
import { summarizeCitas } from "@/features/reminders/lib/probe-summary";

// ──────────────────────────────────────────────────────────────────────────────
// Prueba de SOLO LECTURA de la API de Dentalsoft (control de 6 meses).
// Pide la agenda de unos pocos días y devuelve qué campos trae, qué estados
// usa y cuántas citas tienen celular/RUT/nombre. No devuelve ni guarda nombres,
// RUT ni teléfonos, y no envía ningún mensaje.
//
// Se llama a mano con `Authorization: Bearer ${CRON_SECRET}` (igual que los
// otros crons), por ejemplo desde Supabase con pg_net:
//   select net.http_get(url := '<APP_URL>/api/cron/dentalsoft-probe',
//     headers := jsonb_build_object('Authorization', 'Bearer <CRON_SECRET>'),
//     timeout_milliseconds := 120000);
// Parámetro opcional: ?fechas=2026-03-10,2026-05-12 (YYYY-MM-DD, máx. 15).
// El resultado también queda en la tabla events (type = 'dentalsoft_probe').
// ──────────────────────────────────────────────────────────────────────────────

export const maxDuration = 300;

const MAX_FECHAS = 15;
const PAUSE_MS = 250;

function isAuthorized(header: string | null): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret || !header) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const provided = Buffer.from(header);
  if (expected.length !== provided.length) return false;
  return timingSafeEqual(expected, provided);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function GET(request: Request): Promise<NextResponse> {
  if (!isAuthorized(request.headers.get("Authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const env = await getDentalsoftEnv();
  if (!env) return NextResponse.json({ ok: false, error: "dentalsoft_no_conectado" }, { status: 200 });

  const raw = new URL(request.url).searchParams.get("fechas");
  const today = todayIn(env.timezone);
  const fechas = (raw
    ? raw.split(",").map((s) => s.trim())
    : [addDays(today, -7), addDays(today, -60), addDays(today, -200), addDays(today, -400)]
  ).slice(0, MAX_FECHAS);
  if (fechas.some((f) => !DATE_RE.test(f))) {
    return NextResponse.json({ ok: false, error: "fechas_invalidas" }, { status: 400 });
  }

  const startedAt = Date.now();
  const dias: Record<string, unknown>[] = [];
  try {
    const idSucursal = await getSucursalId(env);
    for (const fecha of fechas) {
      const t0 = Date.now();
      try {
        const data = await dsRequest<DsCitaDia[]>(env, "GET", `/agenda/dia_sucursal/${fecha}/${idSucursal}`);
        const citas = Array.isArray(data) ? data : [];
        dias.push({ fecha, ms: Date.now() - t0, ...summarizeCitas(citas) });
      } catch (err) {
        dias.push({ fecha, ms: Date.now() - t0, error: debugOf(err) });
      }
      await sleep(PAUSE_MS);
    }
  } catch (err) {
    dias.push({ error: debugOf(err) });
  }

  const result = { ok: true, totalMs: Date.now() - startedAt, dias };
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (url && key) {
    const sb = createClient(url, key);
    // events exige workspace_id: se usa el del workspace con recordatorios.
    const { data: ws } = await sb.from("reminder_settings").select("workspace_id").limit(1).maybeSingle();
    if (ws?.workspace_id) {
      await sb
        .from("events")
        .insert({ workspace_id: ws.workspace_id, type: "dentalsoft_probe", level: "info", payload: result });
    }
  }
  return NextResponse.json(result);
}
