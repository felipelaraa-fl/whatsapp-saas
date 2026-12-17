import { z } from "zod";
import type { Tool, ToolContext, ToolResult } from "../core/tool";
import { latestReminderForConversation } from "@/features/reminders/services/appointment-reminders";
import {
  DATE_RE,
  NOT_CONNECTED,
  dsRequest,
  failMessage,
  debugOf,
  findPacienteByRut,
  getDentalsoftEnv,
  getSucursalId,
  parseRut,
  todayIn,
  type DentalsoftEnv,
} from "../lib/dentalsoft";

const schema = z.object({
  accion: z
    .enum(["confirmar", "cancelar"])
    .describe("'confirmar' si el paciente confirma su asistencia; 'cancelar' si no podrá ir (para reagendar: cancelar y luego agendar otra)."),
  rut: z
    .string()
    .optional()
    .describe("RUT del paciente con dígito verificador. Se puede omitir SOLO si el paciente responde al recordatorio de su cita que le enviamos por WhatsApp."),
  fecha: z
    .string()
    .optional()
    .describe("Fecha de la cita, YYYY-MM-DD. Obligatoria cuando se usa el RUT."),
  inicio: z
    .string()
    .optional()
    .describe("Hora de la cita HH:MM, si el paciente tiene más de una ese día."),
});

type Args = z.infer<typeof schema>;

interface DsCita {
  id: number;
  fecha: string;
  id_paciente: number;
  inicio: string;
  estado_texto?: string;
  confirmable?: boolean;
  cancelable?: boolean;
}

async function run(args: Args, ctx: ToolContext): Promise<ToolResult> {
  const env = await getDentalsoftEnv();
  if (!env) return { ok: false, output: null, error: NOT_CONNECTED, debug: "sin credenciales (env o Vault)" };

  if (!args.rut) return runFromReminder(env, args, ctx);
  if (!args.fecha || !DATE_RE.test(args.fecha)) {
    return { ok: false, output: null, error: "fecha debe ser YYYY-MM-DD" };
  }
  if (args.fecha < todayIn(env.timezone)) {
    return { ok: false, output: null, error: "Esa cita ya pasó." };
  }
  const rut = parseRut(args.rut);
  if (!rut) {
    return { ok: false, output: null, error: "El RUT no es válido. Pídele al paciente que lo revise." };
  }

  try {
    const paciente = await findPacienteByRut(env, rut);
    if (!paciente) {
      return { ok: false, output: null, error: "No hay ficha con ese RUT. Pasa la conversación a una persona." };
    }
    const idSucursal = await getSucursalId(env);
    const citas = await dsRequest<DsCita[]>(
      env,
      "GET",
      `/agenda/dia_sucursal/${args.fecha}/${idSucursal}`,
    );
    // Solo citas de ESTE paciente: el RUT es la verificación de identidad.
    let mine = (Array.isArray(citas) ? citas : []).filter(
      (c) => c.id_paciente === paciente.id,
    );
    if (args.inicio) {
      mine = mine.filter((c) => c.inicio?.slice(0, 5) === args.inicio);
    }
    if (mine.length === 0) {
      return { ok: false, output: null, error: "No encontré una cita de ese paciente en esa fecha. Pregúntale la fecha correcta o pasa la conversación a una persona." };
    }
    if (mine.length > 1) {
      return {
        ok: false,
        output: { horas: mine.map((c) => c.inicio) },
        error: "El paciente tiene más de una cita ese día: pregúntale cuál (hora) y vuelve a llamar con 'inicio'.",
      };
    }
    const cita = mine[0];
    if (args.accion === "cancelar" && cita.cancelable === false) {
      return { ok: false, output: null, error: `Esa cita no se puede cancelar (estado: ${cita.estado_texto ?? "desconocido"}). Pasa la conversación a una persona.` };
    }
    if (args.accion === "confirmar" && cita.confirmable === false) {
      return { ok: true, output: { id_cita: cita.id, estado: cita.estado_texto ?? null, nota: "La cita no admite confirmación (probablemente ya está confirmada)." } };
    }

    await dsRequest(env, "PUT", "/agenda/cita/cambia_estado", {
      body: {
        id: cita.id,
        estado: args.accion === "cancelar" ? "cancelar" : "confirmar_wspp",
      },
    });
    return {
      ok: true,
      output: {
        id_cita: cita.id,
        fecha: cita.fecha,
        inicio: cita.inicio,
        accion: args.accion,
        nota:
          args.accion === "cancelar"
            ? "Cita cancelada en Dentalsoft. Si quiere otra hora, consulta disponibilidad y agenda de nuevo."
            : "Asistencia confirmada en Dentalsoft.",
      },
    };
  } catch (err) {
    return {
      ok: false,
      output: null,
      error: failMessage(args.accion === "cancelar" ? "cancelar la cita" : "confirmar la cita", err),
      debug: debugOf(err),
    };
  }
}

