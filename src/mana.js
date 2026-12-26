// Mana for paper cards: what each permanent can tap for (read from its Oracle
// text), and which ones to tap to pay a cost. The cards are on a real table,
// so this is a guess. It makes the obvious choice: basics for colored mana,
// colorless sources for generic, and creatures, sacrifices and mana with
// strings attached ("Spend this mana only…") last.

const WUBRG = ['W', 'U', 'B', 'R', 'G'];
const NUM = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7 };
const BASICS = { plains: 'W', island: 'U', swamp: 'B', mountain: 'R', forest: 'G' };

// "{2}{W}{W/U}" → { generic: 2, x: 0, pips: [{ colors: ['W'] }, { colors: ['W', 'U'] }] }
export function parseCost(text) {
  const cost = { generic: 0, x: 0, pips: [] };
  for (const [, raw] of String(text || '').matchAll(/\{([^}]+)\}/g)) {
    const s = raw.toUpperCase();
    if (/^\d+$/.test(s)) cost.generic += Number(s);
    else if (s === 'X' || s === 'Y' || s === 'Z') cost.x += 1;
    else if (s === 'S') cost.generic += 1; // snow: close enough
    else {
      const parts = s.split('/');
      const colors = parts.filter((p) => WUBRG.includes(p) || p === 'C');
      if (!colors.length) {
        cost.generic += 1;
        continue;
      }
      const pip = { colors };
      if (parts.includes('P')) pip.phyrexian = true; // or 2 life
      const n = parts.find((p) => /^\d+$/.test(p));
      if (n) pip.twobrid = Number(n); // {2/W}: or 2 generic
      cost.pips.push(pip);
    }
  }
  return cost;
}

const pipText = (p) => `{${p.twobrid ? `${p.twobrid}/` : ''}${p.colors.join('/')}${p.phyrexian ? '/P' : ''}}`;

export function costText({ generic = 0, x = 0, pips = [] }) {
  const s = `${'{X}'.repeat(x)}${generic ? `{${generic}}` : ''}${pips.map(pipText).join('')}`;
  return s || '{0}';
}

// Hybrid symbols contribute their largest alternative, regardless of payment.
export const manaValue = (cost) => cost.pips.reduce((sum, pip) => sum + (pip.twobrid || 1), cost.generic);

// ---------- what a permanent can tap for ----------

