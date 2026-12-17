import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addDays,
  celularE164,
  citaActiva,
  fechaTexto,
  localHour,
  localMinutes,
  reminderWindow,
  maskPhone,
  patientFromCita,
  primerNombre,
} from "./reminder-helpers.ts";

test("addDays cruza meses y años", () => {
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2026-02-28", 1), "2026-03-01");
});

test("localHour usa la zona de la clínica", () => {
  // 13:30 UTC en diciembre = 10:30 en Santiago (verano, UTC-3)
  assert.equal(localHour("America/Santiago", new Date("2026-12-17T13:30:00Z")), 10);
});

test("fechaTexto en español sin coma", () => {
  assert.equal(fechaTexto("2026-12-18"), "viernes 18 de diciembre");
});

test("citaActiva descarta canceladas y atendidas", () => {
  assert.equal(citaActiva({ id: 1, inicio: "10:00", estado_texto: "Agendada" }), true);
  assert.equal(citaActiva({ id: 1, inicio: "10:00", estado_texto: "Cancelada" }), false);
  assert.equal(citaActiva({ id: 1, inicio: "10:00", estado_texto: "No asiste" }), false);
  assert.equal(citaActiva({ id: 1, inicio: "10:00", estado_texto: "Atendida" }), false);
  assert.equal(citaActiva({ inicio: "10:00" }), false);
});

test("patientFromCita lee campos sueltos o dentro de paciente", () => {
  assert.deepEqual(
    patientFromCita({ id: 1, celular: "912345678", paciente_nombre: "ANA PÉREZ", cedula: "12345678-5" }),
    { phone: "912345678", nombre: "ANA PÉREZ", cedula: "12345678-5" },
  );
  assert.deepEqual(
    patientFromCita({ id: 1, paciente: { nombre: "Luis", celular: 56987654321, cedula: "1-9" } }),
    { phone: "56987654321", nombre: "Luis", cedula: "1-9" },
  );
  // "nombre" suelto en la cita puede ser de la sala o el profesional: no se usa
  assert.equal(patientFromCita({ id: 1, nombre: "Box Cristina" }).nombre, null);
});

test("celularE164 solo acepta móviles chilenos", () => {
  assert.equal(celularE164("9 1234 5678", "56"), "+56912345678");
  assert.equal(celularE164("+56 9 1234 5678", "56"), "+56912345678");
  assert.equal(celularE164("12345678", "56"), "+56912345678");
  assert.equal(celularE164("22 123 4567", "56"), null);
  assert.equal(celularE164("", "56"), null);
  assert.equal(celularE164(null, "56"), null);
});

test("primerNombre y maskPhone", () => {
  assert.equal(primerNombre("ANA MARIA PEREZ"), "Ana");
  assert.equal(primerNombre(null), "");
  assert.equal(maskPhone("+56912345678"), "+569****5678");
});

test("reminderWindow: tarde hasta las 21:00, mañana a las 9:00", () => {
  const cfg = { send_hour: 18, send_until_hour: 21, morning_hour: 9 };
  const at = (h: number, m: number) => reminderWindow(h * 60 + m, cfg);
  assert.equal(at(17, 45), null);
  assert.equal(at(18, 0), "tarde");
  assert.equal(at(20, 45), "tarde");
  assert.equal(at(21, 0), "tarde"); // quien agendó 20:59 recibe a las 21:00
  assert.equal(at(21, 1), "tarde"); // holgura del cron
  assert.equal(at(21, 15), null); // agendado después de las 21: al día siguiente
  assert.equal(at(9, 0), "manana");
  assert.equal(at(9, 14), "manana");
  assert.equal(at(9, 15), null);
  assert.equal(reminderWindow(9 * 60, { ...cfg, morning_hour: null }), null);
});

test("localMinutes usa la zona de la clínica", () => {
  assert.equal(localMinutes("America/Santiago", new Date("2026-12-17T13:30:00Z")), 10 * 60 + 30);
});
