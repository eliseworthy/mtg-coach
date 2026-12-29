// Learning mode: what a card's keywords and always-on abilities mean, in
// plain English, with the ones that matter in combat called out. Pure
// functions, so the tests can run them without a browser.

// Keyword abilities, explained the way you'd explain them across the table.
export const KEYWORDS = {
  flying: 'Can only be blocked by creatures with flying or reach.',
  reach: 'Can block creatures with flying.',
  deathtouch: 'Any damage it deals to a creature destroys that creature, even 1.',
  'first strike': 'Deals its combat damage first, so it can kill an attacker or blocker before that creature hits back.',
  'double strike': 'Deals combat damage twice: once first, and again with regular damage.',
  trample: 'When it attacks, damage beyond what kills its blockers goes through to the player.',
  storied: "Once you control three or more historic permanents with a storied permanent in play, you have an enduring story for the rest of the game.",
  vigilance: "Attacking doesn't tap it, so it can still block.",
  menace: "Can't be blocked except by two or more creatures.",
  lifelink: 'Damage it deals also gains its controller that much life.',
  haste: 'Can attack and use {T} abilities the turn it comes in.',
  hexproof: "Can't be the target of its opponents' spells or abilities.",
  shroud: "Can't be the target of any spells or abilities.",
  ward: "When an opponent targets it, their spell or ability is countered unless they pay the ward cost.",
  indestructible: "Damage and \"destroy\" effects don't kill it. Exile or 0 toughness still do.",
  defender: "Can't attack. It can still block.",
  flash: 'Can be cast any time you could cast an instant, even in combat.',
  protection: "Can't be blocked, targeted, dealt damage, enchanted or equipped by anything with that quality.",
  intimidate: 'Can only be blocked by artifact creatures and creatures that share a color with it.',
  fear: 'Can only be blocked by artifact creatures and black creatures.',
  skulk: "Can't be blocked by creatures with greater power.",
  shadow: 'Can block or be blocked only by creatures with shadow.',
  horsemanship: 'Can only be blocked by creatures with horsemanship.',
  infect: 'Deals damage to creatures as -1/-1 counters and to players as poison counters (10 poison loses).',
  wither: 'Deals damage to creatures as -1/-1 counters.',
  toxic: 'Combat damage it deals to a player also gives them that many poison counters (10 poison loses).',
  annihilator: 'Whenever it attacks, the defending player sacrifices that many permanents.',
  afflict: 'Whenever it becomes blocked, the defending player loses that much life.',
  bushido: 'Whenever it blocks or becomes blocked, it gets +N/+N until end of turn.',
  flanking: 'Whenever a creature without flanking blocks it, the blocker gets -1/-1 until end of turn.',
  prowess: 'Gets +1/+1 until end of turn whenever its controller casts a noncreature spell.',
  exalted: 'Whenever a creature its controller controls attacks alone, that creature gets +1/+1 until end of turn.',
  'battle cry': 'Whenever it attacks, each other attacking creature gets +1/+0 until end of turn.',
  training: 'Whenever it attacks alongside a creature with greater power, it gets a +1/+1 counter.',
  mentor: 'Whenever it attacks, it puts a +1/+1 counter on an attacking creature with less power.',
  dethrone: 'Whenever it attacks the player with the most life (or tied for most), it gets a +1/+1 counter.',
  persist: 'When it dies, if it had no -1/-1 counters, it comes back with a -1/-1 counter.',
  undying: 'When it dies, if it had no +1/+1 counters, it comes back with a +1/+1 counter.',
  crew: 'Tap creatures with total power N or more to make this Vehicle a creature until end of turn.',
  ninjutsu: "Can swap in for its controller's unblocked attacker, entering tapped and attacking.",
  changeling: "It's every creature type.",
  enchant: "It's an Aura: it attaches to the kind of thing named here.",
  equip: 'Pay the equip cost to attach this Equipment to a creature you control, any time you could cast a sorcery.',
};