// The "Add …" part of a mana ability → alternatives, each a list of units
// (one unit = one mana, listed as the colors it could be).
function addClause(clause, ctx, card) {
  const c = clause.trim();
  const counters = card.counters?.charge;
  let m = c.match(/^(one|two|three|four|five) mana of any (?:one )?color in your commander's color identity/i);
  if (m) {
    const id = ctx.identity || WUBRG;
    return id.length ? [{ units: Array.from({ length: NUM[m[1].toLowerCase()] }, () => [...id]) }] : [];
  }
  m = c.match(/^(one|two|three|four|five) mana of any (?:one )?(color|type)(.*)/i);
  if (m) {
    let colors = m[2].toLowerCase() === 'type' ? [...WUBRG, 'C'] : [...WUBRG];
    let caveat;
    if (/opponent controls could produce/i.test(m[3])) {
      const theirs = ctx.opponentColors?.() || [];
      if (theirs.length) colors = theirs;
      else caveat = "can only make colors the opponent's lands could make";
    } else if (/land you control could produce/i.test(m[3])) {
      caveat = 'can only make what your other lands could make';
    }
    return [{ units: Array.from({ length: NUM[m[1].toLowerCase()] }, () => [...colors]), caveat }];
  }
  m = c.match(/^(one|two|three|four|five) mana in any combination of (?:colors|\{.+)/i);
  if (m) return [{ units: Array.from({ length: NUM[m[1].toLowerCase()] }, () => [...WUBRG]) }];
  m = c.match(/^one mana of that color for each charge counter/i);
  if (m) return counters ? [{ units: Array.from({ length: counters }, () => [...WUBRG]) }] : [];
  const forEach = /\bfor each\b|\bequal to\b|\ban amount of\b/i.test(c);
  const head = c.split(/\bfor each\b|\bequal to\b/i)[0];
  const alts = head
    .split(/,? or |, /)
    .map((part) => [...part.matchAll(/\{([WUBRGC])\}/g)].map((x) => x[1]))
    .filter((a) => a.length);
  if (!alts.length) return [];
  if (forEach) {
    // "{C} for each charge counter" (Everflowing Chalice) is countable; the rest vary.
    if (/charge counter/i.test(c) && counters) return [{ units: Array.from({ length: counters }, () => [...alts[0]]) }];
    return [{ units: [alts[0]], caveat: 'makes a varying amount' }];
  }
  if (alts.every((a) => a.length === 1)) return [{ units: [alts.map((a) => a[0])] }];
  return alts.map((a) => ({ units: a.map((col) => [col]) }));
}

// The cost side of "{1}, {T}, Pay 1 life: Add …".
function abilityCost(text) {
  const out = { tap: false, input: 0, sacrifice: false, pain: false, caveat: null, ok: true };
  for (const part of text.split(/,\s*/)) {
    const p = part.trim();
    if (/^\{T\}$/i.test(p)) out.tap = true;
    else if (/^(\{[^}]+\})+$/.test(p)) out.input += manaValue(parseCost(p));
    else if (/^pay \d+ life$/i.test(p)) out.pain = true;
    else if (/^sacrifice (this|it\b|~)|^sacrifice [A-Z]/i.test(p) && !/sacrifice an? /i.test(p)) out.sacrifice = true;
    else if (/^remove an? .*counter/i.test(p)) out.caveat = 'needs a counter removed';
    else out.ok = false; // tap another creature, discard… not worth guessing
  }
  return out;
}

const COLORLESS_TOKENS = { 'eldrazi spawn': ['C'], 'eldrazi scion': ['C'] };

// Every way `card` (a permanent) can make mana:
// [{ units: [['W'], ['C']], sacrifice, pain, caveat, label }]
export function manaOptions(card, ctx = {}) {
  const name = String(card.name || '');
  const key = name.toLowerCase().replace(/^snow-covered /, '');
  if (card.token) {
    const t = card.tokenText || '';
    if (/^(treasure|gold)( tokens?)?$/i.test(name) || /sacrifice this (?:token|artifact): add one mana of any color/i.test(t)) return [{ units: [[...WUBRG]], sacrifice: true, tap: /^treasure/i.test(name) || /\{T\}, sacrifice/i.test(t) }];
    if (COLORLESS_TOKENS[key]) return [{ units: [COLORLESS_TOKENS[key]], sacrifice: true, tap: false }];
    if (BASICS[key]) return [{ units: [[BASICS[key]]], tap: true }];
    if (!t) return [];
  }
  const db = ctx.cards?.get?.(name);
  const text = card.token ? card.tokenText || '' : ctx.cards?.oracle?.(name) || '';
  if (!db && !card.token) {
    if (BASICS[key]) return [{ units: [[BASICS[key]]], tap: true }];
    if (key === 'wastes') return [{ units: [['C']], tap: true }];
    return null; // we don't know this card
  }
  const options = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/^\(|\)$/g, '').trim();
    const m = line.match(/^(.+?): (?:Choose a color\. )?Add (.+?)\.(.*)$/);
    if (!m) continue;
    const cost = abilityCost(m[1]);
    if (!cost.ok || (!cost.tap && !cost.sacrifice)) continue;
    const rest = m[3] || '';
    let caveat = cost.caveat;
    if (/spend this mana only/i.test(rest)) caveat = 'its mana can only be spent on certain things';
    else if (/activate only if/i.test(rest)) caveat = 'only works under a condition';
    const pain = cost.pain || /deals \d+ damage to you/i.test(rest);
    for (const alt of addClause(m[2], ctx, card)) {
      let units = alt.units;
      if (cost.input) {
        // A filter ("{1}, {T}: Add {W}{U}", Signets) nets one mana of either color.
        const net = units.length - cost.input;
        if (net <= 0) continue; // "{5}, {T}: Add five mana" nets nothing
        const colors = [...new Set(units.flat())];
        units = Array.from({ length: net }, () => [...colors]);
      }
      options.push({ units, tap: cost.tap, sacrifice: cost.sacrifice, pain, caveat: caveat || alt.caveat || null });
    }
  }
  const typeLine = (db?.type_line || '').toLowerCase().split('//')[0];
  if (!options.length && typeLine.includes('land')) {
    // Basic land types give "{T}: Add {G}" even without reminder text.
    const subtypes = typeLine.split('—')[1] || '';
    const colors = Object.entries(BASICS).filter(([t]) => subtypes.includes(t)).map(([, c]) => c);
    if (colors.length) options.push({ units: [colors], tap: true });
  }
  return options;
}

// ---------- paying ----------