/**
 * El paciente responde al recordatorio: la cita sale de appointment_reminders
 * (la que se envió a ESTA conversación), sin pedir el RUT. El número de
 * WhatsApp al que se envió es el de la ficha del paciente.
 */
async function runFromReminder(
  env: DentalsoftEnv,
  args: Args,
  ctx: ToolContext,
): Promise<ToolResult> {
  const today = todayIn(env.timezone);
  let reminder: Awaited<ReturnType<typeof latestReminderForConversation>>;
  try {
    reminder = await latestReminderForConversation(ctx.workspaceId, ctx.conversationId, today);
  } catch (err) {
    return { ok: false, output: null, error: "No pude revisar el recordatorio. Pídele el RUT y la fecha de la cita.", debug: debugOf(err) };
  }
  if (!reminder) {
    return { ok: false, output: null, error: "Este chat no tiene un recordatorio de cita pendiente. Pídele al paciente su RUT y la fecha de la cita, y vuelve a llamar con 'rut' y 'fecha'." };
  }
  if (args.fecha && args.fecha !== reminder.fecha) {
    return { ok: false, output: null, error: `El recordatorio de este chat es por la cita del ${reminder.fecha} a las ${reminder.inicio}. Si habla de otra cita, pídele su RUT y vuelve a llamar con 'rut' y 'fecha'.` };
  }
  try {
    let cita: DsCita | null = null;
    try {
      cita = await dsRequest<DsCita>(env, "GET", `/agenda/cita/${reminder.cita_id}`);
    } catch {
      cita = null; // sin detalle: se intenta el cambio igual y Dentalsoft valida
    }
    const estado = cita?.estado_texto ?? "";
    if (/cancel|anulad/i.test(estado)) {
      return { ok: true, output: { id_cita: reminder.cita_id, estado, nota: "Esa cita ya estaba cancelada en Dentalsoft." } };
    }
    if (args.accion === "cancelar" && cita?.cancelable === false) {
      return { ok: false, output: null, error: `Esa cita no se puede cancelar (estado: ${estado || "desconocido"}). Pasa la conversación a una persona.` };
    }
    if (args.accion === "confirmar" && cita?.confirmable === false) {
      return { ok: true, output: { id_cita: reminder.cita_id, estado: estado || null, nota: "La cita no admite confirmación (probablemente ya está confirmada)." } };
    }
    await dsRequest(env, "PUT", "/agenda/cita/cambia_estado", {
      body: {
        id: reminder.cita_id,
        estado: args.accion === "cancelar" ? "cancelar" : "confirmar_wspp",
      },
    });
    return {
      ok: true,
      output: {
        id_cita: reminder.cita_id,
        fecha: reminder.fecha,
        inicio: reminder.inicio,
        accion: args.accion,
        nota:
          args.accion === "cancelar"
            ? "Cita cancelada en Dentalsoft. Si quiere otra hora, consulta disponibilidad y agenda de nuevo."
            : "Asistencia confirmada en Dentalsoft.",
      },
    };
  } catch (err) {
    return {
      ok: false,
      output: null,
      error: failMessage(args.accion === "cancelar" ? "cancelar la cita" : "confirmar la cita", err),
      debug: debugOf(err),
    };
  }
}

export const dentalsoftManageTool: Tool<Args> = {
  name: "dentalsoft_gestionar_cita",
  description:
    "Confirma o cancela una cita existente en Dentalsoft. Si el paciente responde al recordatorio de cita que le enviamos, llámala sin 'rut' (se usa la cita del recordatorio). Si no, identifica al paciente por su RUT y la fecha de la cita. Para reagendar: cancelar y luego agendar una nueva hora.",
  sensitivity: "write",
  timeoutMs: 30_000,
  schema,
  enabledFor: () => true,
  run,
};
