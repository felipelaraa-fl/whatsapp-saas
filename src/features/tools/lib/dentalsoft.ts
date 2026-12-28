/**
 * Cliente mínimo de la API OAuth de Dentalsoft 10 (v1.6.0).
 *
 * Docs: https://api.dentalsoft.cl/external_docs/ (la clínica ve el acceso en
 * Administración → Configuración API).
 *
 * Credenciales (server-only, nunca en el prompt): en Supabase Vault vía
 * public.set_dentalsoft_credentials(...), o por variables de entorno, que
 * tienen prioridad si están las tres:
 *   DENTALSOFT_CLIENT_ID, DENTALSOFT_CLIENT_SECRET,
 *   DENTALSOFT_RUT_CLINICA  (RUT sin puntos, guion ni dígito verificador)
 * Opcionales:
 *   DENTALSOFT_API_URL      (por defecto https://api.dentalsoft.cl/external)
 *   DENTALSOFT_ID_SUCURSAL  (si se omite, se usa la única sucursal activa)
 *   DENTALSOFT_TIPO_ATENCION (id de GET /atencion/listado para las citas)
 *   DENTALSOFT_TIMEZONE     (por defecto America/Santiago)
 *   DENTALSOFT_SALAS_EXCLUIDAS (nombres separados por coma que Betty no usa;
 *                            por defecto "Sala CRISTINA QUIROZ", agenda antigua de Dentalink)
 */

export interface DentalsoftEnv {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  rutClinica: string;
  idSucursal: number | null;
  tipoAtencion: number | null;
  timezone: string;
}

interface Creds {
  clientId: string;
  clientSecret: string;
  rutClinica: string;
}

let cachedCreds: { creds: Creds | null; at: number } | null = null;

/**
 * Credenciales guardadas en Supabase Vault (migración
 * 20261215000000_dentalsoft_credentials_vault). Se leen con la service role y
 * se cachean 5 minutos (1 minuto si no hay), para no consultar en cada turno.
 */
async function credsFromSupabase(): Promise<Creds | null> {
  const ttl = cachedCreds?.creds ? 5 * 60_000 : 60_000;
  if (cachedCreds && Date.now() - cachedCreds.at < ttl) return cachedCreds.creds;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  let creds: Creds | null = null;
  try {
    const { createClient } = await import("@supabase/supabase-js");
    const { data, error } = await createClient(url, key).rpc(
      "get_dentalsoft_credentials",
    );
    if (error) {
      console.error("[dentalsoft] get_dentalsoft_credentials:", error.message);
    } else {
      const row = (Array.isArray(data) ? data[0] : data) as {
        client_id?: string | null;
        client_secret?: string | null;
        rut_clinica?: string | null;
      } | null;
      if (row?.client_id && row.client_secret && row.rut_clinica) {
        creds = {
          clientId: row.client_id.trim(),
          clientSecret: row.client_secret.trim(),
          rutClinica: row.rut_clinica.trim(),
        };
      }
    }
  } catch (err) {
    console.error("[dentalsoft] no se pudieron leer las credenciales:", err);
  }
  cachedCreds = { creds, at: Date.now() };
  return creds;
}

/**
 * Configuración de la API. Las credenciales salen de las variables de entorno
 * si están las tres; si no, de Supabase Vault. `null` = no conectado.
 */
export async function getDentalsoftEnv(): Promise<DentalsoftEnv | null> {
  const envId = process.env.DENTALSOFT_CLIENT_ID?.trim();
  const envSecret = process.env.DENTALSOFT_CLIENT_SECRET?.trim();
  const envRut = process.env.DENTALSOFT_RUT_CLINICA?.trim();
  const creds: Creds | null =
    envId && envSecret && envRut
      ? { clientId: envId, clientSecret: envSecret, rutClinica: envRut }
      : await credsFromSupabase();
  if (!creds) return null;
  const int = (v: string | undefined): number | null => {
    const n = Number(v);
    return v && Number.isInteger(n) && n > 0 ? n : null;
  };
  return {
    baseUrl: (
      process.env.DENTALSOFT_API_URL?.trim() ||
      "https://api.dentalsoft.cl/external"
    ).replace(/\/+$/, ""),
    ...creds,
    idSucursal: int(process.env.DENTALSOFT_ID_SUCURSAL),
    tipoAtencion: int(process.env.DENTALSOFT_TIPO_ATENCION),
    timezone: process.env.DENTALSOFT_TIMEZONE?.trim() || "America/Santiago",
  };
}