// The keywords worth a tag on the board: they change who can attack or block,
// or what happens when they do.
const COMBAT = new Set([
  'flying', 'reach', 'deathtouch', 'first strike', 'double strike', 'trample', 'vigilance', 'menace', 'lifelink',
  'haste', 'hexproof', 'shroud', 'ward', 'indestructible', 'defender', 'protection', 'intimidate', 'fear', 'skulk',
  'shadow', 'horsemanship', 'infect', 'wither', 'toxic', 'annihilator', 'afflict', 'bushido', 'flanking',
]);

const LANDWALK = /^(island|swamp|forest|mountain|plains|desert|legendary land|nonbasic land)walk$/i;
const walkMeaning = (land) => `Can't be blocked while the defending player controls ${/^[aeiou]/i.test(land) ? 'an' : 'a'} ${land.replace(/^\w/, (c) => c.toUpperCase())}.`;

// Always-on text that limits attacking or blocking.
const COMBAT_STATIC = /can't (attack|block|be blocked)|must (attack|block|be blocked)|attacks each (combat|turn)|blocks each (combat|turn)|can block (an additional|any number|only)|only creatures with|can't be the target|doesn't untap|don't untap/i;
const TRIGGER = /^(when|whenever|at the beginning|at end of)\b/i;
const ABILITY_WORD_TRIGGER = /^[A-Z][\w' -]{2,30} — (when|whenever|at)\b/;
const COMBAT_WORDS = /\battack|\bblock|combat damage/i;

const clean = (t) => String(t || '').replace(/\s*\([^)]*\)/g, '').replace(/\s+/g, ' ').trim(); // drop reminder text

