/** Rotate the last three words while preserving the seller's five-word prefix. */
export async function improveRelistTitle(value: string): Promise<string> {
  const original = value.replace(/\s+/g, " ").trim();
  const parts = original.split(" ").filter(Boolean);
  if (parts.length < 8 || original.length > 80) return original;

  const prefix = parts.slice(0, -3);
  const tail = parts.slice(-3);
  if (tail.every((word) => /^\d+(?:[.,]\d+)?(?:mm)?$/i.test(word))) return original;
  const rotated = [...prefix, tail[1], tail[2], tail[0]].join(" ");
  return rotated;
}
