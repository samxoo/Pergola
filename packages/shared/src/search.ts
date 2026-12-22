/**
 * Finding a card by what is written on it.
 *
 * A card is often a screenshot called "image" with every word of the task in
 * its comments, so a hit on the title alone is the exception. Whenever the
 * title does not explain why a card came up, the line that does goes with it —
 * otherwise a search returns nine cards called "image" and no way to choose.
 */

/** What was typed, as lower-cased words. All of them have to be on the card. */
export const searchTerms = (q: string): string[] => q.toLowerCase().split(/\s+/).filter(Boolean);

/*
 * Georgian letters as names are spelled in Latin, the way accounts usually hold
 * them: "გვანცა" is "gvantsa", "ცისკარიშვილი" is "tsiskarishvili". The
 * apostrophes the national system puts on ejectives are left off, because
 * nobody types them into their own name.
 */
const LATIN: Record<string, string> = {
  ა: "a", ბ: "b", გ: "g", დ: "d", ე: "e", ვ: "v", ზ: "z", თ: "t", ი: "i", კ: "k",
  ლ: "l", მ: "m", ნ: "n", ო: "o", პ: "p", ჟ: "zh", რ: "r", ს: "s", ტ: "t", უ: "u",
  ფ: "p", ქ: "k", ღ: "gh", ყ: "q", შ: "sh", ჩ: "ch", ც: "ts", ძ: "dz", წ: "ts",
  ჭ: "ch", ხ: "kh", ჯ: "j", ჰ: "h",
};

/**
 * Lower-cased Latin spelling, for matching people's names across scripts.
 * Only names: run over a comment, it would make Georgian words match English ones.
 */
export const toLatin = (s: string): string =>
  [...s.toLowerCase()].map((ch) => LATIN[ch] ?? ch).join("");

/** Context kept on each side of the word. The interface clamps it further. */
const BEFORE = 30;
const AFTER = 90;

/**
 * The passage that matched, or null when the title already shows it — or when
 * nothing written does, as for a card found by its number.
 */
export function whereFound(title: string, texts: string[], terms: string[]): string | null {
  const inTitle = title.toLowerCase();
  for (const term of terms) {
    if (inTitle.includes(term)) continue;
    for (const text of texts) {
      const line = text.replace(/\s+/g, " ").trim();
      const at = line.toLowerCase().indexOf(term);
      if (at >= 0) return around(line, at, term.length);
    }
  }
  return null;
}

/** Cut at spaces, so no word — and no emoji — is sliced through the middle. */
function around(line: string, at: number, length: number): string {
  let from = 0;
  if (at > BEFORE) {
    const space = line.indexOf(" ", at - BEFORE);
    from = space >= 0 && space < at ? space + 1 : at;
  }
  let to = line.length;
  if (line.length > at + length + AFTER) {
    const space = line.lastIndexOf(" ", at + length + AFTER);
    to = space >= at + length ? space : at + length + AFTER;
  }
  return `${from > 0 ? "…" : ""}${line.slice(from, to)}${to < line.length ? "…" : ""}`;
}
