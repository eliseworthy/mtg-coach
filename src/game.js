// The game engine. It is the source of truth for the AGENT's cards (library,
// hand, battlefield, ...) so the model can't "forget" its hand or draw a card
// it doesn't have. The PLAYER's side is paper cards on the table; the engine
// only keeps what the player has reported, so the agent can reason about it.
//
// Library order: index 0 is the top card.
import { randomInt, randomUUID } from 'node:crypto';

export function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

const PUBLIC_ZONES = ['hand', 'battlefield', 'graveyard', 'exile', 'command'];
const ALL_ZONES = [...PUBLIC_ZONES, 'library'];
const SIDE_NAME = { agent: 'your', human: "the player's" };

function emptySide(extra = {}) {
  return {
    life: 40,
    library: [],
    hand: [],
    battlefield: [],
    graveyard: [],
    exile: [],
    command: [],
    commanderCasts: {},
    commanderDamageTaken: {},
    ...extra,
  };
}

export class Game {
  constructor(state, cards) {
    this.s = state;
    this.cards = cards;
  }

  static create({ agentDeck, humanDeck, playerName, coaching, persona, firstPlayer, agentDeckName, humanDeckName }, cards) {
    const s = {
      id: `${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 6)}`,
      createdAt: new Date().toISOString(),
      playerName: playerName || 'Player',
      coaching: coaching || 'light',
      persona: persona || 'friendly',
      firstPlayer: firstPlayer || 'human',
      turn: 0,
      active: null,
      nextId: 0,
      mulligans: 0,
      bottomOwed: 0,
      landPlayed: false,
      over: false,
      winner: null,
      summary: null,
      agent: emptySide({ deckName: agentDeckName || agentDeck.commanders.join(' & ') }),
      human: emptySide({ deckName: humanDeckName || humanDeck?.commanders?.join(' & ') || '', handCount: 7, privateHand: [] }),
      agentDeckList: agentDeck.cards.map((c) => (c.count > 1 ? `${c.count} ${c.name}` : c.name)),
      humanDeckList: (humanDeck?.cards || []).map((c) => (c.count > 1 ? `${c.count} ${c.name}` : c.name)),
      log: [],
      transcript: [],
      messages: [],
    };
    const g = new Game(s, cards);
    for (const { name, count } of agentDeck.cards) for (let i = 0; i < count; i++) s.agent.library.push(g.mk(name));
    s.agent.command = agentDeck.commanders.map((n) => g.mk(n, 'c', { commander: true }));
    s.human.command = (humanDeck?.commanders || []).map((n) => g.mk(n, 'p', { commander: true }));
    shuffle(s.agent.library);
    g.drawCards(7, { quiet: true });
    if (s.firstPlayer === 'human') {
      s.turn = 1;
      s.active = 'human';
    }
    return g;
  }

  // ---------- helpers ----------
  mk(name, prefix = 'c', extra = {}) {
    return { id: `${prefix}${++this.s.nextId}`, name, ...extra };
  }

  // The agent's most recent public play, shown big in the UI's card viewer.
  spotlight(card, verb) {
    if (!card || card.token) return;
    this.s.spotlight = { id: card.id, name: card.name, verb, turn: this.s.turn, seq: (this.s.spotlight?.seq || 0) + 1 };
  }

  log(who, text) {
    this.s.log.push({ turn: this.s.turn, who, text });
    if (this.s.log.length > 500) this.s.log.shift();
    return text;
  }

  side(who) {
    if (who === 'player' || who === 'human' || who === 'opponent') return 'human';
    return 'agent';
  }

  indexOf(arr, ref) {
    if (ref === undefined || ref === null || ref === '') return -1;
    const r = String(ref).trim().toLowerCase();
    let i = arr.findIndex((c) => c.id.toLowerCase() === r);
    if (i >= 0) return i;
    i = arr.findIndex((c) => c.name.toLowerCase() === r);
    if (i >= 0) return i;
    return arr.findIndex((c) => c.name.toLowerCase().startsWith(r));
  }

  // Where is this card? Never searches the library unless asked to, so the
  // model can't accidentally pull cards out of it.
  locate(side, ref, zones = PUBLIC_ZONES) {
    for (const z of zones) if (this.indexOf(this.s[side][z], ref) >= 0) return z;
    return null;
  }

  describeZone(side, zone) {
    const arr = this.s[side][zone];
    if (!arr.length) return '(empty)';
    return arr.slice(0, 60).map((c) => `${c.id} ${c.name}`).join(', ');
  }