// Max matching of colored pips to mana units (Kuhn's algorithm). Used to
// explain a shortfall.
function match(pips, units) {
  const owner = new Array(units.length).fill(-1);
  const can = (p, u) => pips[p].some((c) => units[u].includes(c));
  const tryPip = (p, seen) => {
    for (let u = 0; u < units.length; u++) {
      if (seen[u] || !can(p, u)) continue;
      seen[u] = true;
      if (owner[u] < 0 || tryPip(owner[u], seen)) {
        owner[u] = p;
        return true;
      }
    }
    return false;
  };
  let matched = 0;
  for (let p = 0; p < pips.length; p++) if (tryPip(p, new Array(units.length).fill(false))) matched++;
  return { matched, owner };
}

function optionScore(opt, src) {
  const colors = new Set(opt.units.flat().filter((c) => c !== 'C')).size;
  // A rock that doesn't untap (Mana Vault, Grim Monolith) is nearly as costly as a sacrifice.
  return 1 + colors * 10 + (src.creature ? 25 : 0) + (src.stays ? 150 : 0) + (opt.sacrifice ? 200 : 0) + (opt.caveat ? 60 : 0) + (opt.pain ? 4 : 0);
}
const WASTE = 12; // mana left floating is worth avoiding about as much as tapping a land

// The cheapest way to pay `need` = { pips: [['W'], ['W','U']…], generic }
// from `sources` = [{ id, name, options, creature }]. Two steps: pick a
// source for each colored pip (a small branch-and-bound), then cover the
// generic part exactly with the sources left (a knapsack over mana counts).
function search(need, sources) {
  const list = sources
    .map((s) => ({ ...s, scored: s.options.map((o) => ({ ...o, score: optionScore(o, s) })).sort((a, b) => a.score - b.score) }))
    .filter((s) => s.scored.length);
  const sig = list.map((s) => JSON.stringify([s.scored.map((o) => [o.units, o.score]), !!s.creature]));
  const firstOf = list.map((_, i) => sig.indexOf(sig[i]));
  const pays = (unit, pip) => pip.some((c) => unit.includes(c));
  const pips = need.pips
    .map((colors, index) => ({ colors, index, ways: list.filter((s) => s.scored.some((o) => o.units.some((u) => pays(u, colors)))).length }))
    .sort((a, b) => a.ways - b.ways);
  const used = new Map(); // source index → { option, paid: Map(unit index → pip index) }
  let best = null;
  let nodes = 0;

  // Generic: the cheapest set of unused sources making at least `g` mana.
  const generic = (g) => {
    const free = list.map((_, i) => i).filter((i) => !used.has(i));
    const dp = [new Array(g + 1).fill(Infinity)];
    dp[0][0] = 0;
    const how = [];
    free.forEach((i, step) => {
      const prev = dp[step];
      const next = [...prev];
      const pick = new Array(g + 1).fill(null);
      for (let k = 0; k <= g; k++) {
        if (prev[k] === Infinity) continue;
        list[i].scored.forEach((o, oi) => {
          const got = k + o.units.length;
          const to = Math.min(g, got);
          const cost = prev[k] + o.score + Math.max(0, got - g) * WASTE;
          if (cost < next[to]) {
            next[to] = cost;
            pick[to] = { from: k, oi };
          }
        });
      }
      dp.push(next);
      how.push(pick);
    });
    const cost = dp[free.length][g];
    if (cost === Infinity) return null;
    const picks = [];
    for (let step = free.length - 1, k = g; step >= 0 && k > 0; step--) {
      const p = how[step][k];
      if (p && dp[step + 1][k] !== dp[step][k]) {
        picks.push({ i: free[step], oi: p.oi });
        k = p.from;
      }
    }
    return { cost, picks };
  };

  const assign = (p, score) => {
    if (++nodes > 20000 || (best && score >= best.score)) return;
    if (p === pips.length) {
      let spare = 0;
      for (const [i, u] of used) spare += list[i].scored[u.oi].units.length - u.paid.size;
      const g = Math.max(0, need.generic - spare);
      const rest = generic(g);
      if (!rest) return;
      const total = score + rest.cost + Math.max(0, spare - need.generic) * WASTE;
      if (!best || total < best.score) best = { score: total, used: [...used].map(([i, u]) => ({ i, oi: u.oi, paid: new Map(u.paid) })), rest: rest.picks };
      return;
    }
    const pip = pips[p];
    // A spare mana from a source already tapped (the other half of Sol Ring).
    for (const [i, u] of used) {
      const units = list[i].scored[u.oi].units;
      const k = units.findIndex((unit, j) => !u.paid.has(j) && pays(unit, pip.colors));
      if (k < 0) continue;
      u.paid.set(k, pip.index);
      assign(p + 1, score);
      u.paid.delete(k);
    }
    // Or tap a new source (only the first unused one of identical sources).
    const tried = new Set();
    for (let i = 0; i < list.length; i++) {
      if (used.has(i) || tried.has(firstOf[i])) continue;
      tried.add(firstOf[i]);
      list[i].scored.forEach((o, oi) => {
        const k = o.units.findIndex((unit) => pays(unit, pip.colors));
        if (k < 0) return;
        used.set(i, { oi, paid: new Map([[k, pip.index]]) });
        assign(p + 1, score + o.score);
        used.delete(i);
      });
    }
  };
  assign(0, 0);
  if (!best) return null;
  return [
    ...best.used.map((u) => ({ source: list[u.i], option: list[u.i].scored[u.oi], paid: u.paid })),
    ...best.rest.map((r) => ({ source: list[r.i], option: list[r.i].scored[r.oi], paid: new Map() })),
  ];
}

