// Normalize descriptive words only. Preserve word order, punctuation, spacing,
// brand names and model codes; never generate or rearrange title content.
const adjectives = new Set([
  "rund", "oval", "eckig", "rechteckig", "groß", "gross", "klein", "matt",
  "schmal", "breit", "quadratisch", "transparent", "glänzend", "glaenzend",
  "verspiegelt", "gebogen", "leicht", "dünn", "duenn", "dick", "bunt",
  "randlos", "rahmenlos", "neu", "gebraucht", "ungetragen", "neuwertig",
  "modern", "klassisch", "sportlich",
]);
const colors = new Set([
  "schwarz", "weiß", "weiss", "grau", "braun", "blau", "grün", "gruen",
  "rot", "orange", "pink", "lila", "rosa", "gelb", "violett", "beige",
  "türkis", "tuerkis", "gold", "golden", "silber", "silbern", "bronze",
]);
function descriptive(word: string) {
  const bases = [word, ...["en", "er", "es", "em", "e"].filter(end => word.endsWith(end)).map(end => word.slice(0, -end.length))];
  return bases.some(base => adjectives.has(base) || colors.has(base) ||
    ((base.startsWith("hell") || base.startsWith("dunkel") || base.startsWith("matt")) && colors.has(base.replace(/^(hell|dunkel|matt)/, ""))));
}
export async function improveRelistTitle(value: string): Promise<string> {
  return value.replace(/[\p{L}\p{N}_]+/gu, word => {
    const lower = word.toLocaleLowerCase("de-DE");
    return descriptive(lower) ? lower : word;
  });
}