  take(side, zone, ref) {
    if (!ALL_ZONES.includes(zone)) throw new Error(`Unknown zone "${zone}". Zones: ${ALL_ZONES.join(', ')}`);
    const arr = this.s[side][zone];
    const i = this.indexOf(arr, ref);
    if (i < 0) throw new Error(`No card "${ref}" in ${SIDE_NAME[side]} ${zone}. It has: ${this.describeZone(side, zone)}`);
    return arr.splice(i, 1)[0];
  }

  // Put a card into a zone. Returns a note if something special happened.
  place(side, zone, card, { position = 'top', tapped = false } = {}) {
    const c = { ...card };
    if (c.token && zone !== 'battlefield') return `${c.name} (token) left the battlefield and ceased to exist.`;
    // A card controlled by one player but owned by the other goes back to its
    // owner's graveyard/exile/hand/library when it leaves the battlefield.
    if (c.owner && zone !== 'battlefield' && c.owner !== side) {
      side = c.owner;
      delete c.owner;
    }
    if (c.commander && ['graveyard', 'exile', 'hand', 'library'].includes(zone)) {
      zone = 'command'; // owner always chooses the command zone
    }
    if (zone === 'battlefield') {
      c.tapped = !!tapped;
      c.enteredTurn = this.s.turn;
    } else {
      delete c.tapped;
      delete c.enteredTurn;
      delete c.note;
    }
    const arr = this.s[side][zone];
    if (zone === 'library' && position === 'top') arr.unshift(c);
    else arr.push(c);
    return zone === 'command' && card.commander ? `${c.name} went to the command zone.` : '';
  }

  isCreature(nameOrCard) {
    if (typeof nameOrCard === 'object') {
      const c = nameOrCard;
      if (c.token) return /\d+\/\d+|creature/i.test(c.tokenText || '');
      if (/creature/i.test(c.note || '')) return true;
      return this.cards?.isType(c.name, 'creature') === true;
    }
    return this.cards?.isType(nameOrCard, 'creature') === true;
  }

  isSick(card) {
    const text = card.token ? card.tokenText || '' : this.cards?.text(card.name) || '';
    return card.enteredTurn === this.s.turn && this.isCreature(card) && !/haste/i.test(`${text} ${card.note || ''}`);
  }

  commanderTax(side, name) {
    return 2 * (this.s[side].commanderCasts[name] || 0);
  }

  // ---------- agent actions ----------
  drawCards(n = 1, { quiet = false } = {}) {
    const a = this.s.agent;
    const drawn = [];
    for (let i = 0; i < n; i++) {
      if (!a.library.length) {
        this.log('agent', 'tried to draw from an empty library');
        return `Library is empty — you lose the game the next time state-based actions are checked. Drew: ${drawn.join(', ') || 'nothing'}`;
      }
      const c = a.library.shift();
      a.hand.push(c);
      drawn.push(`${c.id} ${c.name}`);
    }
    if (!quiet) this.log('agent', `drew ${n} card${n === 1 ? '' : 's'}`);
    return `Drew: ${drawn.join(', ')}`;
  }

  mulligan() {
    const a = this.s.agent;
    if (this.s.turn > 1 || (this.s.turn === 1 && this.s.active === 'agent' && this.s.landPlayed)) throw new Error('Too late to mulligan.');
    a.library.push(...a.hand.splice(0));
    shuffle(a.library);
    this.drawCards(7, { quiet: true });
    this.s.mulligans += 1;
    this.s.bottomOwed = Math.max(0, this.s.mulligans - 1); // first mulligan is free in Commander
    this.log('agent', `took a mulligan (#${this.s.mulligans})`);
    const hand = a.hand.map((c) => `${c.id} ${c.name}`).join(', ');
    return `New 7: ${hand}.${this.s.bottomOwed ? ` Put ${this.s.bottomOwed} card(s) on the bottom with put_on_bottom.` : ' First mulligan is free — nothing to put on the bottom.'}`;
  }

  putOnBottom(refs = []) {
    const moved = refs.map((r) => this.take('agent', 'hand', r));
    for (const c of moved) this.place('agent', 'library', c, { position: 'bottom' });
    this.s.bottomOwed = Math.max(0, this.s.bottomOwed - moved.length);
    this.log('agent', `put ${moved.length} card(s) on the bottom`);
    return `Put on bottom: ${moved.map((c) => c.name).join(', ')}. Hand is now ${this.s.agent.hand.length} cards.`;
  }

