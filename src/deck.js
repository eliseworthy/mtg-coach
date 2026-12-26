// Parses plain-text decklists: Moxfield "Export → Copy plain text / MTGA / MTGO",
// Archidekt, and hand-typed lists.
//
//   Commander            <- section headers are optional
//   1 Atraxa, Praetors' Voice (2X2) 190 *F*
//
//   Deck
//   1 Sol Ring
//   1x Command Tower [Lands]
//
// Commanders are found from (in order): an explicit commander field, a
// "Commander" section, a *CMDR* marker, or the MTGO convention where the
// commander sits alone in the sideboard.

const SECTION_RE = /^(commanders?|deck|main ?deck|mainboard|main|sideboard|companion|maybeboard|considering|tokens)\s*:?\s*(?:\(\d+\))?\s*$/i;
const COUNT_RE = /^(\d+)\s*x?\s+(.+)$/i;

function sectionKind(word) {
  const w = word.toLowerCase().replace(/\s/g, '');
  if (w.startsWith('commander')) return 'commander';
  if (['deck', 'maindeck', 'mainboard', 'main'].includes(w)) return 'deck';
  if (w === 'sideboard') return 'sideboard';
  return 'ignore'; // companion, maybeboard, considering, tokens
}

// "1 Sol Ring" / "1x Sol Ring" → "Sol Ring". Used for the commander box,
// where people often paste a whole line from their export.
export function stripCount(raw) {
  return String(raw).replace(/^\s*\d+\s*x?\s+/i, '');
}

export function cleanName(raw) {
  return raw
    .replace(/\*[A-Z]+\*/gi, ' ') // *F*, *E*, *CMDR*
    .replace(/\s+\[[^\]]*\]/g, ' ') // [Ramp] category tags
    .replace(/\s+\^[^^]*\^/g, ' ') // ^Have,#37d67a^ Archidekt labels
    .replace(/\s+#\S.*$/, '') // #tags
    .trim()
    .replace(/\s+\([A-Za-z0-9]{2,6}\)(\s+[\w\-★]+)?$/, '') // (SET) 123
    .trim();
}

export function parseDecklist(text = '', commanderOverride = '') {
  const cards = new Map();
  const commanders = [];
  const sideboard = [];
  const warnings = [];
  let section = 'deck';
  let sawHeader = false;

  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('#')) continue;

    const header = line.match(SECTION_RE);
    if (header) {
      section = sectionKind(header[1]);
      sawHeader = true;
      continue;
    }

    const cmdrLine = line.match(/^commander\s*:\s*(.+)$/i);
    if (cmdrLine) {
      commanders.push(cleanName(stripCount(cmdrLine[1])));
      continue;
    }

    const m = line.match(COUNT_RE);
    const count = m ? parseInt(m[1], 10) : 1;
    const rest = m ? m[2] : line;
    const isCmdr = /\*CMDR\*/i.test(rest);
    const name = cleanName(rest);
    if (!name) continue;

    if (isCmdr || section === 'commander') {
      if (!commanders.includes(name)) commanders.push(name);
    } else if (section === 'sideboard') {
      sideboard.push({ name, count });
    } else if (section === 'deck') {
      cards.set(name, (cards.get(name) || 0) + count);
    }
  }

  if (commanderOverride && commanderOverride.trim()) {
    commanders.length = 0;
    for (const c of commanderOverride.split(/\s*(?:\/\/\/|\+|;|\n)\s*/)) if (c.trim()) commanders.push(cleanName(stripCount(c)));
  }

  // MTGO convention: commander(s) listed alone in the sideboard.
  if (!commanders.length && sideboard.length && sideboard.length <= 2) {
    for (const s of sideboard) commanders.push(s.name);
  }

  // Match each commander to the decklist's spelling (case-insensitive, or a
  // unique prefix like "Ulalek"), and take it out of the library: Moxfield's
  // plain-text export lists the commander as an ordinary card.
  const deckNames = [...cards.keys()];
  commanders.forEach((c, i) => {
    const lc = c.toLowerCase();
    const exact = deckNames.find((n) => n.toLowerCase() === lc);
    const prefix = deckNames.filter((n) => n.toLowerCase().startsWith(lc));
    const name = exact || (prefix.length === 1 ? prefix[0] : null);
    if (name) commanders[i] = name;
    const n = name ? cards.get(name) : 0;
    if (n) n <= 1 ? cards.delete(name) : cards.set(name, n - 1);
  });

  const list = [...cards.entries()].map(([name, count]) => ({ name, count }));
  const total = list.reduce((a, c) => a + c.count, 0) + commanders.length;
  if (!commanders.length) warnings.push('No commander found. Add a "Commander" section, a *CMDR* marker, or fill in the commander field.');
  if (total !== 100 && list.length) warnings.push(`Deck has ${total} cards including commander(s) (Commander decks are 100).`);
  if (!sawHeader && !list.length) warnings.push('No cards found in the decklist.');

  return { commanders, cards: list, total, warnings };
}
