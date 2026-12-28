import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeCitas } from "./probe-summary";

test("resume campos, estados y datos del paciente sin guardar valores", () => {
  const s = summarizeCitas([
    { id: 1, inicio: "10:00:00", estado_texto: "Atendida", celular: "+56912345678", cedula: "1-9", paciente: "Ana" },
    { id: 2, inicio: "11:00:00", estado_texto: "Cancelada", paciente: { nombre: "Luis", celular: "99999999" } },
    { id: 3, inicio: "12:00:00" },
  ]);
  assert.equal(s.citas, 3);
  assert.deepEqual(s.estados, { Atendida: 1, Cancelada: 1, "(sin estado)": 1 });
  assert.equal(s.conCelular, 2);
  assert.equal(s.conRut, 1);
  assert.equal(s.conNombre, 2);
  assert.deepEqual(s.campos.paciente, ["object", "string"]);
  assert.deepEqual(s.camposPaciente.nombre, ["string"]);
  assert.ok(!JSON.stringify(s).includes("Luis"));
});

test("lista vacía", () => {
  const s = summarizeCitas([]);
  assert.equal(s.citas, 0);
  assert.deepEqual(s.campos, {});
});
