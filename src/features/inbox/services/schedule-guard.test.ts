import assert from "node:assert/strict";
import { test } from "node:test";
import { isBypassPhone } from "./schedule-guard";

test("isBypassPhone matches the same mobile in different formats", () => {
  assert.equal(isBypassPhone({ bypass_phones: ["+56 9 1234 5678"] }, "56912345678"), true);
  assert.equal(isBypassPhone({ bypass_phones: ["912345678"] }, "+56912345678"), true);
});

test("isBypassPhone rejects other numbers, empty lists and missing phones", () => {
  assert.equal(isBypassPhone({ bypass_phones: ["+56912345678"] }, "+56987654321"), false);
  assert.equal(isBypassPhone({ bypass_phones: [] }, "+56912345678"), false);
  assert.equal(isBypassPhone({}, "+56912345678"), false);
  assert.equal(isBypassPhone({ bypass_phones: ["+56912345678"] }, null), false);
  assert.equal(isBypassPhone({ bypass_phones: ["123"] }, "123"), false);
});

// ── isWithinHumanHours / teamIsIdle ───────────────────────────────────────

import { isWithinHumanHours, teamIsIdle } from "./schedule-guard";

const OFFICE = {
  enabled: true,
  blocks: [
    { days: [1, 2, 3, 4, 5], from: "10:00", to: "13:30" },
    { days: [1, 2, 3, 4, 5], from: "15:00", to: "18:00" },
  ],
  holidays: ["2026-12-25"],
};
const TZ = "America/Santiago"; // UTC-3 in December

test("isWithinHumanHours: weekday office hours are the team's", () => {
  // Mon 21-dic 11:00 Santiago
  assert.equal(isWithinHumanHours(OFFICE, TZ, new Date("2026-12-21T14:00:00Z")), true);
  // Mon 21-dic 17:59 Santiago
  assert.equal(isWithinHumanHours(OFFICE, TZ, new Date("2026-12-21T20:59:00Z")), true);
});

test("isWithinHumanHours: nights, lunch and weekends are the agent's", () => {
  // Mon 21-dic 18:00 Santiago
  assert.equal(isWithinHumanHours(OFFICE, TZ, new Date("2026-12-21T21:00:00Z")), false);
  // Mon 21-dic 14:00 Santiago (lunch)
  assert.equal(isWithinHumanHours(OFFICE, TZ, new Date("2026-12-21T17:00:00Z")), false);
  // Mon 21-dic 00:30 Santiago
  assert.equal(isWithinHumanHours(OFFICE, TZ, new Date("2026-12-21T03:30:00Z")), false);
  // Sat 19-dic 11:00 Santiago
  assert.equal(isWithinHumanHours(OFFICE, TZ, new Date("2026-12-19T14:00:00Z")), false);
});

test("isWithinHumanHours: a holiday is the agent's all day", () => {
  // Fri 25-dic 11:00 Santiago
  assert.equal(isWithinHumanHours(OFFICE, TZ, new Date("2026-12-25T14:00:00Z")), false);
  // Thu 24-dic 11:00 Santiago is a normal day
  assert.equal(isWithinHumanHours(OFFICE, TZ, new Date("2026-12-24T14:00:00Z")), true);
});

test("isWithinHumanHours: a disabled schedule never blocks the agent", () => {
  assert.equal(
    isWithinHumanHours({ ...OFFICE, enabled: false }, TZ, new Date("2026-12-21T14:00:00Z")),
    false,
  );
});

test("teamIsIdle: no team message, or an old one, hands the chat back", () => {
  const now = new Date("2026-12-21T22:00:00Z");
  assert.equal(teamIsIdle(null, 30, now), true);
  assert.equal(teamIsIdle("2026-12-21T21:30:00Z", 30, now), true);
  assert.equal(teamIsIdle("2026-12-21T21:45:00Z", 30, now), false);
  assert.equal(teamIsIdle("not a date", 30, now), true);
});