// Which sources to tap for `cost` (from parseCost). Returns
//   { ok: true, taps: [{ id, name, mana: '{W}', sacrifice, pain, caveat }], floating, life }
//   { ok: false, reason }  when the untapped sources can't pay.
export function planPayment(cost, sources, { x = 0, tax = 0 } = {}) {
  const generic = cost.generic + cost.x * x + tax;
  const flexible = cost.pips.map((p, i) => (p.phyrexian || p.twobrid ? i : -1)).filter((i) => i >= 0);
  // Try paying everything with mana; then let Phyrexian pips cost life and
  // {2/W} pips cost generic, one at a time, until it works.
  for (let relax = 0; relax <= flexible.length; relax++) {
    const dropped = new Set(flexible.slice(0, relax));
    const pips = cost.pips.filter((_, i) => !dropped.has(i));
    const extra = [...dropped].reduce((n, i) => n + (cost.pips[i].twobrid || 0), 0);
    const life = [...dropped].filter((i) => cost.pips[i].phyrexian).length * 2;
    const need = { pips: pips.map((p) => p.colors), generic: generic + extra };
    if (!need.pips.length && !need.generic) return { ok: true, taps: [], floating: 0, life };
    const picks = search(need, sources);
    if (!picks) continue;
    picks.sort((a, b) => sources.findIndex((s) => s.id === a.source.id) - sources.findIndex((s) => s.id === b.source.id));
    // What each tapped source made, for the log: the pip it paid, or for
    // generic its own kind of mana (Sol Ring → {C}{C}).
    let genericLeft = need.generic;
    let floating = 0;
    const taps = picks.map((p) => {
      const syms = [];
      p.option.units.forEach((unit, k) => {
        if (p.paid.has(k)) syms.push(`{${need.pips[p.paid.get(k)].find((c) => unit.includes(c))}}`);
        else if (genericLeft > 0) {
          genericLeft--;
          syms.push(`{${unit.includes('C') ? 'C' : unit[0]}}`);
        } else floating++;
      });
      return { id: p.source.id, name: p.source.name, mana: syms.join(''), sacrifice: !!p.option.sacrifice, pain: !!p.option.pain, caveat: p.option.caveat };
    });
    return { ok: true, taps, floating, life };
  }
  return { ok: false, ...shortfall(cost, sources, generic) };
}

// Why it can't be paid, in words: too little mana, or not the right colors.
function shortfall(cost, sources, generic) {
  const usable = sources.filter((s) => s.options.length);
  const most = usable.reduce((n, s) => n + Math.max(...s.options.map((o) => o.units.length)), 0);
  const needed = cost.pips.length + generic;
  if (most < needed) return { reason: `that's ${needed} mana and they have ${most} untapped`, needed, available: most };
  const anyUnit = usable.map((s) => [...new Set(s.options.flatMap((o) => o.units.flat()))]);
  const pips = cost.pips.map((p) => p.colors);
  const m = match(pips, anyUnit);
  const unpaid = pips.filter((_, p) => !m.owner.includes(p)).map((c) => `{${c.join('/')}}`);
  return { reason: `they're short on colored mana: nothing untapped is left to make ${unpaid.join('') || 'the colors it needs'}`, needed, available: most, missing: unpaid };
}

// "Plains {W}, Sol Ring {C}{C}" — how a source reads in a list of what's untapped.
export function sourceSummary(src) {
  const opts = src.options
    .map((o) => o.units.map((u) => (u.length === 5 ? '{any}' : u.length > 1 ? `{${u.join('/')}}` : `{${u[0]}}`)).join(''))
    .filter((v, i, a) => a.indexOf(v) === i);
  return `${src.name} ${opts.join(' or ')}`;
}
