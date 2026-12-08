import { expect, it } from "vitest";
import { improveRelistTitle } from "../../lib/relister/title";
it("lowercases all requested adjectives and colors", async () => {
  const title = "Rund Oval Eckig Rechteckig Groß Klein Schwarz Weiß Grau Braun Blau Grün Rot Orange Pink Lila Rosa Matt";
  expect(await improveRelistTitle(title)).toBe(title.toLocaleLowerCase("de-DE"));
});
it("preserves names, model codes, spacing and word order", async () => {
  expect(await improveRelistTitle("Ray-Ban Brille  Damen  Schwarz-Weiß RB0101 NP:239€ Groß XL"))
    .toBe("Ray-Ban Brille  Damen  schwarz-weiß RB0101 NP:239€ groß XL");
  expect(await improveRelistTitle("Alain Mikli ROT123 BLAU_42 A0101"))
    .toBe("Alain Mikli ROT123 BLAU_42 A0101");
});
it("handles inflections, umlauts and light/dark colors without shortening words", async () => {
  expect(await improveRelistTitle("Runde Ovale Große Kleine Mattschwarz Dunkelblau Hellgrün Silberne Goldene"))
    .toBe("runde ovale große kleine mattschwarz dunkelblau hellgrün silberne goldene");
  expect(await improveRelistTitle("Theo Brille Herren Damen" )).toBe("Theo Brille Herren Damen");
});