export const NOT_CONNECTED =
  "Dentalsoft no está conectado (faltan las credenciales de la API). No ofrezcas ni confirmes horas: toma los datos y pasa la conversación a una persona.";

/** Error de la API con un texto que el agente puede usar. */
export class DentalsoftError extends Error {
  readonly status: number;
  readonly detail: string;
  readonly path: string;
  constructor(status: number, detail: string, path = "") {
    super(`Dentalsoft ${status}`);
    this.status = status;
    this.detail = detail;
    this.path = path;
  }
}

/** Límite por llamada HTTP a Dentalsoft. */
const HTTP_TIMEOUT_MS = 12_000;

/** Detalle técnico para el registro de eventos (no va al modelo). */
export function debugOf(err: unknown): string {
  if (err instanceof DentalsoftError) {
    return `Dentalsoft ${err.status} ${err.path}: ${err.detail}`.slice(0, 500);
  }
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  const cause = e?.cause ? ` (${e.cause.code ?? ""} ${e.cause.message ?? ""})` : "";
  return `${e?.name ?? "Error"}: ${e?.message ?? String(err)}${cause}`.slice(0, 500);
}

// ── Token (client_credentials), cacheado por instancia ─────────────────────

let cachedToken: { key: string; token: string; expiresAt: number } | null =
  null;
// Una sola petición de token en vuelo: las llamadas en paralelo la comparten.
let inflightToken: { key: string; promise: Promise<string> } | null = null;

/** Solo para tests. */
export function resetDentalsoftCache(): void {
  cachedToken = null;
  inflightToken = null;
  cachedCreds = null;
  cachedBlock = null;
  cachedSucursal = null;
  cachedEspecialidades = null;
}

async function getToken(env: DentalsoftEnv, force = false): Promise<string> {
  const key = `${env.baseUrl}|${env.clientId}|${env.rutClinica}`;
  if (
    !force &&
    cachedToken &&
    cachedToken.key === key &&
    cachedToken.expiresAt > Date.now() + 30_000
  ) {
    return cachedToken.token;
  }
  if (inflightToken && inflightToken.key === key) return inflightToken.promise;
  const promise = requestToken(env, key).finally(() => {
    if (inflightToken?.promise === promise) inflightToken = null;
  });
  inflightToken = { key, promise };
  return promise;
}

async function requestToken(env: DentalsoftEnv, key: string): Promise<string> {
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: env.clientId,
    client_secret: env.clientSecret,
    scope: env.rutClinica,
  }).toString();
  // La documentación pone la ruta como /external/access_token bajo el servidor
  // …/external; si esa ruta no existe (404/405) se prueba …/external/access_token
  // directo, una sola vez.
  const urls = [`${env.baseUrl}/external/access_token`];
  if (env.baseUrl.endsWith("/external")) urls.push(`${env.baseUrl}/access_token`);
  let res: Response | null = null;
  let usedUrl = urls[0];
  for (const url of urls) {
    usedUrl = url;
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (res.status !== 404 && res.status !== 405) break;
  }
  if (!res || !res.ok) {
    const text = res ? (await res.text()).slice(0, 300) : "";
    console.error(`[dentalsoft] access_token ${res?.status}:`, text);
    throw new DentalsoftError(
      res?.status ?? 500,
      `No se pudo obtener el token: ${text}`,
      new URL(usedUrl).pathname,
    );
  }
  const data = (await res.json()) as {
    access_token?: string;
    expires_in?: string | number;
  };
  if (!data.access_token) {
    throw new DentalsoftError(500, "Respuesta de token sin access_token");
  }
  const seconds = Number(data.expires_in);
  cachedToken = {
    key,
    token: data.access_token,
    expiresAt:
      Date.now() + (Number.isFinite(seconds) && seconds > 0 ? seconds : 300) * 1000,
  };
  return data.access_token;
}

