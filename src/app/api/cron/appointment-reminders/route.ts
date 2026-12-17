import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { runAppointmentReminders } from "@/features/reminders/services/appointment-reminders";

// ──────────────────────────────────────────────────────────────────────────────
// Recordatorios de citas de Dentalsoft — lo llama pg_cron cada 15 minutos
// (job `appointment-reminders`, ver supabase/cron/schedule-appointment-reminders.sql)
// con `Authorization: Bearer ${CRON_SECRET}`. No hay Vercel Cron para esta ruta.
// Cada workspace decide en reminder_settings si está activo, la hora y el modo
// prueba; una cita nunca recibe dos recordatorios (ver el servicio).
// ──────────────────────────────────────────────────────────────────────────────

export const maxDuration = 300;

function isAuthorized(header: string | null): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret || !header) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const provided = Buffer.from(header);
  if (expected.length !== provided.length) return false;
  return timingSafeEqual(expected, provided);
}

export async function GET(request: Request): Promise<NextResponse> {
  if (!isAuthorized(request.headers.get("Authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const results = await runAppointmentReminders();
    return NextResponse.json({ ok: true, results });
  } catch (err) {
    console.error("[cron/appointment-reminders]", err);
    return NextResponse.json({ ok: false, error: "reminders_failed" }, { status: 500 });
  }
}
