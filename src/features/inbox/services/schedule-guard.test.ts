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