  startTurn({ skipDraw = false } = {}) {
    if (this.s.active === 'agent' && this.s.turn > 0) throw new Error(`It's already your turn (turn ${this.s.turn}).`);
    this.s.turn += 1;
    this.s.active = 'agent';
    this.s.landPlayed = false;
    let untapped = 0;
    for (const c of this.s.agent.battlefield) {
      if (c.tapped) untapped++;
      c.tapped = false;
    }
    this.log('agent', `began turn ${this.s.turn}`);
    const firstTurn = this.s.turn === 1;
    const draw = skipDraw || firstTurn ? (firstTurn ? 'No draw on the first turn of the game.' : 'Skipped draw.') : this.drawCards(1);
    return `Turn ${this.s.turn} (your turn). Untapped ${untapped} permanent(s). ${draw}`;
  }

  endTurn() {
    if (this.s.active !== 'agent') throw new Error("It isn't your turn.");
    this.s.turn += 1;
    this.s.active = 'human';
    for (const c of this.s.human.battlefield) c.tapped = false; // they untap their paper cards
    this.log('agent', 'passed the turn');
    return `${this.s.playerName}'s turn (turn ${this.s.turn}). Their recorded permanents were untapped.`;
  }

  playLand(ref, { tapped = false, extra = false } = {}) {
    if (this.s.active !== 'agent') throw new Error("You can only play lands on your own turn.");
    if (this.s.landPlayed && !extra) throw new Error('You already played a land this turn. Pass extra=true only if a card lets you play an additional land.');
    const i = this.indexOf(this.s.agent.hand, ref);
    if (i >= 0 && this.cards?.isType(this.s.agent.hand[i].name, 'land') === false) throw new Error(`${this.s.agent.hand[i].name} isn't a land.`);
    const c = this.take('agent', 'hand', ref);
    this.place('agent', 'battlefield', c, { tapped });
    this.s.landPlayed = true;
    this.spotlight(c, 'played');
    return this.log('agent', `played ${c.name} (${c.id})${tapped ? ', tapped' : ''}`);
  }

  tapSources(refs = []) {
    const notes = [];
    for (const r of refs) {
      const i = this.indexOf(this.s.agent.battlefield, r);
      if (i < 0) throw new Error(`Can't tap "${r}": not on your battlefield. Battlefield: ${this.describeZone('agent', 'battlefield')}`);
      const c = this.s.agent.battlefield[i];
      if (c.tapped) notes.push(`${c.name} was already tapped`);
      c.tapped = true;
    }
    return notes;
  }

  castSpell(ref, { from, tap = [], resolvesTo, targets, note } = {}) {
    const a = this.s.agent;
    from = from || this.locate('agent', ref, ['hand', 'command', 'graveyard', 'exile']);
    if (!from) throw new Error(`Can't find "${ref}" to cast. Hand: ${this.describeZone('agent', 'hand')}`);
    const warnings = this.tapSources(tap);
    const card = this.take('agent', from, ref);
    let tax = '';
    if (from === 'command') {
      const paid = this.commanderTax('agent', card.name);
      a.commanderCasts[card.name] = (a.commanderCasts[card.name] || 0) + 1;
      tax = paid ? ` (paid ${paid} commander tax)` : '';
    }
    const isPermanent = this.cards?.isType(card.name, 'instant') === false && this.cards?.isType(card.name, 'sorcery') === false;
    const dest = resolvesTo || (isPermanent ? 'battlefield' : 'graveyard');
    const extra = this.place('agent', dest === 'countered' ? 'graveyard' : dest, card);
    this.spotlight(card, 'cast');
    const t = targets ? ` targeting ${targets}` : '';
    const msg = this.log('agent', `cast ${card.name}${tax}${t}${dest === 'countered' ? ' — it was countered' : ''}${note ? ` (${note})` : ''}`);
    return [msg, `→ ${dest}${dest === 'battlefield' ? ` as ${card.id}` : ''}.`, extra, warnings.join('; ')].filter(Boolean).join(' ');
  }

