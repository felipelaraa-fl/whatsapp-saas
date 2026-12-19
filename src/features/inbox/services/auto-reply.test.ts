import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  autoReplyPhrases,
  isBusinessAppAutoReply,
  DEFAULT_AUTO_REPLY_PHRASES,
} from "./auto-reply";

const AWAY =
  "¡Hola! 👋 Gracias por escribirnos.\nEn este momento estamos fuera de nuestro horario de atención, pero hemos recibido tu mensaje y te responderemos lo antes posible.";

describe("isBusinessAppAutoReply", () => {
  it("detects the away message with the default phrases", () => {
    assert.equal(isBusinessAppAutoReply(AWAY, DEFAULT_AUTO_REPLY_PHRASES), true);
  });

  it("ignores accents, case and extra spaces", () => {
    assert.equal(
      isBusinessAppAutoReply(
        "ESTAMOS FUERA DE   NUESTRO HORARIO DE ATENCION",
        DEFAULT_AUTO_REPLY_PHRASES,
      ),
      true,
    );
  });

  it("does not flag a message typed by a person", () => {
    assert.equal(
      isBusinessAppAutoReply(
        "Hola, te confirmo tu hora del lunes a las 10:00",
        DEFAULT_AUTO_REPLY_PHRASES,
      ),
      false,
    );
  });

  it("does not flag empty text or media", () => {
    assert.equal(isBusinessAppAutoReply(null, DEFAULT_AUTO_REPLY_PHRASES), false);
    assert.equal(isBusinessAppAutoReply("[Multimedia]", DEFAULT_AUTO_REPLY_PHRASES), false);
  });
});

describe("autoReplyPhrases", () => {
  it("uses the default when the setting is missing", () => {
    assert.deepEqual(autoReplyPhrases(null), DEFAULT_AUTO_REPLY_PHRASES);
    assert.deepEqual(autoReplyPhrases({}), DEFAULT_AUTO_REPLY_PHRASES);
  });

  it("uses the configured phrases and drops blanks", () => {
    assert.deepEqual(
      autoReplyPhrases({ business_app_auto_replies: ["Mensaje de bienvenida", " ", 3] }),
      ["Mensaje de bienvenida"],
    );
  });

  it("an empty list turns detection off", () => {
    assert.deepEqual(autoReplyPhrases({ business_app_auto_replies: [] }), []);
  });
});
