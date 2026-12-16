import { z } from "zod";
import type { Tool, ToolResult } from "../core/tool";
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
} from "../lib/dentalsoft";

const schema = z.object({
  accion: z
    .enum(["confirmar", "cancelar"])
    .describe("'confirmar' si el paciente confirma su asistencia; 'cancelar' si no podrá ir (para reagendar: cancelar y luego agendar otra)."),
  rut: z.string().describe("RUT del paciente con dígito verificador."),
  fecha: z.string().describe("Fecha de la cita, YYYY-MM-DD."),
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

async function run(args: Args): Promise<ToolResult> {
  const env = await getDentalsoftEnv();
  if (!env) return { ok: false, output: null, error: NOT_CONNECTED, debug: "sin credenciales (env o Vault)" };

  if (!DATE_RE.test(args.fecha)) {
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

export const dentalsoftManageTool: Tool<Args> = {
  name: "dentalsoft_gestionar_cita",
  description:
    "Confirma o cancela una cita existente en Dentalsoft, identificando al paciente por su RUT y la fecha de la cita. Para reagendar: cancelar y luego agendar una nueva hora.",
  sensitivity: "write",
  timeoutMs: 30_000,
  schema,
  enabledFor: () => true,
  run,
};