/**
 * Llama a la API. Un 401 renueva el token y reintenta una sola vez (el token
 * puede expirar antes de lo informado). Lanza DentalsoftError si no es 2xx.
 */
export async function dsRequest<T>(
  env: DentalsoftEnv,
  method: "GET" | "POST" | "PUT",
  path: string,
  opts: { query?: Record<string, string | number | undefined>; body?: unknown } = {},
): Promise<T> {
  const url = new URL(env.baseUrl + path);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
  }
  const call = async (token: string) =>
    fetch(url.toString(), {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });

  let res = await call(await getToken(env));
  if (res.status === 401) res = await call(await getToken(env, true));

  if (!res.ok) {
    const text = (await res.text()).slice(0, 500);
    console.error(`[dentalsoft] ${method} ${path} ${res.status}:`, text);
    let detail = text;
    try {
      const j = JSON.parse(text) as { mensaje?: string; message?: string; error?: string };
      detail = j.mensaje ?? j.message ?? j.error ?? text;
    } catch {
      /* texto plano */
    }
    throw new DentalsoftError(res.status, detail, `${method} ${path}`);
  }
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

// ── Datos base cacheados (cambian muy poco) ────────────────────────────────

const TEN_MIN = 10 * 60 * 1000;
let cachedBlock: { minutes: number; at: number } | null = null;
let cachedSucursal: { id: number; at: number } | null = null;
let cachedEspecialidades: {
  list: { id: number; nombre: string }[];
  at: number;
} | null = null;

/** Minutos que dura un bloque de agenda en la clínica. */
export async function getBlockMinutes(env: DentalsoftEnv): Promise<number> {
  if (cachedBlock && Date.now() - cachedBlock.at < TEN_MIN) return cachedBlock.minutes;
  const data = await dsRequest<{ largo?: number; unidad?: string }>(
    env,
    "GET",
    "/agenda/bloque/largo",
  );
  const largo = Number(data?.largo);
  const unidad = (data?.unidad ?? "").toLowerCase();
  const minutes =
    Number.isFinite(largo) && largo > 0
      ? unidad.startsWith("h")
        ? largo * 60
        : largo
      : 15;
  cachedBlock = { minutes, at: Date.now() };
  return minutes;
}

export async function minutesToBlocks(
  env: DentalsoftEnv,
  minutes: number,
): Promise<number> {
  const block = await getBlockMinutes(env);
  return Math.max(1, Math.ceil(minutes / block));
}

/** Sucursal configurada, o la única activa. */
export async function getSucursalId(env: DentalsoftEnv): Promise<number> {
  if (env.idSucursal) return env.idSucursal;
  if (cachedSucursal && Date.now() - cachedSucursal.at < TEN_MIN) return cachedSucursal.id;
  const list = await dsRequest<
    { id: number; nombre: string; estado?: number; estado_texto?: string }[]
  >(env, "GET", "/sucursal/listado");
  const active = (list ?? []).filter(
    (s) => s.estado === undefined || s.estado === 1 || /activ/i.test(s.estado_texto ?? ""),
  );
  const pick = active.length === 1 ? active[0] : list?.length === 1 ? list[0] : null;
  if (!pick) {
    throw new DentalsoftError(
      400,
      "Hay más de una sucursal: falta configurar DENTALSOFT_ID_SUCURSAL",
    );
  }
  cachedSucursal = { id: pick.id, at: Date.now() };
  return pick.id;
}