function isActivated(line) {
  const i = line.indexOf(':');
  if (i < 0) return false;
  const cost = line.slice(0, i);
  return !/["“]/.test(cost) && /\{|\b(tap|untap|sacrifice|discard|pay|exile|remove|return|reveal)\b/i.test(cost);
}

const isCreature = (card) => card.size != null || /creature/i.test(card.type || '');
const isSpell = (card) => /\b(instant|sorcery)\b/i.test(card.type || '');

// Keyword abilities on the card: [{ name: 'ward', label: 'Ward {2}', meaning }].
// They come from keyword lines ("Flying, vigilance", "Ward {2}"), so a
// keyword action inside a sentence ("…, scry 1.") doesn't count. Tokens list
// theirs loosely ("1/1 Spirit with flying"), so those are scanned word by word.
const parts = (line) => line.split(/,\s+|;\s+/).map((p) => p.trim().replace(/\.$/, ''));
function keywordName(part, candidates) {
  const low = part.toLowerCase();
  if (LANDWALK.test(low)) return low;
  return candidates.find((k) => low === k || low.startsWith(`${k} `)) || null;
}
function keywordsOf(card, lines) {
  const candidates = [...new Set([...(card.keywords || []).map((k) => k.toLowerCase()), ...Object.keys(KEYWORDS)])].sort((a, b) => b.length - a.length);
  const found = new Map();
  const keywordLines = new Set();
  for (const line of lines) {
    if (TRIGGER.test(line) || isActivated(line)) continue;
    const ps = parts(line);
    const names = ps.map((p) => keywordName(p, candidates));
    if (!names.every(Boolean)) continue;
    keywordLines.add(line);
    names.forEach((n, i) => found.has(n) || found.set(n, ps[i]));
  }
  for (const part of card.grantedKeywords || []) {
    const name = keywordName(part, Object.keys(KEYWORDS));
    if (name) found.set(name, part);
  }
  if (card.token || (!card.type && /^\d+\/\d+ /.test(card.oracle))) {
    const text = lines.join(' ').toLowerCase();
    for (const k of Object.keys(KEYWORDS)) if (!found.has(k) && new RegExp(`\\b${k}\\b`).test(text)) found.set(k, k);
  }
  const out = [];
  for (const [name, part] of found) {
    const walk = name.match(LANDWALK);
    const meaning = KEYWORDS[name] || (walk ? walkMeaning(walk[1]) : 'See the card text.');
    const label = (part.length <= 40 ? part : name).replace(/^\w/, (c) => c.toUpperCase());
    out.push({ name, label, meaning, combat: COMBAT.has(name) || !!walk });
  }
  return { keywords: out, keywordLines };
}

// Everything learning mode shows for one card (as it sits on the board).
export function explain(card = {}) {
  const lines = String(card.oracle || '')
    .split('\n')
    .map(clean)
    .filter((l) => l && l !== '//');
  const { keywords, keywordLines } = keywordsOf(card, lines);
  // A token's "1/1 Spirit with flying" is its whole description, not an ability.
  const isTokenLine = (l) => card.token || /^\d+\/\d+\b/.test(l);

  const always = [];
  const inCombat = [];
  const effect = [];
  for (const line of lines) {
    if (isSpell(card)) {
      effect.push(line);
      continue;
    }
    if (keywordLines.has(line) || (isTokenLine(line) && !/[.]$/.test(line))) continue;
    if (TRIGGER.test(line) || ABILITY_WORD_TRIGGER.test(line)) {
      if (COMBAT_WORDS.test(line)) inCombat.push(line);
      continue;
    }
    if (isActivated(line)) continue;
    always.push({ text: line, combat: COMBAT_STATIC.test(line) });
  }

  const now = [];
  if (card.zone === 'battlefield') {
    const ctr = Object.entries(card.counters || {})
      .map(([k, n]) => (k === 'loyalty' ? `loyalty ${n}` : n > 1 ? `${n} ${k} counters` : `a ${k} counter`))
      .join(', ');
    if (card.size) {
      const why = card.sizeFrom?.length ? ` (printed ${card.printed}; ${card.sizeFrom.join(', ')})` : ctr ? ` (with ${ctr})` : '';
      now.push(`Power/toughness right now: ${card.size}${why}.`);
      if (ctr && card.sizeFrom?.length) now.push(`Counters: ${ctr}.`);
    } else if (ctr) now.push(`Counters: ${ctr}.`);
    if (card.tapped) now.push(isCreature(card) ? "Tapped: it can't attack or block until it untaps." : 'Tapped: its {T} abilities are used until it untaps.');
    if (card.sick) now.push("Arrived this turn: it can't attack or use {T} abilities yet, but it can block.");
    if (card.note) now.push(`Note: ${card.note}.`);
  }
  return { now, keywords, always, inCombat, effect, spell: isSpell(card) };
}

// Short combat tags for a creature's chip on the board: "Flying", "Ward {2}",
// "Can't block"…
export function combatTags(card = {}) {
  if (!isCreature(card)) return [];
  const { keywords, always } = explain({ ...card, zone: null });
  const tags = keywords.filter((k) => k.combat).map((k) => k.label);
  // Only lines about this card itself ("Ulalek can't block."), not ones that
  // affect other creatures ("Creatures your opponents control can't block.").
  const full = String(card.name || '').toLowerCase();
  const short = full.split(',')[0];
  const aboutItself = (t) => {
    const low = t.toLowerCase();
    return ['this creature', full, short].some(name => name && low.startsWith(`${name} `));
  };
  for (const a of always) {
    if (!aboutItself(a.text)) continue;
    if (/can't block/i.test(a.text)) tags.push("Can't block");
    if (/can't attack/i.test(a.text)) tags.push("Can't attack");
    if (/can't be blocked\.?$/i.test(a.text)) tags.push("Can't be blocked");
    else if (/can't be blocked/i.test(a.text)) tags.push('Hard to block');
    if (/attacks each (combat|turn)/i.test(a.text)) tags.push('Must attack');
  }
  return [...new Set(tags)];
}