  activate(ref, { tapSelf = false, tap = [], description = '' } = {}) {
    const zone = this.locate('agent', ref, ['battlefield', 'hand', 'graveyard', 'command', 'exile']);
    if (!zone) throw new Error(`Can't find "${ref}". Battlefield: ${this.describeZone('agent', 'battlefield')}`);
    const card = this.s.agent[zone][this.indexOf(this.s.agent[zone], ref)];
    if (tapSelf) {
      if (zone !== 'battlefield') throw new Error(`${card.name} isn't on the battlefield, so it can't tap.`);
      if (card.tapped) throw new Error(`${card.name} is already tapped.`);
      if (this.isSick(card)) throw new Error(`${card.name} is summoning sick and can't use {T} abilities.`);
      card.tapped = true;
    }
    const warnings = this.tapSources(tap);
    if (zone === 'battlefield' || zone === 'graveyard' || zone === 'command') this.spotlight(card, 'activated');
    return [this.log('agent', `activated ${card.name}${description ? `: ${description}` : ''}`), warnings.join('; ')].filter(Boolean).join(' ');
  }

  moveCard(ref, to, { from, position = 'top', tapped = false, side = 'agent' } = {}) {
    side = this.side(side);
    from = from || this.locate(side, ref);
    if (!from) throw new Error(`Can't find "${ref}" in ${SIDE_NAME[side]} public zones. To move a card out of the library, pass from="library".`);
    const card = this.take(side, from, ref);
    const extra = this.place(side, to, card, { position, tapped });
    if (side === 'agent' && to === 'battlefield' && from !== 'battlefield') this.spotlight(card, 'put onto the battlefield');
    const where = to === 'library' ? `${position} of library` : to;
    return [this.log(side === 'agent' ? 'agent' : 'player', `${card.name} moved ${from} → ${where}`), extra].filter(Boolean).join(' ');
  }

  setTapped(refs = [], tapped = true, side = 'agent') {
    side = this.side(side);
    const names = refs.map((r) => {
      const arr = this.s[side].battlefield;
      const i = this.indexOf(arr, r);
      if (i < 0) throw new Error(`"${r}" isn't on ${SIDE_NAME[side]} battlefield.`);
      arr[i].tapped = tapped;
      return arr[i].name;
    });
    return `${tapped ? 'Tapped' : 'Untapped'}: ${names.join(', ')}`;
  }

  attack(attackers = [], { target = 'player' } = {}) {
    if (this.s.active !== 'agent') throw new Error('You can only attack on your turn.');
    const names = attackers.map((r) => {
      const arr = this.s.agent.battlefield;
      const i = this.indexOf(arr, r);
      if (i < 0) throw new Error(`"${r}" isn't on your battlefield.`);
      const c = arr[i];
      if (!c.token && !this.isCreature(c) && this.cards?.isType(c.name, 'creature') === false) throw new Error(`${c.name} isn't a creature (if it's animated, say so with set_card_note first, e.g. "animated: 3/3 creature").`);
      if (c.tapped) throw new Error(`${c.name} is tapped and can't attack.`);
      if (this.isSick(c)) throw new Error(`${c.name} came in this turn and doesn't have haste.`);
      if (!/vigilance/i.test(this.cards?.text(c.name) || '') && !/vigilance/i.test(c.note || '')) c.tapped = true;
      return `${c.name} (${c.id})`;
    });
    return this.log('agent', `attacked ${target} with ${names.join(', ')}`) + ' Now ask the player how they block, and wait for the answer before assigning damage.';
  }

  setNote(ref, note, side = 'agent') {
    side = this.side(side);
    const arr = this.s[side].battlefield;
    const i = this.indexOf(arr, ref);
    if (i < 0) throw new Error(`"${ref}" isn't on ${SIDE_NAME[side]} battlefield.`);
    arr[i].note = note || undefined;
    return `${arr[i].name}: ${note || '(note cleared)'}`;
  }

  createTokens({ name, text = '', power, toughness, count = 1, tapped = false }) {
    const made = [];
    for (let i = 0; i < Math.max(1, Math.min(count, 50)); i++) {
      const pt = power !== undefined ? `${power}/${toughness}` : '';
      const t = this.mk(name, 't', { token: true, tokenText: [pt, text].filter(Boolean).join(' ') });
      this.place('agent', 'battlefield', t, { tapped });
      made.push(t.id);
    }
    return this.log('agent', `created ${made.length} ${name} token(s): ${made.join(', ')}`);
  }

  searchLibrary(name, to = 'hand', { tapped = false } = {}) {
    const lib = this.s.agent.library;
    const i = this.indexOf(lib, name);
    if (i < 0) {
      shuffle(lib);
      return `No "${name}" left in your library (searched and shuffled).`;
    }
    const [card] = lib.splice(i, 1);
    this.place('agent', to, card, { tapped });
    if (to === 'battlefield') this.spotlight(card, 'put onto the battlefield');
    shuffle(lib);
    const shown = to === 'hand' ? card.name : `${card.name} (${card.id})`;
    return this.log('agent', `searched library for ${to === 'battlefield' ? shown : 'a card'} → ${to}, then shuffled`) + (to === 'hand' ? ` [private: it was ${card.id} ${card.name}]` : '');
  }