export function normalizeText(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

/** Busca una especialidad activa por nombre (sin tildes ni mayúsculas). */
export async function findEspecialidad(
  env: DentalsoftEnv,
  name: string,
): Promise<{ id: number; nombre: string } | null> {
  if (!cachedEspecialidades || Date.now() - cachedEspecialidades.at > TEN_MIN) {
    const list = await dsRequest<
      { id: number; nombre: string; activo?: boolean }[]
    >(env, "GET", "/especialidad/listado");
    cachedEspecialidades = {
      list: (list ?? []).filter((e) => e.activo !== false),
      at: Date.now(),
    };
  }
  const q = normalizeText(name);
  if (!q) return null;
  const list = cachedEspecialidades.list;
  return (
    list.find((e) => normalizeText(e.nombre) === q) ??
    list.find((e) => normalizeText(e.nombre).includes(q)) ??
    list.find((e) => q.includes(normalizeText(e.nombre))) ??
    null
  );
}

// ── Fechas en la zona de la clínica ────────────────────────────────────────

/** "YYYY-MM-DD" de hoy en la zona de la clínica. */
export function todayIn(tz: string, now = new Date()): string {
  return now.toLocaleDateString("sv-SE", { timeZone: tz });
}

/** Última hora de inicio que se ofrece o agenda (la clínica cierra a las 18:00). */
export const ULTIMA_HORA = "17:00";

/**
 * Última hora que se agenda si el PACIENTE la pide (nunca se ofrece sola):
 * el último bloque de 30 min antes del cierre de las 18:00.
 */
export const ULTIMA_HORA_PEDIDA = "17:30";

function normSala(name: string): string {
  return name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();
}

/**
 * true si la sala no debe usarse para agendar. "Sala CRISTINA QUIROZ" es la
 * agenda antigua de Dentalink (horario corrido 10:00–19:00 en bloques de 5 min):
 * solo se agenda en el Box, así que Betty no ofrece horas de esa sala.
 */
export function salaExcluida(nombreSala: string | null | undefined): boolean {
  if (!nombreSala) return false;
  const lista = (process.env.DENTALSOFT_SALAS_EXCLUIDAS ?? "Sala CRISTINA QUIROZ")
    .split(",")
    .map(normSala)
    .filter(Boolean);
  return lista.includes(normSala(nombreSala));
}

/**
 * Nombre de una sala según GET /sala/listado, o null si no se puede saber
 * (error de la API o formato inesperado): en ese caso no se bloquea nada.
 */
export async function nombreDeSala(env: DentalsoftEnv, idSala: number): Promise<string | null> {
  try {
    const list = await dsRequest<{ id?: number; nombre?: string }[]>(env, "GET", "/sala/listado");
    const sala = Array.isArray(list) ? list.find((x) => Number(x?.id) === idSala) : undefined;
    return typeof sala?.nombre === "string" ? sala.nombre : null;
  } catch {
    return null;
  }
}

/** Horario de atención: 10:00–13:30 y 15:00–18:00 (almuerzo 13:30–15:00). */
export const APERTURA = "10:00";
export const INICIO_ALMUERZO = "13:30";
export const FIN_ALMUERZO = "15:00";

function aMin(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

/**
 * true si una atención que empieza en `inicio` (HH:MM) y dura `minutos` cae
 * antes de abrir o toca el almuerzo. La agenda de Dentalsoft puede mostrar
 * libre el almuerzo, así que el código no debe fiarse de ella.
 */
export function fueraDeHorarioAtencion(inicio: string, minutos = 30): boolean {
  const ini = aMin(inicio);
  const fin = ini + minutos;
  if (ini < aMin(APERTURA)) return true;
  return ini < aMin(FIN_ALMUERZO) && fin > aMin(INICIO_ALMUERZO);
}

/** Minutos de anticipación mínima para ofrecer una hora de hoy (regla de la clínica). */
export const MARGEN_HOY_MIN = 90;

/**
 * Hora mínima (HH:MM) que se puede ofrecer HOY: ahora + margen, en la zona de
 * la clínica. `null` si ya no queda día (pasa de 23:59).
 */
export function horaMinimaHoy(tz: string, now = new Date(), margenMin = MARGEN_HOY_MIN): string | null {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  const total = h * 60 + m + margenMin;
  if (total >= 24 * 60) return null;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

// ── RUT ────────────────────────────────────────────────────────────────────

/**
 * Valida un RUT chileno (con dígito verificador) y lo devuelve en sus
 * variantes. `null` si el dígito no cuadra: así el agente vuelve a preguntar
 * en vez de crear una ficha con un RUT mal escrito.
 */
export function parseRut(
  raw: string,
): { body: string; dv: string; dashed: string; compact: string } | null {
  const clean = raw.replace(/[.\s]/g, "").replace(/[\u2010\u2013\u2014]/g, "-").toUpperCase();
  const m = clean.match(/^(\d{6,9})-?([\dK])$/);
  if (!m) return null;
  const [, body, dv] = m;
  let sum = 0;
  let mul = 2;
  for (let i = body.length - 1; i >= 0; i--) {
    sum += Number(body[i]) * mul;
    mul = mul === 7 ? 2 : mul + 1;
  }
  const r = 11 - (sum % 11);
  const expected = r === 11 ? "0" : r === 10 ? "K" : String(r);
  if (expected !== dv) return null;
  return { body, dv, dashed: `${body}-${dv}`, compact: `${body}${dv}` };
}

/**
 * Formatos de celular que se prueban al crear una ficha, del más probable al
 * menos. Dentalsoft rechaza el "+" y los espacios ("solo dígitos"), así que se
 * normaliza aquí y nunca se le pide al paciente que reformatee su número:
 * 9XXXXXXXX (9 dígitos), XXXXXXXX (sin el 9 inicial) y 569XXXXXXXX.
 * Un número que no es móvil chileno se envía solo con dígitos, tal cual.
 */
export function celularCandidatos(raw: string): string[] {
  let digits = raw.replace(/\D/g, "");
  if (!digits) return [];
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("56") && digits.length > 9) digits = digits.slice(2);
  if (digits.length === 8) digits = `9${digits}`;
  if (!/^9\d{8}$/.test(digits)) return [digits];
  return [digits, digits.slice(1), `56${digits}`];
}

export interface DsPaciente {
  id: number;
  cedula: string;
  nombre: string;
  celular?: string | null;
  email?: string | null;
}

/**
 * Busca un paciente por RUT probando los formatos habituales (con guion, sin
 * guion, sin dígito). Devuelve null si ninguno existe.
 */
export async function findPacienteByRut(
  env: DentalsoftEnv,
  rut: NonNullable<ReturnType<typeof parseRut>>,
): Promise<DsPaciente | null> {
  for (const cedula of [rut.dashed, rut.compact, rut.body]) {
    try {
      const p = await dsRequest<DsPaciente | null>(env, "GET", "/paciente/datos", {
        query: { cedula, tipo_cedula_texto: "RUT" },
      });
      if (p && typeof p.id === "number") return p;
    } catch (err) {
      // 400/404 = no existe con ese formato; cualquier otro error se propaga.
      if (err instanceof DentalsoftError && (err.status === 400 || err.status === 404)) {
        continue;
      }
      throw err;
    }
  }
  return null;
}

/** Texto para el agente cuando la API falla. */
export function failMessage(action: string, err: unknown): string {
  if (err instanceof DentalsoftError) {
    if (err.status === 400) {
      return `Dentalsoft rechazó la solicitud al ${action}: ${err.detail}. No inventes la causa ni otra hora, y no le pidas al paciente que reformatee ningún dato (el celular lo normalizamos nosotros): vuelve a consultar disponibilidad o pasa la conversación a una persona.`;
    }
    return `Dentalsoft respondió con un error (${err.status}) al ${action}. Dile al paciente que una persona del equipo lo revisará y pasa la conversación a una persona.`;
  }
  return `No se pudo contactar a Dentalsoft al ${action}. Dile al paciente que una persona del equipo lo revisará y pasa la conversación a una persona.`;
}
