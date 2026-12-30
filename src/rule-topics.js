// Only literal labels from this vocabulary can become Pinecone search inputs.
// Never concatenate user words, card names, transcripts or snapshots into a query.
const terms = [
  'enduring story', 'storied', 'hone', 'ward', 'deathtouch', 'trample', 'first strike',
  'double strike', 'combat damage', 'commander damage', 'commander tax', 'command zone',
  'damage assignment', 'summoning sickness', 'state-based actions', 'replacement effect',
  'triggered ability', 'activated ability', 'static ability', 'mana ability', 'priority',
  'stack', 'layers', 'legend rule', 'color identity', 'protection', 'hexproof', 'shroud',
  'lifelink', 'infect', 'toxic', 'poison counters', 'indestructible', 'regenerate',
  'stun counter', 'shield counter', 'keyword counter', 'proliferate', 'defender',
  'menace', 'flying', 'reach', 'vigilance', 'haste', 'prowess', 'annihilator', 'myriad',
  'equipment', 'equip', 'aura', 'enchant', 'crew', 'station', 'vehicle', 'changeling',
  'devoid', 'affinity', 'kicker', 'multikicker', 'overload', 'cascade', 'emerge',
  'cycling', 'landcycling', 'flashback', 'flash', 'phasing', 'mutate', 'morph',
  'persist', 'undying', 'saga', 'daybound', 'transform', 'adventure', 'suspend',
  'ninjutsu', 'battle cry', 'exalted', 'convoke', 'delve', 'storm', 'manifest',
  'megamorph', 'madness', 'dredge', 'retrace', 'populate', 'blink', 'foretell',
  'escape', 'discover', 'encore', 'unearth', 'landfall', 'exploit', 'surveil', 'scry', 'mill',
  'emblem', 'battle', 'dungeon', 'monarch', 'initiative', 'amass', 'assimilate',
];
const vocabulary = new Map(terms.map(term => [term, term]));
for (const [alias, topic] of Object.entries({
  flicker: 'blink', blinked: 'blink', blinking: 'blink', flickered: 'blink',
  milled: 'mill', milling: 'mill', mills: 'mill', scried: 'scry', scrying: 'scry',
  surveilled: 'surveil', surveilling: 'surveil', foretold: 'foretell', dredging: 'dredge',
  'face down': 'morph', 'face-down': 'morph', 'flash back': 'flashback',
  warded: 'ward', auras: 'aura', 'hone counters': 'hone', 'hone counter': 'hone',
  'stun counters': 'stun counter', 'shield counters': 'shield counter',
  'commander combat damage': 'commander damage', 'summoning sick': 'summoning sickness',
  'triggered abilities': 'triggered ability', 'activated abilities': 'activated ability',
})) vocabulary.set(alias, topic);
const pattern = new RegExp('\\b(' + [...vocabulary.keys()].sort((a, b) => b.length - a.length).join('|') + ')\\b', 'gi');

export function ruleTopics(text) {
  return [...new Set([...String(text).matchAll(pattern)].map(m => vocabulary.get(m[0].toLowerCase())))];
}

export function publicPermanents(game) {
  return [...game.s.human.battlefield, ...game.s.agent.battlefield];
}

// Prefer explicitly mentioned mechanics. Inspect public cards when a question
// concerns combat or when a tool puts something new onto the battlefield.
export async function reference(rules, game, question, entered = []) {
  if (!rules) return '';
  try {
    const number = String(question).match(/\b\d{3}\.\d+[a-z]?\b/i)?.[0];
    const topics = ruleTopics(question);
    if (/\brespond after\b|\bafter (?:it|that|the spell) resolves\b/i.test(question)) topics.push('priority');
    if (/\bmana abilities\b/i.test(question)) topics.push('mana ability');
    const combat = /\b(?:attack|attacking|block|blocking|combat|swing|damage)\b/i.test(question);
    const cards = entered.length ? entered : combat ? publicPermanents(game) : [];
    for (const c of cards) {
      const oracle = c.token ? c.tokenText : game.cards?.oracle?.(c.name);
      topics.push(...ruleTopics(oracle || ''));
      if (c.counters?.hone) topics.push('hone');
    }
    const query = number || [...new Set(topics)].slice(0, 3).join(' ');
    if (!query) return '';
    const found = await rules.search(query, 4);
    if (!found || /^(No rules matched|Empty query|The Comprehensive Rules couldn't)/.test(found)) return '';
    return `\n\n<rules_reference>\n${found}\n</rules_reference>`;
  } catch {
    // Optional advice must not prevent the player from taking a turn.
    return '';
  }
}