  lookAtTop(count = 1) {
    const top = this.s.agent.library.slice(0, Math.max(1, Math.min(count, 20)));
    return `Top ${top.length} (first = top): ${top.map((c) => `${c.id} ${c.name}${this.cards?.text(c.name) ? ` [${this.cards.text(c.name, 120)}]` : ''}`).join(' | ')}. Use arrange_top to keep, bottom, bin, or take them.`;
  }

  arrangeTop({ top = [], bottom = [], graveyard = [], hand = [], exile = [] }) {
    const takeLib = (r) => this.take('agent', 'library', r);
    const t = top.map(takeLib);
    const b = bottom.map(takeLib);
    const g = graveyard.map(takeLib);
    const h = hand.map(takeLib);
    const e = exile.map(takeLib);
    for (const c of [...t].reverse()) this.place('agent', 'library', c, { position: 'top' });
    for (const c of b) this.place('agent', 'library', c, { position: 'bottom' });
    for (const c of g) this.place('agent', 'graveyard', c);
    for (const c of h) this.place('agent', 'hand', c);
    for (const c of e) this.place('agent', 'exile', c);
    const parts = [];
    if (t.length) parts.push(`${t.length} on top`);
    if (b.length) parts.push(`${b.length} on bottom`);
    if (g.length) parts.push(`${g.map((c) => c.name).join(', ')} to graveyard`);
    if (h.length) parts.push(`${h.length} to hand`);
    if (e.length) parts.push(`${e.map((c) => c.name).join(', ')} exiled`);
    return this.log('agent', `arranged the top of library: ${parts.join(', ') || 'no change'}`);
  }

  // "Exile cards from the top until you exile a creature card" (The Borg
  // Queen, cascade-style effects, Mindrender...). Works on the agent's library.
  revealUntil(type = 'creature', to = 'exile') {
    const lib = this.s.agent.library;
    const want = String(type).toLowerCase().trim();
    const matches = (name) => {
      if (want === 'nonland') return this.cards?.isType(name, 'land') === false;
      const t = this.cards?.isType(name, want);
      return t === null ? false : t;
    };
    const moved = [];
    let hit = null;
    while (lib.length && moved.length < 100) {
      const c = lib.shift();
      this.place('agent', to, c);
      moved.push(c);
      if (matches(c.name)) {
        hit = c;
        break;
      }
    }
    const list = moved.map((c) => `${c.id} ${c.name}`).join(', ') || 'nothing (library empty)';
    this.log('agent', `exiled from the top of library until a ${want}: ${moved.map((c) => c.name).join(', ')}`);
    return `${to === 'exile' ? 'Exiled' : 'Moved to ' + to}: ${list}. ${hit ? `The ${want} is ${hit.id} ${hit.name}${this.cards?.text(hit.name) ? ` — ${this.cards.text(hit.name, 300)}` : ''}.` : `No ${want} found.`} Tell the player what was revealed.`;
  }

  // Move a card between the players: assimilate, steal, threaten, donate.
  // to = 'player' takes one of the agent's cards (battlefield, exile,
  // graveyard...) onto the player's battlefield; to = 'agent' does the reverse.
  changeControl(ref, to, { note, tapped = false } = {}) {
    const toSide = this.side(to);
    const fromSide = toSide === 'human' ? 'agent' : 'human';
    const zone = this.locate(fromSide, ref, ['battlefield', 'exile', 'graveyard', 'hand', 'command']);
    if (!zone) throw new Error(`Can't find "${ref}" among ${SIDE_NAME[fromSide]} cards.`);
    const card = this.take(fromSide, zone, ref);
    const c = { ...card, owner: card.owner || fromSide };
    if (c.owner === toSide) delete c.owner; // going home
    this.place(toSide, 'battlefield', c, { tapped });
    const placed = this.s[toSide].battlefield[this.s[toSide].battlefield.length - 1];
    if (note) placed.note = note;
    if (toSide === 'agent') this.spotlight(placed, 'gained control of');
    const who = toSide === 'human' ? this.s.playerName : 'the agent';
    return this.log(toSide === 'human' ? 'player' : 'agent', `${card.name} (${card.id}) went from ${fromSide === 'agent' ? "the agent's" : `${this.s.playerName}'s`} ${zone} to ${who}'s battlefield${note ? ` (${note})` : ''}`);
  }

  shuffleLibrary() {
    shuffle(this.s.agent.library);
    return this.log('agent', 'shuffled library');
  }

  changeLife(who, amount, reason = '') {
    const side = this.side(who);
    this.s[side].life += amount;
    const label = side === 'agent' ? 'Agent' : this.s.playerName;
    const msg = this.log(side === 'agent' ? 'agent' : 'player', `${label} ${amount >= 0 ? 'gained' : 'lost'} ${Math.abs(amount)} life${reason ? ` (${reason})` : ''} → ${this.s[side].life}`);
    return this.s[side].life <= 0 ? `${msg}. That's 0 or less — the game is over unless something says otherwise.` : msg;
  }

  commanderDamage(to, commander, amount) {
    const side = this.side(to);
    const d = this.s[side].commanderDamageTaken;
    d[commander] = (d[commander] || 0) + amount;
    const life = this.changeLife(to, -amount, `combat damage from commander ${commander}`);
    return d[commander] >= 21 ? `${life}. ${commander} has dealt ${d[commander]} commander damage — that's lethal.` : `${life}. Commander damage from ${commander}: ${d[commander]}/21.`;
  }

  // ---------- the player's (paper) side ----------
  playerPermanent({ action, name, id, to = 'graveyard', tapped, note, count = 1, token = false }) {
    const h = this.s.human;
    if (action === 'add') {
      if (!name) throw new Error('name is required to add a permanent.');
      const fromCommand = this.indexOf(h.command, name);
      if (fromCommand >= 0 && !token) {
        const c = h.command.splice(fromCommand, 1)[0];
        const paid = this.commanderTax('human', c.name);
        h.commanderCasts[c.name] = (h.commanderCasts[c.name] || 0) + 1;
        this.place('human', 'battlefield', c, { tapped });
        if (note) h.battlefield[h.battlefield.length - 1].note = note;
        return this.log('player', `cast commander ${c.name} as ${c.id}${paid ? ` (paid ${paid} tax)` : ''}`);
      }
      const ids = [];
      for (let i = 0; i < Math.max(1, Math.min(count, 50)); i++) {
        const c = this.mk(name, 'p', token ? { token: true } : {});
        this.place('human', 'battlefield', c, { tapped });
        if (note) h.battlefield[h.battlefield.length - 1].note = note;
        ids.push(c.id);
      }
      return this.log('player', `${name}${count > 1 ? ` ×${count}` : ''} entered the battlefield (${ids.join(', ')})`);
    }
    const ref = id || name;
    if (action === 'remove') {
      const card = this.take('human', 'battlefield', ref);
      const extra = this.place('human', to, card);
      return [this.log('player', `${card.name} left the battlefield → ${to}`), extra].filter(Boolean).join(' ');
    }
    if (action === 'update') {
      const i = this.indexOf(h.battlefield, ref);
      if (i < 0) throw new Error(`"${ref}" isn't on the player's battlefield. It has: ${this.describeZone('human', 'battlefield')}`);
      if (tapped !== undefined) h.battlefield[i].tapped = tapped;
      if (note !== undefined) h.battlefield[i].note = note || undefined;
      return `Updated ${h.battlefield[i].name}.`;
    }
    throw new Error('action must be add, remove, or update.');
  }

  playerInfo({ hand_count, graveyard_add, exile_add, note }) {
    const h = this.s.human;
    const out = [];
    if (hand_count !== undefined) {
      h.handCount = hand_count;
      out.push(`hand size ${hand_count}`);
    }
    for (const n of graveyard_add || []) this.place('human', 'graveyard', this.mk(n, 'p'));
    if (graveyard_add?.length) out.push(`graveyard + ${graveyard_add.join(', ')}`);
    for (const n of exile_add || []) this.place('human', 'exile', this.mk(n, 'p'));
    if (exile_add?.length) out.push(`exile + ${exile_add.join(', ')}`);
    if (note) {
      this.log('player', note);
      out.push(`noted: ${note}`);
    }
    return out.length ? `Recorded ${out.join('; ')}.` : 'Nothing to record.';
  }

  // The player's hand, shown only to the private coach (never to the
  // opponent agent: it isn't in agentSnapshot or the opponent's messages).
  setPrivateHand(names) {
    this.s.human.privateHand = names.map((n) => String(n).trim()).filter(Boolean).slice(0, 30);
    if (this.s.human.privateHand.length) this.s.human.handCount = this.s.human.privateHand.length;
    return this.s.human.privateHand;
  }

  // The table from the player's side: their hand, both boards, and only
  // public facts about the opponent (hand size, not the cards).
  coachSnapshot() {
    const { s } = this;
    const a = s.agent;
    const h = s.human;
    const tax = (side) =>
      Object.entries(s[side].commanderCasts)
        .map(([n, k]) => `${n} cast ${k}× (next costs +${2 * k})`)
        .join('; ') || 'none cast yet';
    const whose = s.active === 'human' ? `${s.playerName}'s turn` : s.active === 'agent' ? "the opponent's turn" : 'pre-game';
    const hand = h.privateHand?.length
      ? h.privateHand.map((n) => `    ${n}${this.cards?.text(n) ? ` — ${this.cards.text(n, 400)}` : ' — (card text unknown: ask the player what it does)'}`).join('\n')
      : '    (they haven\'t told you)';
    const recent = s.log.slice(-14).map((l) => `  T${l.turn} ${l.who === 'agent' ? 'opponent' : l.who}: ${l.text}`).join('\n') || '  (nothing yet)';
    return [
      `Turn ${s.turn} — ${whose}`,
      `${s.playerName.toUpperCase()} (the player you're coaching): life ${h.life} | commander tax: ${tax('human')}`,
      `  Hand (private, shown only to you):\n${hand}`,
      this.zoneBlock('Command zone', h.command),
      this.zoneBlock('Battlefield', h.battlefield, { sick: true }),
      this.zoneBlock('Graveyard', h.graveyard, { namesOnly: true }),
      `OPPONENT (${a.deckName}): life ${a.life} | hand ${a.hand.length} cards (hidden) | library ${a.library.length} | commander tax: ${tax('agent')}`,
      this.zoneBlock('Command zone', a.command),
      this.zoneBlock('Battlefield', a.battlefield, { sick: true }),
      this.zoneBlock('Graveyard', a.graveyard, { namesOnly: true }),
      this.zoneBlock('Exile', a.exile, { namesOnly: true }),
      `Recent log:\n${recent}`,
    ].join('\n');
  }

  endGame(winner, summary) {
    this.s.over = true;
    this.s.winner = winner;
    this.s.summary = summary;
    return this.log('game', `game over — winner: ${winner}. ${summary || ''}`);
  }

  // Every card name in this game (for refreshing the card cache).
  allNames() {
    const names = new Set();
    for (const side of [this.s.agent, this.s.human]) {
      for (const z of ALL_ZONES) for (const c of side[z] || []) if (!c.token) names.add(c.name);
    }
    for (const line of [...(this.s.agentDeckList || []), ...(this.s.humanDeckList || [])]) names.add(line.replace(/^\d+\s+/, ''));
    return [...names];
  }

  // Games from before the viewer existed have no spotlight: fall back to the
  // agent's last cast/played card from the log.
  inferSpotlight() {
    for (let i = this.s.log.length - 1; i >= 0; i--) {
      const l = this.s.log[i];
      if (l.who !== 'agent') continue;
      const m = l.text.match(/^(cast|played) (.+?)(?: \(| targeting| —|$)/);
      if (!m) continue;
      const zones = ['battlefield', 'graveyard', 'exile', 'command'];
      for (const z of zones) {
        const c = this.s.agent[z].find((x) => x.name === m[2]);
        if (c) return { id: c.id, name: c.name, verb: m[1], turn: l.turn, seq: 0 };
      }
    }
    return null;
  }

  // ---------- views ----------
  cardLine(card, { withText = true, sick = false } = {}) {
    const bits = [`${card.id} ${card.name}`];
    const flags = [];
    if (card.tapped) flags.push('tapped');
    if (sick && this.isSick(card)) flags.push('summoning sick');
    if (card.token) flags.push(`token${card.tokenText ? `: ${card.tokenText}` : ''}`);
    if (card.note) flags.push(card.note);
    if (flags.length) bits.push(`(${flags.join('; ')})`);
    const text = withText && !card.token ? this.cards?.text(card.name) : '';
    if (text) bits.push(`— ${text}`);
    return bits.join(' ');
  }

  zoneBlock(label, arr, opts) {
    if (!arr.length) return `  ${label}: (none)`;
    if (opts?.namesOnly) return `  ${label}: ${arr.map((c) => c.name).join(', ')}`;
    return `  ${label}:\n${arr.map((c) => `    ${this.cardLine(c, opts)}`).join('\n')}`;
  }

  // What the model sees each time the player speaks.
  agentSnapshot() {
    const { s } = this;
    const a = s.agent;
    const h = s.human;
    const tax = (side) =>
      Object.entries(s[side].commanderCasts)
        .map(([n, k]) => `${n} cast ${k}× (next costs +${2 * k})`)
        .join('; ') || 'none cast yet';
    const cmdDmg = (side) =>
      Object.entries(s[side].commanderDamageTaken)
        .map(([n, k]) => `${n}: ${k}`)
        .join(', ') || 'none';
    const whose = s.active === 'agent' ? 'YOUR turn' : s.active === 'human' ? `${s.playerName}'s turn` : 'pre-game';
    const recent = s.log.slice(-14).map((l) => `  T${l.turn} ${l.who}: ${l.text}`).join('\n') || '  (nothing yet)';
    return [
      `Turn ${s.turn} — ${whose}${s.active === 'agent' ? ` — land drop ${s.landPlayed ? 'USED' : 'available'}` : ''}${s.bottomOwed ? ` — you still owe ${s.bottomOwed} card(s) to the bottom (mulligan)` : ''}${s.over ? ` — GAME OVER (winner: ${s.winner})` : ''}`,
      `YOU (agent, ${a.deckName}): life ${a.life} | hand ${a.hand.length} | library ${a.library.length} | commander tax: ${tax('agent')} | commander damage taken: ${cmdDmg('agent')}`,
      this.zoneBlock('Command zone', a.command),
      this.zoneBlock('Battlefield', a.battlefield, { sick: true }),
      this.zoneBlock('Hand (hidden from the player)', a.hand),
      this.zoneBlock('Graveyard', a.graveyard, { namesOnly: true }),
      this.zoneBlock('Exile', a.exile, { namesOnly: true }),
      `${s.playerName.toUpperCase()} (paper cards, as reported): life ${h.life} | hand ${h.handCount ?? '?'} | commander tax: ${tax('human')} | commander damage taken: ${cmdDmg('human')}`,
      this.zoneBlock('Command zone', h.command),
      this.zoneBlock('Battlefield', h.battlefield, { sick: true }),
      this.zoneBlock('Graveyard', h.graveyard, { namesOnly: true }),
      this.zoneBlock('Exile', h.exile, { namesOnly: true }),
      `Recent log:\n${recent}`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  // What the browser sees. The agent's hand and library stay hidden unless
  // reveal=true (a debug toggle in the UI).
  publicView({ reveal = false } = {}) {
    const { s } = this;
    const pub = (c) => ({
      id: c.id,
      name: c.name,
      tapped: !!c.tapped,
      note: c.note,
      token: !!c.token,
      tokenText: c.tokenText,
      sick: this.isSick(c),
      text: c.token ? c.tokenText : this.cards?.text(c.name, 400),
      type: this.cards?.typeLine(c.name) || '',
      image: c.token ? null : this.cards?.image(c.name) || null,
    });
    const side = (x, isAgent) => ({
      deckName: x.deckName,
      life: x.life,
      handCount: isAgent ? x.hand.length : x.handCount,
      libraryCount: isAgent ? x.library.length : undefined,
      battlefield: x.battlefield.map(pub),
      graveyard: x.graveyard.map(pub),
      exile: x.exile.map(pub),
      command: x.command.map((c) => ({ ...pub(c), tax: this.commanderTax(isAgent ? 'agent' : 'human', c.name) })),
      commanderDamageTaken: x.commanderDamageTaken,
      hand: isAgent && reveal ? x.hand.map(pub) : undefined,
      privateHand: isAgent ? undefined : (x.privateHand || []).map((n, i) => ({ id: `h${i}`, name: n, image: this.cards?.image(n) || null, text: this.cards?.text(n, 400) || '' })),
    });
    return {
      id: s.id,
      playerName: s.playerName,
      coaching: s.coaching,
      persona: s.persona,
      turn: s.turn,
      active: s.active,
      landPlayed: s.landPlayed,
      over: s.over,
      winner: s.winner,
      agent: side(s.agent, true),
      human: side(s.human, false),
      humanDeckNames: (s.humanDeckList || []).map((l) => l.replace(/^\d+\s+/, '')),
      spotlight: (() => {
        const sp = s.spotlight || this.inferSpotlight();
        return sp ? { ...sp, image: this.cards?.image(sp.name) || null, text: this.cards?.text(sp.name, 600) || '', type: this.cards?.get(sp.name)?.type_line || '' } : null;
      })(),
      log: s.log.slice(-60),
      transcript: s.transcript,
    };
  }
}
