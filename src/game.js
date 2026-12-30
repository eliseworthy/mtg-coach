import { checkHit } from './combat.js';
// The game engine. It is the source of truth for the AGENT's cards (library,
// hand, battlefield, ...) so the model can't "forget" its hand or draw a card
// it doesn't have. The PLAYER's side is paper cards on the table; the engine
// only keeps what the player has reported, so the agent can reason about it.
//
// Library order: index 0 is the top card.
import { randomInt, randomUUID } from 'node:crypto';
import { parseCost, manaOptions, planPayment, sourceSummary } from './mana.js';

// People count rounds (each player takes a turn); the engine counts every
// turn, which the rules need (summoning sickness, the first-turn draw).
export const roundOf = (turn) => Math.ceil((turn || 0) / 2);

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
    enduringStory: false,
    commanderCasts: {},
    commanderDamageTaken: {},
    ...extra,
  };
}

const COLOR_LETTER = { white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' };
const signed = (n) => (n >= 0 ? `+${n}` : String(n));
const ptChange = (p, t) => `${signed(p)}/${signed(t)}`;

// "Talrand", "talrand, sky summoner" and "Talrand Sky Summoner" are one card.
const nameKey = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// "+1/+1", "-1/-1", "loyalty", or any other counter name, normalized.
export function counterKind(kind) {
  const k = String(kind || '').trim().toLowerCase().replace(/\s*counters?$/, '').trim();
  if (!k) throw new Error('Say what kind of counter, e.g. "+1/+1", "-1/-1", "loyalty".');
  if (/^\+?1\s*\/\s*\+?1$|^p1p1$|^plus ?one/.test(k)) return '+1/+1';
  if (/^-1\s*\/\s*-1$|^m1m1$|^minus ?one/.test(k)) return '-1/-1';
  return k;
}

// { '+1/+1': 3, loyalty: 4 } → "+1/+1 ×3, loyalty 4"
export function countersText(ctr) {
  return Object.entries(ctr || {})
    .map(([k, n]) => (k === 'loyalty' ? `loyalty ${n}` : n > 1 ? `${k} ×${n}` : k))
    .join(', ');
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
  spotlight(card, verb, extra = {}) {
    if (!card || card.token) return;
    this.s.spotlight = { id: card.id, name: card.name, verb, turn: this.s.turn, seq: (this.s.spotlight?.seq || 0) + 1, ...extra };
  }

  log(who, text) {
    this.s.log.push({ turn: this.s.turn, who, text });
    if (this.s.log.length > 500) this.s.log.shift();
    return text;
  }

  side(who) {
    if (who === 'player' || who === 'human') return 'human';
    return 'agent';
  }

  indexOf(arr, ref) {
    const r = String(ref ?? '').trim().toLowerCase();
    if (!r) return -1;
    let i = arr.findIndex((c) => c.id.toLowerCase() === r);
    if (i >= 0) return i;
    i = arr.findIndex((c) => c.name.toLowerCase() === r);
    if (i >= 0) return i;
    const matches = arr.filter(c => c.name.toLowerCase().startsWith(r));
    if (new Set(matches.map(c => c.name)).size > 1) return -1;
    return matches.length ? arr.indexOf(matches[0]) : -1;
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

  // A story belongs to the player, even after the qualifying board is gone.
  // Also recognize an already qualifying board when opening an older save.
  hasStory(side) {
    const player = this.s[side];
    if (player.enduringStory) return true;
    if (player.battlefield.length < 3) return false;
    let count = 0;
    let storied = false;
    for (const c of player.battlefield) {
      const type = c.token ? c.tokenText || '' : this.cards?.typeLine(c.name)?.split('//')[0] || '';
      const artifactToken = c.token && /^(?:treasure|food|clue|blood|map|powerstone|gold|junk)(?: token)?$/i.test(c.name);
      if (artifactToken || /\b(?:legendary|artifact|saga)\b/i.test(type)) count++;
      const text = c.token ? type : this.cards?.oracle?.(c.name)?.split('//')[0] || '';
      if (/^storied\b/im.test(text) || (!c.token && this.cards?.keywords?.(c.name)?.some(k => /^storied$/i.test(k)))) storied = true;
      if (storied && count >= 3) {
        player.enduringStory = true;
        return true;
      }
    }
    return false;
  }

  take(side, zone, ref, { controlChange = false } = {}) {
    if (zone === 'battlefield') this.hasStory(side);
    if (!ALL_ZONES.includes(zone)) throw new Error(`Unknown zone "${zone}". Zones: ${ALL_ZONES.join(', ')}`);
    const arr = this.s[side][zone];
    const i = this.indexOf(arr, ref);
    if (i < 0) throw new Error(`No card "${ref}" in ${SIDE_NAME[side]} ${zone}. It has: ${this.describeZone(side, zone)}`);
    if (zone === 'battlefield') {
      if (!controlChange) delete arr[i].markedDamage;
      if (this.s.combat) this.s.combat.removed.push(arr[i].id);
      if (!controlChange) for (const spell of this.s.stack || []) if (spell.target === arr[i].id) spell.lost = true;
    }
    return arr.splice(i, 1)[0];
  }

  // Put a card into a zone. Returns a note if something special happened.
  // Evaluate entry conditions before the permanent joins the new battlefield.
  entersTapped(side, card) {
    if (card.hiddenName) return false;
    const text = card.token ? card.tokenText : this.cards?.oracle?.(card.name);
    for (let line of (text || '').split('\n//\n')[0].split('\n')) {
      if (/if you don't, this land enters (?:the battlefield )?tapped\./i.test(line)) return true;
      if (line.startsWith(card.name + ' ')) line = 'This permanent' + line.slice(card.name.length);
      const match = line.match(/^This (?:land|artifact|permanent|creature|enchantment) enters (?:the battlefield )?tapped(?: unless you control an? (\w+) or an? (\w+))?\./i);
      if (!match) continue;
      if (!match[1]) return true;
      const types = match.slice(1).map(t => t.toLowerCase());
      return !this.s[side].battlefield.some(c => {
        const subtypes = this.cards?.typeLine(c.name)?.split('//')[0].split('—')[1]?.trim().split(/\s+/);
        return types.some(t => subtypes?.includes(t) || c.name.toLowerCase() === t);
      });
    }
    return false;
  }

  automaticEffect(side, message) {
    this.effectReports?.push(message);
    this.log(side === 'human' ? 'player' : 'agent', message);
  }

  resolveDwalin(side, card) {
    if (card.name !== 'Dwalin, Weaponmaster') return;
    const equipment = this.s[side].battlefield.filter(c => this.attachKind(c) === 'equipment');
    if (!equipment.length) return;
    const changes = this.addCounters(equipment.map(c => c.id), 'hone', 1, side);
    this.automaticEffect(side, 'Dwalin honed each Equipment. ' + changes);
  }

  resolveGiada(side, card, existing) {
    if (!this.isCreature(card) || !this.hasSubtype(card, 'Angel')) return;
    const copies = existing.filter(c => c.name === 'Giada, Font of Hope').length;
    if (!copies) return;
    const angels = existing.filter(c => this.isCreature(c) && this.hasSubtype(c,'Angel')).length;
    const scales = existing.filter(c => c.name === 'Hardened Scales').length;
    const count = copies * angels + scales;
    if (!count) return;
    card.counters = {...card.counters, '+1/+1': (card.counters?.['+1/+1'] || 0) + count};
    this.automaticEffect(side, `Giada added ${count} +1/+1 counters to ${card.name} on entry.`);
  }

  resolveSkullclamp(card) {
    // Check the old attachments before the host (including a token) disappears.
    for (const equipment of this.attachmentsOf(card)) {
      if (equipment.name !== 'Skullclamp') continue;
      const side = this.byId(equipment.id).side;
      let drawn = 2;
      if (side === 'agent') {
        drawn = Math.min(2, this.s.agent.library.length);
        this.drawCards(2, {quiet:true});
      } else this.joinedHand(null, 2);
      const who = side === 'agent' ? 'Opponent' : this.s.playerName;
      const empty = drawn < 2 ? ' Attempted to draw from an empty library. Check for game loss.' : '';
      this.automaticEffect(side, `Skullclamp: ${card.name} died. ${who} drew ${drawn} cards.${empty}`);
    }
  }

  place(side, zone, card, { entering = true, existing, keepZone = false, position = 'top', tapped } = {}) {
    if (zone === 'graveyard' && card.enteredTurn != null && this.isCreature(card)) this.resolveSkullclamp(card);
    const c = { ...card };
    if (zone !== 'battlefield' && c.hiddenName) {
      c.name = c.hiddenName;
      delete c.hiddenName;
    }
    if (c.token && zone !== 'battlefield') return `${c.name} (token) left the battlefield and ceased to exist.`;
    // A card controlled by one player but owned by the other goes back to its
    // owner's graveyard/exile/hand/library when it leaves the battlefield.
    if (c.owner && zone !== 'battlefield' && c.owner !== side) {
      side = c.owner;
      delete c.owner;
    }
    if (!keepZone && c.commander && ['graveyard', 'exile', 'hand', 'library'].includes(zone)) {
      zone = 'command'; // owner always chooses the command zone
    }
    // The player's hand is a count (plus the names they listed for the coach).
    if (side === 'human' && zone === 'hand') {
      this.joinedHand(c.name);
      return `${c.name} went back to ${this.s.playerName}'s hand (${this.s.human.handCount} cards now).`;
    }
    if (zone === 'battlefield') {
      if (entering) this.resolveGiada(side, c, existing || this.s[side].battlefield);
      c.tapped = tapped ?? this.entersTapped(side, c);
      c.enteredTurn = this.s.turn;
    } else {
      delete c.tapped;
      delete c.enteredTurn;
      delete c.note;
      delete c.counters;
      delete c.attachedTo;
      delete c.returnTo;
    }
    const arr = this.s[side][zone];
    if (zone === 'library' && position === 'top') arr.unshift(c);
    else arr.push(c);
    if (zone === 'battlefield' && entering) this.resolveDwalin(side, c);
    if (zone === 'battlefield') this.hasStory(side);
    return zone === 'command' && card.commander ? `${c.name} went to the command zone.` : '';
  }

  isCreature(nameOrCard) {
    if (typeof nameOrCard === 'object') {
      const c = nameOrCard;
      if (c.hiddenName) return true;
      if (c.token) return /\d+\/\d+|creature/i.test(c.tokenText || '');
      if (/creature/i.test(c.note || '')) return true;
      return this.cards?.isType(c.name, 'creature') === true;
    }
    return this.cards?.isType(nameOrCard, 'creature') === true;
  }

  isSick(card) {
    const controller = this.s.agent.battlefield.includes(card) ? 'agent' : 'human';
    const lastStart = this.s.turn - (this.s.active === controller ? 0 : 1);
    if (card.enteredTurn == null || card.enteredTurn < lastStart || !this.isCreature(card)) return false;
    return !this.hasKeyword(card, 'haste');
  }

  // A keyword the card has printed, in its note, or from what's attached to it.
  hasKeyword(card, word) {
    const text = card.token ? card.tokenText || '' : (this.cards?.oracle(card.name) || '')
      .split('\n').filter(line => !/:|\b(?:gain|gains|have|has|with|loses)\b/i.test(line)).join(' ');
    if (card.counters?.[word] > 0) return true;
    const re = new RegExp(`\\b${word}\\b`, 'i');
    return re.test(`${text} ${card.note || ''}`) || [...this.attachmentBonus(card).keywords, ...this.staticBonus(card).keywords].some((k) => re.test(k));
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
    // Resolve the entire selection before moving anything. A later bad ID
    // must not strand an earlier card outside both the hand and library.
    const remaining = [...this.s.agent.hand];
    const moved = refs.map(ref => {
      const index = this.indexOf(remaining, ref);
      if (index < 0) throw new Error(`No available card "${ref}" in hand. It has: ${this.describeZone('agent', 'hand')}`);
      return remaining.splice(index, 1)[0];
    });
    this.s.agent.hand = remaining;
    for (const c of moved) this.place('agent', 'library', c, { position: 'bottom' });
    this.s.bottomOwed = Math.max(0, this.s.bottomOwed - moved.length);
    this.log('agent', `put ${moved.length} card(s) on the bottom`);
    return `Put on bottom: ${moved.map((c) => c.name).join(', ')}. Hand is now ${this.s.agent.hand.length} cards.`;
  }

  startTurn({ skipDraw = false } = {}) {
    if (this.s.active === 'agent' && this.s.turn > 0) throw new Error(`It's already your turn (round ${roundOf(this.s.turn)}).`);
    this.expireTurn();
    this.s.turn += 1;
    this.s.active = 'agent';
    this.s.landPlayed = false;
    const { untapped, stayed } = this.untapStep('agent');
    this.log('agent', 'began their turn');
    const firstTurn = this.s.turn === 1;
    const draw = skipDraw || firstTurn ? (firstTurn ? 'No draw on the first turn of the game.' : 'Skipped draw.') : this.drawCards(1);
    const held = stayed.length ? ` ${stayed.join(', ')} stayed tapped: ${stayed.length === 1 ? "it doesn't" : "they don't"} untap during your untap step.` : '';
    return `Round ${roundOf(this.s.turn)} (your turn). Untapped ${untapped} permanent(s).${held} ${draw}`;
  }

  // Why a permanent doesn't untap in its controller's untap step, or null:
  // its own text ("Mana Vault doesn't untap during your untap step"), an Aura
  // on it ("Enchanted creature doesn't untap…"), or a note from an effect.
  doesntUntap(card) {
    const own = card.token ? card.tokenText || '' : this.cards?.oracle?.(card.name) || '';
    const names = [card.name, card.name.split(',')[0]].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (new RegExp(`(?:${names.join('|')}|this (?:creature|artifact|permanent|land)) doesn't untap during (?:your|its controller's) untap step`, 'i').test(own)) return card.name;
    for (const a of this.attachmentsOf(card)) {
      const t = a.token ? a.tokenText || '' : this.cards?.oracle?.(a.name) || '';
      if (/(?:enchanted|equipped) (?:creature|permanent|artifact|land) doesn't untap during its controller's untap step/i.test(t)) return a.name;
    }
    if (/doesn't untap/i.test(card.note || '')) return 'a note';
    return null;
  }

  // Untap a side's permanents, except the ones that don't untap. A note like
  // "doesn't untap during its controller's next untap step" holds just once.
  setTapState(c, tapped) {
    if (!tapped && c.tapped && c.counters?.stun > 0) {
      if (--c.counters.stun === 0) delete c.counters.stun;
      return false;
    }
    c.tapped = tapped;
    return true;
  }

  expireTurn() {
    delete this.s.combat;
    for (const side of ['agent','human']) for (const card of this.s[side].battlefield) delete card.markedDamage;
    for (const c of [...this.s.agent.battlefield, ...this.s.human.battlefield]) {
      if (/until end of turn/i.test(c.note || ''))
        c.note = c.note.split(';').filter(part => !/until end of turn/i.test(part)).join(';').trim() || undefined;
      if (c.returnTo) {
        const side = c.returnTo;
        delete c.returnTo;
        if (this.byId(c.id)?.side !== side) this.changeControl(c.id, side);
      }
    }
  }

  untapStep(side) {
    let untapped = 0;
    const stayed = [];
    for (const c of this.s[side].battlefield) {
      if (!c.tapped) continue;
      const why = this.doesntUntap(c);
      if (!why) {
        if (this.setTapState(c, false)) untapped++;
        else stayed.push(c.name + ' (stun counter removed)');
        continue;
      }
      stayed.push(c.name);
      if (why === 'a note' && /next untap step/i.test(c.note)) c.note = c.note.replace(/[^;.]*doesn't untap[^;.]*next untap step[;.]?\s*/i, '').trim() || undefined;
    }
    return { untapped, stayed };
  }

  endTurn() {
    if (this.s.active !== 'agent') throw new Error("It isn't your turn.");
    this.expireTurn();
    this.s.turn += 1;
    this.s.active = 'human';
    const { stayed } = this.untapStep('human'); // they untap their paper cards
    this.joinedHand(null); // and draw for the turn
    this.log('agent', 'passed the turn');
    const held = stayed.length ? `, except ${stayed.join(', ')}, which ${stayed.length === 1 ? "doesn't" : "don't"} untap during their untap step (if they pay to untap one, record it with player_permanent update)` : '';
    return `${this.s.playerName}'s turn (round ${roundOf(this.s.turn)}). Their recorded permanents were untapped${held}, and they drew for the turn (${this.s.human.handCount} cards in hand). If something says they skip their draw, fix it with player_info.`;
  }

  playLand(ref, { tapped, extra = false } = {}) {
    if (this.s.active !== 'agent') throw new Error("You can only play lands on your own turn.");
    if (this.s.landPlayed && !extra) throw new Error('You already played a land this turn. Pass extra=true only if a card lets you play an additional land.');
    const i = this.indexOf(this.s.agent.hand, ref);
    if (i >= 0 && this.cards?.isType(this.s.agent.hand[i].name, 'land') === false) throw new Error(`${this.s.agent.hand[i].name} isn't a land.`);
    const c = this.take('agent', 'hand', ref);
    this.place('agent', 'battlefield', c, { tapped });
    this.s.landPlayed = true;
    this.spotlight(c, 'played');
    return this.log('agent', `played ${c.name} (${c.id})${this.s.agent.battlefield.at(-1).tapped ? ', tapped' : ''}`);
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

  castSpell(ref, { from, tap = [], cost, free = false, x, resolvesTo, targets, note, stage } = {}) {
    const a = this.s.agent;
    from = from || this.locate('agent', ref, ['hand', 'command', 'graveyard', 'exile']);
    if (!from) throw new Error(`Can't find "${ref}" to cast. Hand: ${this.describeZone('agent', 'hand')}`);
    const source = a[from];
    const candidate = source?.[this.indexOf(source || [], ref)];
    if (!candidate) throw new Error("Can't find spell in " + from);
    if (this.isLand(candidate)) throw new Error('A land must be played, not cast.');
    const morph = /\bface[ -]down\b/i.test(note || '');
    if (morph) {
      cost ??= '{3}';
      note = 'face down';
    }
    const printed = this.printedCost(candidate.name);
    if (!free && cost === undefined && !printed) throw new Error('No known mana cost. Look up the card or specify an alternative payment.');
    const payment = this.payForPlayer(free ? '{0}' : cost ?? printed, {
      side: 'agent', tap, x, spell: morph ? '' : candidate.name, what: candidate.name,
      discount: cost === undefined ? this.spellDiscount('agent', candidate.name, candidate.id) : 0,
      tax: from === 'command' ? this.commanderTax('agent', candidate.name) : 0,
    });
    const warnings = payment.notes;
    if (payment.reduction) warnings.push('Adjusted cost ' + payment.full);
    if (payment.tapped) warnings.unshift('Tapped ' + payment.tapped);
    const card = this.take('agent', from, ref);
    let tax = '';
    if (from === 'command') {
      const paid = this.commanderTax('agent', card.name);
      a.commanderCasts[card.name] = (a.commanderCasts[card.name] || 0) + 1;
      tax = paid ? ` (paid ${paid} commander tax)` : '';
    }
    if (morph) {
      card.hiddenName = card.name;
      card.name = 'Face-down creature';
    }
    const isPermanent = morph || (this.cards?.isType(card.name, 'instant') === false && this.cards?.isType(card.name, 'sorcery') === false);
    const dest = resolvesTo || (isPermanent ? 'battlefield' : 'graveyard');
    const flashback = from === 'graveyard' && /\bflashback\b/i.test(note || '');
    const finalZone = flashback ? 'exile' : dest === 'countered' ? 'graveyard' : dest;
    this.onVampireCast('agent', card);
    const extra = stage ? '' : this.place('agent', finalZone, card);
    const theirTurn = this.s.active === 'human';
    this.spotlight(card, 'cast', { spell: !isPermanent, theirTurn, targets });
    if (!isPermanent) {
      // Instants and sorceries don't stay on the table, so the UI keeps a
      // short list of them to show the player.
      const spells = (this.s.agent.recentSpells ||= []);
      spells.push({ id: card.id, name: card.name, turn: this.s.turn, theirTurn, targets: targets || null, note: note || null, countered: dest === 'countered', seq: this.s.spotlight.seq });
      if (spells.length > 8) spells.shift();
    }
    if (stage) return stage(card,finalZone,flashback,warnings.join(', '));
    const t = targets ? ` targeting ${targets}` : '';
    const msg = this.log('agent', `cast ${card.name}${tax}${t}${dest === 'countered' ? ' — it was countered' : ''}${note ? ` (${note})` : ''}`);
    const say = !isPermanent && theirTurn ? `Tell ${this.s.playerName} you cast ${card.name} and what it did: they can't see it otherwise.` : '';
    return [msg, `→ ${finalZone}${dest === 'battlefield' ? ` as ${card.id}` : ''}.`, extra, warnings.join('; '), say].filter(Boolean).join(' ');
  }

  turnFaceUp(id, {cost, tap, side = 'agent', name} = {}) {
    side = this.side(side);
    const c = this.s[side].battlefield.find(card => card.id === id);
    if (!c?.hiddenName) throw new Error('Choose a face-down creature by ID.');
    if (!cost) throw new Error('Specify the turn-up cost or {0} for an effect.');
    const revealed = c.hiddenName === 'Face-down creature' ? name : c.hiddenName;
    if (!revealed || revealed === 'Face-down creature') throw new Error('Ask for the revealed card name.');
    const payment = this.payForPlayer(cost, {side, tap, what:'turn face up'});
    c.name = revealed;
    delete c.hiddenName;
    this.spotlight(c, 'turned face up');
    return [this.log(side === 'human' ? 'player' : 'agent', c.name + ' turned face up.'), ...payment.notes].join(' ');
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
    if (tapSelf && card.name === 'Krenko, Mob Boss') this.resolveKrenko('agent');
    if (zone === 'battlefield' || zone === 'graveyard' || zone === 'command') this.spotlight(card, 'activated');
    return [this.log('agent', `activated ${card.name}${description ? `: ${description}` : ''}`), warnings.join('; ')].filter(Boolean).join(' ');
  }

  moveCard(ref, to, { keepZone = false, from, position = 'top', tapped, side = 'agent' } = {}) {
    side = this.side(side);
    from = from || this.locate(side, ref);
    if (!from) throw new Error(`Can't find "${ref}" in ${SIDE_NAME[side]} public zones. To move a card out of the library, pass from="library".`);
    const card = this.take(side, from, ref);
    const extra = this.place(side, to, card, { position, tapped, keepZone });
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
      if (!this.setTapState(arr[i], tapped)) return arr[i].name + ' (stun removed, still tapped)';
      return arr[i].name;
    });
    return `${tapped ? 'Tapped' : 'Untapped'}: ${names.join(', ')}`;
  }

  attack(attackers = [], { target = 'player', from = 'agent', combat = 1 } = {}) {
    if (this.s.active !== from) throw new Error('You can only attack on your turn.');
    if (!Number.isSafeInteger(combat) || combat < 1 || !attackers.length) throw new Error('Invalid combat declaration.');
    const old = this.s.combat;
    if (this.s.over) throw new Error('Game already over.');
    if (old && combat < old.number) throw new Error('Combat already ended.');
    const state = old?.number === combat ? old : {number:combat,from,to:from==='agent'?'human':'agent',target,attackers:[],removed:[]};
    if (state.blocks || state.target !== target) throw new Error('Attack declaration closed or target changed.');
    const seen = new Set();
    const names = attackers.map((r) => {
      const arr = this.s[from].battlefield;
      const i = this.indexOf(arr, r);
      if (i < 0) throw new Error(`"${r}" isn't on your battlefield.`);
      const c = arr[i];
      if (seen.has(c.id) || state.attackers.includes(c.id)) throw new Error('Duplicate attacker.');
      seen.add(c.id);
      const text = c.token ? c.tokenText : this.cards?.oracle(c.name);
      if ((this.hasKeyword(c,'defender') && !/as though .*didn.t have defender/i.test(c.note || '')) ||
          /^(?:this creature|~|[^.]+?) can.t attack(?: or block)?\./im.test(text || ''))
        throw new Error(c.name + " can't attack.");
      if (!this.isCreature(c) && (c.token || this.cards?.isType(c.name, 'creature') === false)) throw new Error(`${c.name} can't attack because it isn't a creature (if it's animated, say so with set_card_note first, e.g. "animated: 3/3 creature").`);
      if (c.tapped) throw new Error(`${c.name} is tapped and can't attack.`);
      if (this.isSick(c)) throw new Error(`${c.name} came in this turn and doesn't have haste.`);
      const stop = this.attachmentBonus(c).cantAttack;
      if (stop) throw new Error(`${c.name} can't attack: ${stop} is attached to it.`);

      return `${c.name} (${c.id})`;
    });
    state.attackers.push(...seen);
    this.s.combat = state;
    for (const c of this.s[from].battlefield)
      if (seen.has(c.id) && !this.hasKeyword(c, 'vigilance')) c.tapped = true;
    for (const id of seen) this.resolveDwalin(from, this.byId(id).card);
    if (from === 'human') return this.log('player','attacked with '+names.join(', '))+ ' Declare your blockers.';
    return this.log(from, `attacked ${target} with ${names.join(', ')}`) + ' Now ask the player how they block, and wait for the answer before assigning damage.';
  }

  setNote(ref, note, side = 'agent') {
    side = this.side(side);
    const arr = this.s[side].battlefield;
    const i = this.indexOf(arr, ref);
    if (i < 0) throw new Error(`"${ref}" isn't on ${SIDE_NAME[side]} battlefield.`);
    arr[i].note = note || undefined;
    return `${arr[i].name}: ${note || '(note cleared)'}`;
  }

  // Counters on permanents: { '+1/+1': 2, loyalty: 3, oil: 1 }. A negative
  // amount removes them; +1/+1 and -1/-1 counters cancel out (rule 704.5q).
  // With no side given, each card is found on whichever battlefield has it.
  addCounters(refs, kind, amount = 1, side = null) {
    const k = counterKind(kind);
    const n = Math.trunc(Number(amount ?? 1));
    if (!n) throw new Error('amount must be a whole number other than 0 (negative removes counters).');
    const list = (Array.isArray(refs) ? refs : [refs]).filter(Boolean);
    if (!list.length) throw new Error('Name at least one card id.');
    const sides = side ? [this.side(side)] : ['agent', 'human'];
    const done = list.map((ref) => {
      const where = sides.find((sd) => this.indexOf(this.s[sd].battlefield, ref) >= 0);
      if (!where) throw new Error(`"${ref}" isn't on ${side ? SIDE_NAME[this.side(side)] : 'either'} battlefield.`);
      const c = this.s[where].battlefield[this.indexOf(this.s[where].battlefield, ref)];
      const ctr = { ...(c.counters || {}) };
      const extra = k === '+1/+1' && n > 0 && this.isCreature(c)
        ? this.s[where].battlefield.filter(source => source.name === 'Hardened Scales').length
        : 0;
      ctr[k] = (ctr[k] || 0) + n + extra;
      const cancel = Math.min(ctr['+1/+1'] || 0, ctr['-1/-1'] || 0);
      if (cancel > 0) {
        ctr['+1/+1'] -= cancel;
        ctr['-1/-1'] -= cancel;
      }
      for (const key of Object.keys(ctr)) if (!(ctr[key] > 0)) delete ctr[key];
      if (Object.keys(ctr).length) c.counters = ctr;
      else delete c.counters;
      const pt = this.currentPT(c);
      const host = k === 'hone' && c.attachedTo && this.attachKind(c) === 'equipment' ? this.byId(c.attachedTo)?.card : null;
      const equippedSize = host && this.currentPT(host);
      if (where === 'agent') this.spotlight(c, 'added counters to'); // show it in the viewer
      const sizeChanged = k === '+1/+1' || k === '-1/-1';
      return `${c.name} (${c.id}): ${countersText(c.counters) || 'no counters'}${extra ? ` (includes +${extra} from Hardened Scales)` : ''}${pt && sizeChanged ? `, now ${pt}` : ''}${equippedSize ? `; ${host.name} is now ${equippedSize}` : ''}`;
    });
    return this.log(sides.length === 1 && sides[0] === 'human' ? 'player' : 'agent', `counters: ${done.join('; ')}`);
  }

  // Power/toughness with +1/+1 and -1/-1 counters applied, e.g. "5/5". Null
  // for non-creatures or when the printed numbers aren't plain (like */*).
  currentPT(c) {
    return this.sizeBreakdown(c)?.size ?? null;
  }

  // A creature's size right now and why: { printed: '4/4', size: '6/6',
  // parts: ['The Borg Queen +2/+2'] }. Counters, what's attached, and static
  // effects of permanents on the battlefield ("Artifact creatures you control
  // get +2/+2") all count. Null for non-creatures and sizes like */*.
  sizeBreakdown(c) {
    if (!this.isCreature(c)) return null;
    let p, t;
    if (c.hiddenName) p = t = '2';
    else if (c.token) [, p, t] = (c.tokenText || '').match(/(\d+)\/(\d+)/) || [];
    else ({ power: p, toughness: t } = this.cards?.stats?.(c.name) || {});
    if (!/^\d+$/.test(p ?? '') || !/^\d+$/.test(t ?? '')) return null;
    let [power, tough] = [Number(p), Number(t)];
    const parts = [];
    const d = (c.counters?.['+1/+1'] || 0) - (c.counters?.['-1/-1'] || 0);
    if (d) parts.push(`counters ${ptChange(d, d)}`);
    const a = this.attachmentBonus(c);
    const s = this.staticBonus(c);
    parts.push(...a.from, ...s.from);
    power += d + a.power + s.power;
    tough += d + a.toughness + s.toughness;
    return { printed: `${p}/${t}`, size: `${power}/${tough}`, parts };
  }

  // ---------- static effects ----------
  // Lines like "Artifact creatures you control get +2/+2", "Other Elves you
  // control get +1/+1 and have haste", "Creatures your opponents control get
  // -1/-1", "All creatures have haste" on permanents on the battlefield.
  // Conditional or temporary ones ("as long as", "until end of turn", "for
  // each", activated abilities) aren't counted.
  staticEffects() {
    // Remembered until a permanent enters, leaves, changes sides or gets a new note.
    const key = ['agent', 'human'].map(sd => {
      const board = this.s[sd].battlefield.map(c => `${c.id}:${c.note || ''}`).join(',');
      return `${this.s[sd].enduringStory}:${board}`;
    }).join('|');
    if (this.fx?.key === key) return this.fx.list;
    const out = [];
    for (const side of ['agent', 'human']) {
      this.hasStory(side);
      for (const src of this.s[side].battlefield) {
        const text = src.token ? src.tokenText || '' : this.cards?.oracle?.(src.name) || '';
        for (const raw of text.replace(/\([^)]*\)/g, '').split(/\n|(?<=\.)\s+/)) {
          let line = raw.trim().replace(/\.$/, '');
          if (this.s[side].enduringStory) line = line.replace(/^as long as you have an enduring story,\s*/i, '');
          if (!line || /:|until end of turn|as long as|for each|whenever|^when\b|^at\b|\bif\b|\bwhere\b|\bequipped\b|\benchanted\b|\btarget\b|\battacking\b|\bblocking\b|\b(?:un)?tapped\b/i.test(line)) continue;
          const m = line.match(/^(?:(?:each|all) )?(other )?(.+?) (?:(you control|your opponents control) )?(?:gets? ([+-]\d+)\/([+-]\d+)(?: and (?:has|have) (.+))?|(?:has|have) (.+))$/i);
          if (!m || /\b(?:and|or)\b/i.test(m[2])) continue;
          const words = m[2].toLowerCase().split(/[\s,]+/).filter(Boolean);
          if (!words.length || words.some((w) => !/^[a-z'-]+$/.test(w))) continue;
          const keywords = (m[6] || m[7] || '')
            .replace(/protection from (\w+) and from (\w+)/i, 'protection from $1, protection from $2')
            .split(/,\s*(?:and\s+)?|\s+and\s+/)
            .map((k) => k.trim().toLowerCase())
            .filter(Boolean);
          const scope = m[3] ? (m[3].toLowerCase() === 'you control' ? 'you' : 'opponents') : 'all';
          out.push({ source: src, side, other: !!m[1], words, scope, power: Number(m[4] || 0), toughness: Number(m[5] || 0), keywords });
        }
      }
    }
    this.fx = { key, list: out };
    return out;
  }

  // Does a static effect apply to this creature (on this side)?
  affects(eff, c, side) {
    if (!this.isCreature(c)) return false;
    if (eff.other && c.id === eff.source.id) return false;
    if (eff.scope === 'you' && side !== eff.side) return false;
    if (eff.scope === 'opponents' && side === eff.side) return false;
    const types = ` ${c.token ? c.tokenText || '' : this.cards?.typeLine(c.name) || ''} ${c.note || ''} `.toLowerCase();
    const abilities = c.token ? c.tokenText : this.cards?.oracle(c.name);
    const cost = c.token || /\bdevoid\b/i.test(abilities) ? '' : String(this.cards?.get(c.name)?.mana_cost || '').toUpperCase();
    const has = (w) => [w, w.replace(/s$/, ''), w.replace(/es$/, ''), w.replace(/ves$/, 'f'), w.replace(/ies$/, 'y'), w.replace(/ies$/, 'ie')].some((x) => x && new RegExp(`[\\s—-]${x}[\\s,]`).test(types));
    return eff.words.every((w) => {
      if (w === 'creature' || w === 'creatures') return true;
      if (w === 'token' || w === 'tokens') return !!c.token;
      if (w === 'nontoken') return !c.token;
      if (COLOR_LETTER[w]) return cost.includes(COLOR_LETTER[w]);
      if (w === 'colorless') return !c.token && !/[WUBRG]/.test(cost);
      if (w.startsWith('non') && w.length > 3) return !has(w.slice(3).replace(/^-/, ''));
      if (/\bchangeling\b/i.test(abilities) && !/^(?:artifact|enchantment|land|legendary|snow|historic|modified)s?$/.test(w)) return true;
      return has(w);
    });
  }

  // What static effects add to a creature: size, keywords, and which cards.
  staticBonus(c) {
    const out = { power: 0, toughness: 0, keywords: [], from: [] };
    const where = this.byId(c.id);
    if (!where) return out;
    for (const eff of this.staticEffects()) {
      if (!this.affects(eff, c, where.side)) continue;
      out.power += eff.power;
      out.toughness += eff.toughness;
      out.keywords.push(...eff.keywords);
      if (eff.power || eff.toughness) out.from.push(`${eff.source.name} ${ptChange(eff.power, eff.toughness)}`);
    }
    return out;
  }

  // ---------- equipment and auras ----------
  // An Equipment or Aura remembers what it's attached to (attachedTo = the
  // host's id). The host's size and keywords include what's attached to it,
  // and settleAttachments() cleans up when either one leaves the battlefield.

  attachKind(card) {
    const t = card.token ? String(card.tokenText || '').toLowerCase() : this.cards?.typeLine(card.name) || '';
    if (/\bequipment\b/.test(t)) return 'equipment';
    if (/\baura\b/.test(t)) return 'aura';
    if (/\bfortification\b/.test(t)) return 'fortification';
    return null;
  }

  // A battlefield card by exact id, on either side: { side, card }.
  byId(id) {
    for (const side of ['agent', 'human']) {
      const card = this.s[side].battlefield.find((c) => c.id === id);
      if (card) return { side, card };
    }
    return null;
  }

  attachmentsOf(card) {
    return ['agent', 'human'].flatMap((side) => this.s[side].battlefield.filter((c) => c.attachedTo === card.id));
  }

  // What's attached adds: "Equipped creature gets +2/+0 and has trample."
  // Bonuses that vary ("for each…") aren't counted.
  attachmentBonus(card) {
    const out = { power: 0, toughness: 0, keywords: [], cantAttack: null, from: [] };
    for (const a of this.attachmentsOf(card)) {
      let [p, t] = [0, 0];
      // Each hone counter on an Equipment gives +1/+0: a rule of the counter, not card text.
      if (this.attachKind(a) === 'equipment' && a.counters?.hone) p += a.counters.hone;
      const text = a.token ? a.tokenText || '' : this.cards?.oracle?.(a.name) || this.cards?.text(a.name) || '';
      for (const line of text.split(/\n|(?<=\.)\s+/)) {
        const scale = line.match(/^equipped creature gets ([+-]\d+)\/([+-]\d+) for each artifact you control\.?$/i);
        if (scale) {
          const controller = this.byId(a.id).side;
          const count = this.s[controller].battlefield.filter(c => c.token
            ? /\bartifact\b/i.test(c.tokenText) || /^(treasure|food|clue|blood|map)$/i.test(c.name)
            : this.cards?.isType(c.name, 'artifact')).length;
          p += Number(scale[1]) * count;
          t += Number(scale[2]) * count;
          continue;
        }
        const m = line.match(/^(?:equipped|enchanted) creature (?:gets ([+-]\d+)\/([+-]\d+)(?!\s+for each))?(?:\s*and)?(?:\s*has ([^.(]+))?/i);
        if (m?.[1]) {
          p += Number(m[1]);
          t += Number(m[2]);
        }
        if (m?.[3]) {
          const kw = m[3].replace(/protection from (\w+) and from (\w+)/i, 'protection from $1, protection from $2');
          out.keywords.push(...kw.split(/,\s*(?:and\s+)?|\s+and\s+/).map((k) => k.trim().toLowerCase()).filter(Boolean));
        }
        if (/^enchanted creature can.t (?:attack or )?block/i.test(line)) out.cantBlock = a.name;
        if (/^enchanted creature can't attack/i.test(line)) out.cantAttack = a.name;
      }
      out.power += p;
      out.toughness += t;
      if (p || t) out.from.push(`${a.name}${a.counters?.hone ? ` (hone ×${a.counters.hone})` : ''} ${ptChange(p, t)}`);
    }
    return out;
  }

  // The mana part of "Equip {1}{W}", or null if equip costs something else.
  equipCost(card) {
    const text = this.cards?.oracle?.(card.name) || this.cards?.text(card.name) || '';
    const m = text.match(/\bEquip\b[^{\n—]*((?:\{[^}]+\})+)/);
    return m ? m[1] : null;
  }

  // Attach an Equipment or Aura (side: whose it is). Equip is the ability:
  // sorcery speed, paid for. free: an effect or a resolving spell attached it.
  attach(ref, to, { side = 'agent', tap = [], free = false } = {}) {
    side = this.side(side);
    const mine = side === 'agent';
    const arr = this.s[side].battlefield;
    const i = this.indexOf(arr, ref);
    if (i < 0) throw new Error(`"${ref}" isn't on ${SIDE_NAME[side]} battlefield. It has: ${this.describeZone(side, 'battlefield')}`);
    const att = arr[i];
    const kind = this.attachKind(att);
    if (!kind && (att.token || this.cards?.typeLine(att.name) != null)) throw new Error(`${att.name} isn't an Equipment or an Aura, so it can't be attached.`);
    // Equipment equips its controller's creatures; an Aura can go on anything.
    let host = null;
    const hi = this.indexOf(this.s[side].battlefield, to);
    if (hi >= 0) host = { side, card: this.s[side].battlefield[hi] };
    else if (kind !== 'equipment') {
      const other = side === 'agent' ? 'human' : 'agent';
      const oi = this.indexOf(this.s[other].battlefield, to);
      if (oi >= 0) host = { side: other, card: this.s[other].battlefield[oi] };
    }
    if (!host) {
      const elsewhere = this.indexOf(this.s[side === 'agent' ? 'human' : 'agent'].battlefield, to) >= 0;
      if (elsewhere) throw new Error(`${att.name} can only equip a creature ${mine ? 'you control' : `${this.s.playerName} controls`}.`);
      throw new Error(`"${to}" isn't on the battlefield.`);
    }
    if (host.card.id === att.id) throw new Error(`${att.name} can't be attached to itself.`);
    if (kind === 'equipment' && !this.isCreature(host.card)) throw new Error(`${host.card.name} isn't a creature, so it can't be equipped.`);

    if (!free && this.hasKeyword(host.card, 'shroud')) throw new Error('Shroud prevents targeting.');
    if (kind === 'equipment' && this.hasKeyword(host.card, 'protection from artifacts'))
      throw new Error('Protection from artifacts prevents equipment.');
    let paid = '';
    const notes = [];
    if (kind === 'equipment' && !free) {
      const theirTurn = mine ? this.s.active === 'agent' : this.s.active === 'human';
      if (!theirTurn) throw new Error(`Equip only as a sorcery, on ${mine ? 'your' : `${this.s.playerName}'s`} own turn. If an effect attached it, pass free: true.`);
      const printed = this.equipCost(att);
      const cost = host.card.name === 'Dwarven Mauler'
        ? printed?.replace(/^\{(\d+)\}/, (_, n) => '{' + Math.max(0, Number(n) - 2) + '}')
        : printed;
      if (cost && !/^\{0\}$/.test(cost)) {
        if (mine) {
          if (!tap?.length) throw new Error(`Equip ${att.name} costs ${cost}: list the sources you tap in "tap".`);
          notes.push(...this.payForPlayer(cost, {tap, side, what: att.name}).notes);
          paid = ` for ${cost}`;
        } else {
          const r = this.payForPlayer(cost, { tap, what: `equip ${att.name}` });
          paid = ` for ${r.full}${r.tapped ? ` (tapped ${r.tapped})` : ''}`;
          notes.push(...r.notes);
        }
      }
    }
    const was = att.attachedTo && att.attachedTo !== host.card.id ? this.byId(att.attachedTo)?.card : null;
    att.attachedTo = host.card.id;
    if (mine) this.spotlight(att, 'attached');
    const size = this.currentPT(host.card);
    const kw = this.attachmentBonus(host.card).keywords;
    const msg = this.log(mine ? 'agent' : 'player', `attached ${att.name} (${att.id}) to ${host.card.name} (${host.card.id})${was ? `, moving it off ${was.name}` : ''}${paid}`);
    return [`${msg}.`, size || kw.length ? `${host.card.name} is now${size ? ` ${size}` : ''}${kw.length ? `${size ? ' with' : ''} ${kw.join(', ')}` : ''}.` : '', notes.length ? `Note: ${notes.join('; ')}.` : ''].filter(Boolean).join(' ');
  }

  unattach(ref, { side = 'agent' } = {}) {
    side = this.side(side);
    const arr = this.s[side].battlefield;
    const i = this.indexOf(arr, ref);
    if (i < 0) throw new Error(`"${ref}" isn't on ${SIDE_NAME[side]} battlefield.`);
    const att = arr[i];
    if (!att.attachedTo) return `${att.name} isn't attached to anything.`;
    const host = this.byId(att.attachedTo)?.card;
    delete att.attachedTo;
    return this.log(side === 'agent' ? 'agent' : 'player', `unattached ${att.name} (${att.id})${host ? ` from ${host.name}` : ''}; it stays on the battlefield`);
  }

  // State-based cleanup after every action: an Aura whose permanent left goes
  // to the graveyard; Equipment stays on the battlefield, unattached.
  settleAttachments() {
    const notes = [];
    for (let pass = 0; pass < 3; pass++) {
      let changed = false;
      for (const side of ['agent', 'human']) {
        for (const a of [...this.s[side].battlefield]) {
          if (!a.attachedTo) continue;
          const host = this.byId(a.attachedTo);
          if (host && a.name === 'Skullclamp') {
            const size = this.currentPT(host.card);
            if (size && Number(size.split('/')[1]) <= 0) {
              notes.push(this.moveCard(host.card.id, 'graveyard', {from:'battlefield', side:host.side}));
              changed = true;
            }
          }
          if (this.byId(a.attachedTo)) continue;
          changed = true;
          if (this.attachKind(a) === 'aura') {
            this.place(side, 'graveyard', this.take(side, 'battlefield', a.id));
            notes.push(this.log(side === 'agent' ? 'agent' : 'player', `${a.name} went to the graveyard: what it enchanted left the battlefield`));
          } else {
            delete a.attachedTo;
            notes.push(this.log(side === 'agent' ? 'agent' : 'player', `${a.name} stays on the battlefield, unattached`));
          }
        }
      }
      if (!changed) break;
    }
    return notes.length ? `${notes.join('. ')}.` : '';
  }

  onVampireCast(side, spell) {
    if (!this.hasSubtype(spell, 'Vampire')) return;
    const {command, battlefield} = this.s[side];
    const copies = [...command, ...battlefield].filter(c => c.name === 'Edgar Markov' && c.id !== spell.id).length;
    if (copies) this.abilityTokens(side, 'Edgar Markov', 'Vampire', 'black', copies);
  }

  resolveKrenko(side) {
    const count = this.s[side].battlefield.filter(c => this.isCreature(c) && this.hasSubtype(c, 'Goblin')).length;
    this.abilityTokens(side, 'Krenko', 'Goblin', 'red', count);
  }

  abilityTokens(side, source, name, color, count) {
    if (!count) return;
    const result = this.createTokens({name, text: `${color} ${name} creature`, power:1, toughness:1, count}, side);
    this.effectReports?.push(source + ': ' + result);
  }

  createTokens({ name, text = '', power, toughness, count = 1, tapped = false }, side = 'agent') {
    if (!Number.isSafeInteger(count) || count < 0 || count > 250) throw new Error('Use batches of 0 to 250 tokens.');
    const existing = [...this.s[side].battlefield];
    const made = [];
    for (let i = 0; i < count; i++) {
      const pt = power !== undefined ? `${power}/${toughness}` : '';
      const t = this.mk(name, 't', { token: true, tokenText: [pt, text].filter(Boolean).join(' ') });
      this.place(side, 'battlefield', t, { tapped, existing });
      made.push(t.id);
    }
    return this.log(side === 'human' ? 'player' : 'agent', `created ${made.length} ${name} token(s): ${made.join(', ')}`);
  }

  searchLibrary(name, to = 'hand', { tapped } = {}) {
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
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('Use a nonnegative whole number.');
    const top = this.s.agent.library.slice(0, Math.min(count, 20));
    this.s.inspected = top.map(c => c.id);
    return `Top ${top.length} (first = top): ${top.map((c) => `${c.id} ${c.name}${this.cards?.text(c.name) ? ` [${this.cards.text(c.name, 120)}]` : ''}`).join(' | ')}. Use arrange_top to keep, bottom, bin, or take them.`;
  }

  arrangeTop({ top = [], bottom = [], graveyard = [], hand = [], exile = [] }) {
    const inspected = this.s.inspected || [];
    const refs = [...top, ...bottom, ...graveyard, ...hand, ...exile];
    if (new Set(refs).size !== refs.length || refs.some(id => !inspected.includes(id)) ||
        inspected.some((id,i) => this.s.agent.library[i]?.id !== id)) {
      throw new Error("Can't find a unique selection in the inspected cards. Look again.");
    }
    delete this.s.inspected;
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
  changeControl(ref, to, { note, tapped } = {}) {
    const toSide = this.side(to);
    const fromSide = toSide === 'human' ? 'agent' : 'human';
    const zone = this.locate(fromSide, ref, ['battlefield', 'exile', 'graveyard', 'hand', 'command']);
    if (!zone) throw new Error(`Can't find "${ref}" among ${SIDE_NAME[fromSide]} cards.`);
    const card = this.take(fromSide, zone, ref, {controlChange: zone === 'battlefield'});
    const c = { ...card, owner: card.owner || fromSide };
    if (c.owner === toSide) delete c.owner; // going home
    if (/until end of turn/i.test(note || '')) c.returnTo = fromSide;
    this.place(toSide, 'battlefield', c, { entering: zone !== 'battlefield', tapped: tapped ?? c.tapped });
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
    const label = side === 'agent' ? 'Opponent' : this.s.playerName;
    const msg = this.log(side === 'agent' ? 'agent' : 'player', `${label} ${amount >= 0 ? 'gained' : 'lost'} ${Math.abs(amount)} life${reason ? ` (${reason})` : ''} → ${this.s[side].life}`);
    return this.s[side].life <= 0 ? `${msg}. That's 0 or less — the game is over unless something says otherwise.` : msg;
  }

  // ---------- commander damage ----------
  // 21 combat damage from the same commander is lethal (rule 903.10a), so it's
  // tracked per commander, under the commander's real name.

  // A player's commanders, wherever they are (even if the other player took one).
  commandersOf(owner) {
    const out = [];
    for (const side of ['agent', 'human'])
      for (const z of ALL_ZONES)
        for (const c of this.s[side][z] || []) if (c.commander && (c.owner || side) === owner && !out.some((o) => o.name === c.name)) out.push({ id: c.id, name: c.name });
    return out;
  }

  // Which of a player's commanders a name or card id means: "Talrand" finds
  // "Talrand, Sky Summoner".
  findCommander(owner, ref) {
    const r = String(ref ?? '').trim();
    if (!r) return null;
    const k = nameKey(r);
    const list = this.commandersOf(owner);
    return (
      list.find((c) => c.id.toLowerCase() === r.toLowerCase()) ||
      list.find((c) => nameKey(c.name) === k) ||
      list.find((c) => {
        const full = nameKey(c.name);
        const head = nameKey(c.name.split(',')[0]);
        return (k.length >= 3 && full.startsWith(k)) || (head.length >= 3 && k.startsWith(head));
      }) ||
      null
    );
  }

  // Commander damage a side has taken, per commander, with other spellings of
  // the same commander (from older games) added together.
  commanderDamageTally(side) {
    const owner = side === 'agent' ? 'human' : 'agent';
    const out = {};
    for (const [n, k] of Object.entries(this.s[side].commanderDamageTaken || {})) {
      const name = this.findCommander(owner, n)?.name || n;
      if (k) out[name] = (out[name] || 0) + k;
    }
    return out;
  }

  // Adds (or, to correct a mistake, takes away) commander damage. Returns how
  // much actually changed: it never goes below 0.
  addCommanderDamage(side, name, n) {
    const tally = this.commanderDamageTally(side);
    const before = tally[name] || 0;
    const after = Math.max(0, before + n);
    if (after) tally[name] = after;
    else delete tally[name];
    this.s[side].commanderDamageTaken = tally;
    return after - before;
  }

  commanderDamageNote(side, name) {
    const k = this.s[side].commanderDamageTaken[name] || 0;
    if (k < 21) return `Commander damage from ${name}: ${k}/21.`;
    return side === 'agent'
      ? `${name} has dealt you ${k} commander damage: that's lethal, you lose. Call end_game.`
      : `${name} has dealt ${this.s.playerName} ${k} commander damage: that's lethal, ${this.s.playerName} loses. Call end_game.`;
  }

  // Record commander damage directly: damage that was forgotten, or a
  // correction (negative). Normal combat goes through combatDamage.
  commanderDamage(to, commander, amount, { lifeAlreadyChanged = false } = {}) {
    const side = this.side(to);
    const owner = side === 'agent' ? 'human' : 'agent';
    const n = Math.trunc(Number(amount));
    if (!Number.isFinite(n) || n === 0) throw new Error('Give the damage as a whole number (negative only to correct a mistake).');
    const known = this.commandersOf(owner);
    const hit = this.findCommander(owner, commander);
    if (!hit && known.length) throw new Error(`"${commander}" isn't ${owner === 'agent' ? 'one of your commanders' : `one of ${this.s.playerName}'s commanders`}. Commanders: ${known.map((c) => c.name).join(', ')}.`);
    const name = hit?.name || String(commander).trim();
    const delta = this.addCommanderDamage(side, name, n);
    const label = side === 'agent' ? 'Opponent' : this.s.playerName;
    const what = delta >= 0 ? `took ${delta} commander damage from ${name}` : `had ${-delta} commander damage from ${name} taken off (a correction)`;
    const life = lifeAlreadyChanged || !delta ? this.log(side === 'agent' ? 'agent' : 'player', `${label} ${what} (life unchanged)`) : this.changeLife(to, -delta, delta > 0 ? `combat damage from commander ${name}` : `correcting commander damage from ${name}`);
    return `${life}. ${this.commanderDamageNote(side, name)}`;
  }

  // Combat damage to a player: each attacker that got through and what it
  // dealt. Commanders among them count toward commander damage on their own.
  combatDamage(to, hits = [], {step = 'regular', combat = 1, automatic = false} = {}) {
    if (this.s.over) throw new Error('Game already over.');
    if (!['first', 'regular'].includes(step) || !Number.isSafeInteger(combat) || combat < 1)
      throw new Error('Specify first or regular damage and a positive combat number.');
    // Persist completed hits for this turn so a retry after reload is harmless.
    const previous = this.s.damageLedger;
    const recorded = new Map(previous?.turn === this.s.turn ? previous.hits : []);
    const treasureOwners = [];
    let elves = 0;
    const repeated = [];
    const side = this.side(to);
    const from = side === 'agent' ? 'human' : 'agent';
    if (!Array.isArray(hits) || !hits.length) throw new Error('List each attacker that dealt damage and how much.');
    const parts = [];
    const fromCommanders = [];
    const poison = [];
    let total = 0;
    let gained = 0;
    let poisonTotal = 0;
    for (const h of hits) {
      const n = h?.amount;
      if (!Number.isSafeInteger(n) || n < 0) throw new Error(`Damage from ${h?.source || 'an attacker'} has to be a whole number, 0 or more.`);
      const arr = this.s[from].battlefield;
      const i = this.indexOf(arr, h?.source);
      const card = i >= 0 ? arr[i] : null;
      if (!card && /^p\d+$/i.test(h.source)) throw new Error('Missing combat creature.');
      checkHit(this,card,side,n,step,combat,automatic);
      if (!card && from === 'agent') throw new Error(`"${h?.source}" isn't on your battlefield.`);
      if (card && card.id !== h.source && arr.some(c => c.id !== card.id && c.name === card.name))
        throw new Error('Multiple attackers named ' + card.name + '. Use their distinct permanent IDs.');
      const name = card?.name || String(h?.source ?? '').trim();
      if (!name) throw new Error('Each hit needs a source: the creature that dealt the damage.');
      // The player's creatures may not all be recorded, so a name alone can
      // still be their commander.
      let commander = null;
      if (card?.commander || (card && h.commander)) commander = card.name;
      else if (!card) commander = this.findCommander(from, name)?.name || (h.commander ? name : null);
      if (!n) continue;
      const identity = card?.id || this.findCommander(from, name)?.id || nameKey(name);
      const key = JSON.stringify([side, combat, step, identity]);
      if (recorded.has(key)) {
        if (recorded.get(key) !== n) throw new Error('Conflicting damage for ' + name + ' in this step. Check the amount and use distinct permanent IDs.');
        repeated.push(name);
        continue;
      }
      recorded.set(key, n);
      if (card) for (const equipment of this.attachmentsOf(card)) {
        if (equipment.name === 'Beamtown Beatstick') treasureOwners.push(this.byId(equipment.id).side);
      }
      if (name === 'Lathril, Blade of the Elves') elves += n;
      // Infect damage to a player is poison counters, not life; toxic adds poison too.
      const infect = this.hasInfect(card, name);
      if (card ? this.hasKeyword(card, 'lifelink') : /^lifelink\b/im.test(this.cards?.oracle(name) || '')) gained += n;
      const tox = this.toxic(card, name);
      if (infect) poison.push(`${name} ${n} (infect)`);
      if (tox) poison.push(`${name} ${tox} (toxic)`);
      poisonTotal += (infect ? n : 0) + tox;
      if (!infect) {
        total += n;
        parts.push(`${name} ${n}${commander ? ' (commander)' : ''}`);
      }
      // Infect damage from a commander is still commander damage.
      if (commander) fromCommanders.push([commander, n]);
    }
    const out = [];
    if (repeated.length) out.push('Skipped already recorded damage for ' + repeated.join(', '));
    if (!total && !poisonTotal && !fromCommanders.length) return out[0] || 'No combat damage was dealt.';
    this.s.damageLedger = {turn: this.s.turn, hits: [...recorded]};
    for (const owner of treasureOwners) {
      const made = this.createTokens({name:'Treasure', text:'Artifact — Treasure'}, owner);
      if (owner === 'human' && this.s.combat) this.s.combat.beatstickTreasure = true;
      this.effectReports?.push('Beamtown Beatstick: ' + made);
    }
    if (elves) this.abilityTokens(from, 'Lathril', 'Elf Warrior', 'green', elves);
    if (gained) out.push(this.changeLife(from, gained, 'lifelink'));
    if (total) out.push(this.changeLife(to, -total, `combat damage: ${parts.join(', ')}`).replace(/\.$/, ''));
    if (poisonTotal) out.push(this.addPoison(to, poisonTotal, poison.join(', ')).replace(/\.$/, ''));
    for (const [name, n] of fromCommanders) this.addCommanderDamage(side, name, n);
    out.push(...[...new Set(fromCommanders.map(([name]) => name))].map((name) => this.commanderDamageNote(side, name)));
    return out.join('. ');
  }

  // Poison counters: 10 and that player loses. Infect damage to a player is
  // poison instead of life loss; toxic adds poison on top of the damage.
  addPoison(who, amount, reason = '') {
    const side = this.side(who);
    const n = Math.trunc(Number(amount));
    if (!Number.isFinite(n) || !n) throw new Error('Give a whole number of poison counters (negative to remove).');
    const x = this.s[side];
    x.poison = Math.max(0, (x.poison || 0) + n);
    const label = side === 'agent' ? 'Opponent' : this.s.playerName;
    const msg = this.log(side === 'agent' ? 'agent' : 'player', `${label} ${n > 0 ? 'got' : 'lost'} ${Math.abs(n)} poison counter${Math.abs(n) === 1 ? '' : 's'}${reason ? ` (${reason})` : ''} → ${x.poison}/10`);
    return x.poison >= 10 ? `${msg}. That's 10 poison counters: ${side === 'agent' ? 'you lose' : `${this.s.playerName} loses`}. Call end_game.` : msg;
  }

  // Infect, from the card's keywords, what's attached, static effects or a note.
  hasInfect(card, name) {
    const oracle = this.cards?.oracle?.(card?.name || name);
    if (card && this.hasKeyword(card, 'infect')) return true;
    if (card?.token || card?.hiddenName) return false;
    if (oracle) return /(?:^|,\s*)infect\b/im.test(oracle);
    return (this.cards?.keywords?.(card?.name || name) || []).some(k => /^infect$/i.test(k));
  }

  // "Toxic 2": poison counters on top of combat damage to a player.
  toxic(card, name) {
    const text = card?.token ? card.tokenText || '' : this.cards?.oracle?.(card?.name || name) || '';
    const base = card?.token ? text : text.split('\n').filter(line => !/:|\b(?:with|have|has|gain|gains|create)\b/i.test(line)).join(' ');
    const grants = card ? [...this.staticBonus(card).keywords, ...this.attachmentBonus(card).keywords, card.note || ''] : [];
    return [...[base, ...grants].join(' ').matchAll(/\btoxic (\d+)/gi)].reduce((n,m) => n + Number(m[1]), 0);
  }

  // change_life isn't for combat damage: that has to go through combatDamage
  // so commander damage gets counted.
  checkLifeReason(amount, reason = '') {
    if (Number(amount) < 0 && /\b(combat|attack|attacked|attacking|unblocked)\b/i.test(reason)) {
      throw new Error('Record combat damage with combat_damage (one call listing each attacker and its damage), so commander damage is counted. change_life is for everything else.');
    }
  }

  // ---------- mana ----------
  // Colors of a side's commander(s), for Command Tower and friends.
  commanderColors(side) {
    const colors = new Set();
    for (const c of this.commandersOf(side))
      for (const col of this.cards?.get(c.name)?.color_identity || []) colors.add(col);
    return [...colors];
  }

  isLand(card) {
    return this.cards?.isType(card.name, 'land') === true || /^(plains|island|swamp|mountain|forest|wastes)$/i.test(card.name);
  }

  hasSubtype(card, type) {
    if (!type || card.hiddenName) return false;
    const text = card.token ? [card.name, card.tokenText].join(' ') : this.cards?.typeLine(card.name)?.split('//')[0].split('—')[1];
    return (text || '').toLowerCase().split(/[\s,]+/).includes(type.toLowerCase()) ||
      /^changeling\b/im.test(card.token ? card.tokenText : this.cards?.oracle(card.name) || '');
  }

  // Mana types a land could produce ignore tap status and activation costs.
  // Stop cycles between Reflecting Pools and Exotic Orchards.
  landManaTypes(side, visited = new Set()) {
    const types = new Set();
    const other = side === 'agent' ? 'human' : 'agent';
    for (const c of this.s[side].battlefield) {
      if (!this.isLand(c) || visited.has(c.id) || c.name === 'Reflecting Pool') continue;
      const opts = manaOptions(c, {
        cards: this.cards, identity: this.commanderColors(side),
        opponentColors: () => this.landManaTypes(other, new Set([...visited, c.id])).filter(t => t !== 'C'),
      });
      for (const opt of opts || []) for (const t of opt.units.flat()) types.add(t);
    }
    return [...types];
  }

  amberColors(board) {
    const colors = new Set();
    for (const c of board) {
      const type = c.token ? c.tokenText : this.cards?.typeLine(c.name)?.split('//')[0];
      if (!/\blegendary\b/i.test(type) || !/\b(creature|planeswalker)\b/i.test(type)) continue;
      if (c.token) {
        for (const [color, letter] of Object.entries(COLOR_LETTER))
          if (type.toLowerCase().split(/\W+/).includes(color)) colors.add(letter);
      } else {
        const data = this.cards.get(c.name);
        const fallback = /^devoid\b/im.test(data.oracle_text) ? [] : data.mana_cost.match(/[WUBRG]/g) || [];
        for (const color of data.colors ?? fallback) colors.add(color);
      }
    }
    return [...colors];
  }

  // What a side could tap for mana right now: [{ id, name, options, creature }].
  manaSources(side, { exclude = [], only = null, spell = null } = {}) {
    const other = side === 'human' ? 'agent' : 'human';
    const board = this.s[side].battlefield;
    const tron = ['Mine', 'Tower', 'Power Plant'].every(part => board.some(c => c.name === "Urza's " + part));
    const grants = ['agent', 'human'].flatMap(owner => this.s[owner].battlefield.filter(c =>
      c.name === 'Gemhide Sliver' || (owner === side && c.name === 'Manaweft Sliver')));
    const ctx = {
      tron,
      countCreatures: type => board.filter(c => this.isCreature(c) && this.hasSubtype(c, type)).length,
      cards: this.cards,
      identity: this.commanderColors(side),
      // Exotic Orchard: whatever the other side's lands could make.
      opponentColors: () => this.landManaTypes(other).filter(t => t !== 'C'),
    };
    const out = { sources: [], unknown: [], tapped: 0 };
    for (const c of this.s[side].battlefield) {
      if (exclude.includes(c.id) || (only && !only.includes(c.id))) continue;
      if (c.hiddenName) continue;
      if (c.name === 'Temple of the False God' && board.filter(land => this.isLand(land)).length < 5) continue;
      let options = manaOptions(c, ctx);
      if (c.name === 'Mox Amber' || c.name === 'Reflecting Pool') {
        const colors = c.name === 'Mox Amber' ? this.amberColors(board) : this.landManaTypes(side);
        options = colors.length ? [{ units: [colors], tap: true }] : [];
      }
      if (spell !== null && options) {
        const casting = {name: spell};
        if (c.name === 'Giada, Font of Hope' && (!spell || !this.hasSubtype(casting, 'Angel'))) options = [];
        if (c.name === 'Cavern of Souls') {
          const type = c.note?.trim().replace(/^(?:chosen (?:type|creature type)|type)[: ]+\s*/i, '');
          if (!spell || !this.isCreature(casting) || !this.hasSubtype(casting, type))
            options = options.filter(o => o.units.flat().includes('C'));
        }
      }
      if (options === null) {
        // A card we can't look up. If the player says they tapped it, believe them.
        if (only) options = [{ units: [['W', 'U', 'B', 'R', 'G', 'C']], tap: true, caveat: "couldn't read its text" }];
        else {
          out.unknown.push(c.name);
          continue;
        }
      }
      const creature = this.isCreature(c);
      if (grants.length && creature && /\b(?:sliver|changeling)\b/i.test(c.token ? c.tokenText : this.cards?.typeLine(c.name) + ' ' + (this.cards?.oracle(c.name)?.match(/^changeling\b/im)?.[0] || '')))
        options.push({units:[['W','U','B','R','G']], tap:true});
      options = options.filter(o => !o.life || o.life <= this.s[side].life);
      if (!options.length) continue;
      // Tapped, or a creature that just arrived: only abilities without {T} still work.
      if (c.tapped || (creature && this.isSick(c))) {
        if (c.tapped) out.tapped++;
        options = options.filter((o) => o.tap === false);
        if (!options.length) continue;
      }
      if (/^snow-covered /i.test(c.name) || /\bsnow\b/i.test(this.cards?.typeLine(c.name) || ''))
        options = options.map(o => ({...o, units:o.units.map(unit => [...unit, 'S'])}));
      out.sources.push({ id: c.id, name: c.name, options, creature, stays: !!this.doesntUntap(c) });
    }
    if (!out.sources.some(s => s.options.some(o => !o.input))) out.sources = [];
    return out;
  }

  // "Untapped mana: 5 — Plains {W}, Sol Ring {C}{C}, …" for the snapshots.
  manaLine(side) {
    const pool = this.manaSources(side);
    if (!pool.sources.length && !pool.tapped) return null;
    const n = pool.sources.reduce((k, src) => k + Math.max(...src.options.map((o) => o.units.length - (o.input || 0))), 0);
    const list = pool.sources.map(sourceSummary).join(', ');
    return `  Untapped mana: ${n}${n ? ` — ${list}` : ''}${pool.tapped ? ` (${pool.tapped} source${pool.tapped > 1 ? 's' : ''} tapped)` : ''}`;
  }

  // The printed mana cost of a card, or of the face being cast ("Fire // Ice").
  printedCost(name) {
    const c = this.cards?.get(name);
    if (!c) return null;
    const face = c.faces?.find((f) => f.name.toLowerCase() === String(name).toLowerCase().trim());
    return face ? face.mana_cost || '' : String(c.mana_cost || '').split(' // ')[0];
  }

  spellDiscount(side, spell, spellId) {
    if (!spell) return 0;
    const cast = {name: spell};
    const {battlefield, command} = this.s[side];
    let discount = 0;
    for (const source of [...battlefield, ...command]) {
      if (source.id === spellId) continue;
      if (source.name === 'The Ur-Dragon' && this.hasSubtype(cast, 'Dragon')) discount++;
      if (command.includes(source)) continue;
      const text = source.token ? source.tokenText : this.cards?.oracle?.(source.name);
      for (const m of (text || '').matchAll(/^([a-z-]+) spells you cast cost \{(\d+)\} less to cast\./gim)) {
        if (/^(artifact|creature|enchantment|instant|sorcery|planeswalker|colorless|legendary|noncreature|nonartifact)$/i.test(m[1])) continue;
        if (this.hasSubtype(cast, m[1])) discount += Number(m[2]);
      }
    }
    return discount;
  }

  // The player pays `costStr`: pick their sources (or use the ones they
  // named), tap them, or throw an error that says what's missing.
  payForPlayer(costStr, { side = 'human', tap, x, tax = 0, spell = '', discount = 0, what = 'that', exclude = [] } = {}) {
    const h = this.s[side];
    const who = side === 'human' ? this.s.playerName : 'Opponent';
    if (costStr === '' || (costStr && !/^(?:\{[^{}]+\}\s*)+$/.test(costStr))) throw new Error('Use mana symbols like {2}{G}.');
    if (x != null && (!Number.isSafeInteger(x) || x < 0)) throw new Error('Invalid X.');
    const cost = parseCost(costStr);
    if (cost.x && (x === undefined || x === null)) throw new Error(`${what} has X in its cost (${costStr}). Ask ${who} what X is, then pass x.`);
    let only = null;
    if (tap?.length) {
      only = tap.map((ref) => {
        const i = this.indexOf(h.battlefield, ref);
        if (i < 0) throw new Error(`"${ref}" isn't on ${who}'s battlefield in your record. It has: ${this.describeZone(side, 'battlefield')}`);
        const c = h.battlefield[i];
        if (c.tapped) throw new Error(`${c.name} (${c.id}) is already tapped in your record. If that's wrong, untap it with player_permanent update, then try again.`);
        return c.id;
      });
    }
    const pool = this.manaSources(side, { exclude, only, spell });
    const reduction = Math.min(discount, cost.generic + tax + cost.x * (x || 0));
    const plan = planPayment(cost, pool.sources, { x: x || 0, tax: tax - reduction });
    const full = `${costStr || '{0}'}${tax ? ` plus {${tax}} commander tax` : ''}${cost.x ? ` with X=${x}` : ''}${reduction ? ` less {${reduction}}` : ''}`;
    if (!plan.ok) {
      const have = pool.sources.length ? pool.sources.map(sourceSummary).join(', ') : 'none';
      const scope = only ? 'The sources they named make' : 'Their untapped mana in your record';
      const unread = pool.unknown.length ? ` Couldn't read: ${pool.unknown.join(', ')}.` : '';
      throw new Error(
        `${who} can't pay for ${what}: it costs ${full}, and ${plan.reason}. ${scope}: ${have}${pool.tapped ? ` (${pool.tapped} more already tapped)` : ''}.${unread} ` +
          `Tell ${who} they don't have enough mana for it and don't record the spell. If your record is wrong (a land you never recorded, something that should be untapped), fix it with player_permanent and try again. If the cost is reduced or different, pass cost; if it's free, pass free=true.`,
      );
    }
    const notes = [];
    const lifeCost = plan.life + plan.taps.reduce((sum,t) => sum + t.life, 0);
    if (lifeCost > h.life) throw new Error(who + " can't pay " + lifeCost + ' life.');
    for (const t of plan.taps) {
      const i = h.battlefield.findIndex((c) => c.id === t.id);
      if (t.sacrifice) {
        const gone = this.place(side, 'graveyard', h.battlefield.splice(i, 1)[0]);
        notes.push(gone || `${t.name} was sacrificed`);
      } else h.battlefield[i].tapped = true;
      if (t.life) notes.push(this.changeLife(side, -t.life, 'life paid for ' + t.name));
      if (t.pain) notes.push(this.changeLife(side, -t.pain, 'damage from ' + t.name));
      if (t.caveat) notes.push(`assumed ${t.name}'s mana works for this (${t.caveat})`);
    }
    if (plan.life) {
      this.changeLife(side, -plan.life, 'paid Phyrexian mana with life');
      notes.push(`paid ${plan.life} life for Phyrexian mana`);
    }
    if (plan.floating) notes.push(`${plan.floating} mana left over`);
    const tapped = plan.taps.map((t) => `${t.name} ${t.mana}`).join(', ');
    return { tapped, notes, full, reduction };
  }

  // The player casts a spell: pay for it, then put it where it goes.
  playerCast(name, { from, tap, x, cost, free = false, resolvesTo, targets, note, stage } = {}) {
    const h = this.s.human;
    const who = this.s.playerName;
    if (!name) throw new Error('card is required.');
    const morph = /\bface[ -]down\b/i.test(note || '') || name === 'Face-down creature';
    if (morph) {
      cost ??= '{3}';
      note = 'face down';
      from ??= 'hand';
    }
    const known = this.cards?.get(name);
    const face = known?.faces?.find((f) => f.name.toLowerCase() === String(name).toLowerCase().trim());
    const cardName = face?.name || known?.name || String(name).trim();
    if (!morph && this.cards?.isType(cardName, 'land') === true) throw new Error(`${cardName} is a land: lands are played, not cast. Record it with player_permanent add.`);
    const inCommand = this.indexOf(h.command, name);
    if (!from && inCommand < 0) {
      // Their commander, but not in the command zone: it can't be in their hand.
      for (const z of ['battlefield', 'graveyard', 'exile']) {
        const c = h[z].find((x) => x.commander && x.name.toLowerCase() === cardName.toLowerCase());
        if (c) throw new Error(`${c.name} is ${who}'s commander and it's ${z === 'battlefield' ? 'on the battlefield' : `in their ${z}`} (${c.id}), not the command zone. If they're casting it from there, pass from.`);
      }
    }
    from = from || (inCommand >= 0 ? 'command' : 'hand');
    let card = null;
    if (from === 'command') {
      if (inCommand < 0) throw new Error(`${name} isn't in ${who}'s command zone. Command zone: ${this.describeZone('human', 'command')}`);
      card = h.command[inCommand];
    } else if (['graveyard', 'exile'].includes(from)) {
      const i = this.indexOf(h[from], name);
      if (i >= 0) card = h[from][i];
      if (from === 'exile' && (!card || nameKey(card.name) !== nameKey(cardName)))
        throw new Error('No matching card in exile. Confirm the exiled card before recording it with player_info.');
    }
    const printed = this.printedCost(cardName);
    if (!free && cost === undefined && printed === null) throw new Error(`I don't know ${cardName}'s mana cost. Call lookup_card first, or pass cost.`);
    const tax = from === 'command' && card?.commander ? this.commanderTax('human', card.name) : 0;
    let paid = 'without paying its mana cost';
    let notes = [];
    if (!free || tax) {
      const discount = cost === undefined ? this.spellDiscount('human', cardName, card?.id) : 0;
      const r = this.payForPlayer(free ? '{0}' : cost ?? printed, { tap, x, tax, discount, spell: morph ? '' : cardName, what: morph ? 'face-down creature' : cardName });
      paid = r.tapped ? `paid ${r.full}: tapped ${r.tapped}` : `paid ${r.full}`;
      notes = r.notes;
    }
    if (card) this.take('human', from, card.id);
    const c = card || this.mk(cardName, 'p');
    if (from === 'command' && card?.commander) h.commanderCasts[card.name] = (h.commanderCasts[card.name] || 0) + 1;
    if (morph) {
      c.hiddenName = c.name;
      c.name = 'Face-down creature';
    }
    const isPermanent = morph || (this.cards?.isType(cardName, 'instant') !== true && this.cards?.isType(cardName, 'sorcery') !== true);
    const dest = resolvesTo || (isPermanent ? 'battlefield' : 'graveyard');
    const flashback = from === 'graveyard' && /\bflashback\b/i.test(note || '');
    const finalZone = flashback ? 'exile' : dest === 'countered' ? 'graveyard' : dest;
    this.onVampireCast('human', c);
    if (stage) {
      if (from === 'hand') this.leftHand(cardName);
      return stage(c,finalZone,flashback,paid);
    }
    const extra = this.place('human', finalZone, c);
    if (from === 'hand') this.leftHand(cardName);
    const t = targets ? ` targeting ${targets}` : '';
    const msg = this.log('player', `cast ${c.name}${t}${dest === 'countered' ? ' — it was countered' : ''}${note ? ` (${note})` : ''}; ${paid}`);
    return [`${msg}.`, `→ ${finalZone}${dest === 'battlefield' ? ` as ${c.id}` : ''}.`, extra, notes.length ? `Note: ${notes.join('; ')}.` : ''].filter(Boolean).join(' ');
  }

  // The player pays mana for an ability, a ward cost, a tax…
  playerPay(costStr, { forWhat, card, tapSelf = false, tap } = {}) {
    const h = this.s.human;
    let self = null;
    if (card) {
      const i = this.indexOf(h.battlefield, card);
      if (i < 0) throw new Error(`"${card}" isn't on ${this.s.playerName}'s battlefield. It has: ${this.describeZone('human', 'battlefield')}`);
      self = h.battlefield[i];
      if (tapSelf && self.tapped) throw new Error(`${self.name} is already tapped.`);
      if (tapSelf && this.isSick(self)) throw new Error(`${self.name} came in this turn, so it can't use {T} abilities yet.`);
    }
    const what = forWhat || (self ? `${self.name}'s ability` : 'that');
    const r = this.payForPlayer(costStr, { tap, what, exclude: tapSelf && self ? [self.id] : [] });
    if (tapSelf && self) {
      self.tapped = true;
      if (self.name === 'Krenko, Mob Boss') this.resolveKrenko('human');
    }
    const msg = this.log('player', `paid ${r.full} for ${what}${r.tapped ? `: tapped ${r.tapped}` : ''}${tapSelf && self ? ` and ${self.name}` : ''}`);
    return [`${msg}.`, r.notes.length ? `Note: ${r.notes.join('; ')}.` : ''].filter(Boolean).join(' ');
  }

  // ---------- the player's (paper) side ----------
  playerPermanent({ action, name, id, to = 'graveyard', tapped, note, count = 1, token = false, from }) {
    const h = this.s.human;
    if (action === 'add') {
      if (!Number.isSafeInteger(count) || count < 0 || count > 250) throw new Error('Use batches of 0 to 250 permanents.');
      if (!count) return 'No permanents added.';
      if (!name) throw new Error('name is required to add a permanent.');
      if (!token && ['graveyard', 'exile'].includes(from)) {
        const i = this.indexOf(h[from], id || name);
        if (i >= 0 || id) {
          if (i < 0 || h[from][i].name.toLowerCase() !== name.toLowerCase() || count !== 1)
            throw new Error('Select one matching card from ' + from);
          const card = this.take('human', from, h[from][i].id);
          this.place('human', 'battlefield', card, { tapped });
          if (note) h.battlefield.at(-1).note = note;
          return this.log('player', card.name + ' returned from ' + from + ' as ' + card.id);
        }
      }
      const fromCommand = this.indexOf(h.command, name);
      if (fromCommand >= 0 && !token) {
        const c = h.command.splice(fromCommand, 1)[0];

        this.place('human', 'battlefield', c, { tapped });
        if (note) h.battlefield[h.battlefield.length - 1].note = note;
        return this.log('player', `put commander ${c.name} onto the battlefield as ${c.id} without casting`);
      }
      const existing = [...h.battlefield];
      const ids = [];
      const n = count;
      for (let i = 0; i < n; i++) {
        const c = this.mk(name, 'p', token ? { token: true, tokenText: note || name } : {});
        this.place('human', 'battlefield', c, { tapped, existing });
        if (note) h.battlefield[h.battlefield.length - 1].note = note;
        ids.push(c.id);
      }
      // A land they played came from their hand; anything else, only if they say so.
      const fromHand = from ? from === 'hand' : !token && this.isLand({ name });
      if (fromHand) this.leftHand(name, n);
      const msg = this.log('player', `${name}${n > 1 ? ` ×${n}` : ''} entered the battlefield (${ids.join(', ')})${fromHand ? ' from their hand' : ''}`);
      return fromHand ? `${msg}. ${h.handCount ?? '?'} cards left in their hand.` : msg;
    }
    const ref = id || name;
    if (action === 'remove') {
      const card = this.take('human', 'battlefield', ref);
      if (card.hiddenName === 'Face-down creature' && id && name && name !== card.name) card.hiddenName = name;
      const extra = this.place('human', to, card);
      return [this.log('player', `${card.name} left the battlefield → ${to}`), extra].filter(Boolean).join(' ');
    }
    if (action === 'update') {
      const i = this.indexOf(h.battlefield, ref);
      if (i < 0) throw new Error(`"${ref}" isn't on the player's battlefield. It has: ${this.describeZone('human', 'battlefield')}`);
      if (tapped !== undefined) this.setTapState(h.battlefield[i], tapped);
      if (note !== undefined) h.battlefield[i].note = note || undefined;
      return `Updated ${h.battlefield[i].name}.`;
    }
    throw new Error('action must be add, remove, or update.');
  }

  playerInfo({ hand_count, drew, discarded, graveyard_add, exile_add, note, enduring_story }) {
    const h = this.s.human;
    const out = [];
    if (enduring_story === true) {
      h.enduringStory = true;
      out.push('enduring story for the rest of the game');
    }
    if (drew) {
      this.joinedHand(null, Math.trunc(drew));
      out.push(`drew ${drew}`);
    }
    for (const n of discarded || []) {
      this.place('human', 'graveyard', this.mk(n, 'p'));
      this.leftHand(n);
    }
    if (discarded?.length) out.push(`discarded ${discarded.join(', ')}`);
    if (hand_count !== undefined) {
      h.handCount = hand_count;
      out.push(`hand size ${hand_count}`);
    } else if (drew || discarded?.length) out.push(`${h.handCount} cards in hand now`);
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
    const h = this.s.human;
    h.privateHand = names.map((n) => String(n).trim()).filter(Boolean).slice(0, 30);
    // They may list only some of their cards, so the list can raise the count
    // but never lower it: draws, plays and discards keep the count.
    if (typeof h.handCount === 'number') h.handCount = Math.max(h.handCount, h.privateHand.length);
    return h.privateHand;
  }

  // The player's hand is a count, plus the names they listed for the coach.
  // A card left it: one fewer, and off their list if it's there.
  leftHand(name, n = 1) {
    const h = this.s.human;
    if (typeof h.handCount === 'number') h.handCount = Math.max(0, h.handCount - n);
    for (let k = 0; k < n; k++) {
      const i = (h.privateHand || []).findIndex((x) => nameKey(x) === nameKey(name));
      if (i >= 0) h.privateHand.splice(i, 1);
    }
  }

  // A card joined it: drawn (name unknown) or returned (added to their list,
  // if they keep one).
  joinedHand(name, n = 1) {
    const h = this.s.human;
    if (typeof h.handCount === 'number') h.handCount += n;
    if (name && h.privateHand?.length) for (let k = 0; k < n; k++) h.privateHand.push(name);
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
    const recent = s.log.slice(-14).map((l) => `  R${roundOf(l.turn)} ${l.who === 'agent' ? 'opponent' : l.who}: ${l.text}`).join('\n') || '  (nothing yet)';
    return [
      `Round ${roundOf(s.turn)} — ${whose}`,
      this.pendingSummary(),
      `${s.playerName.toUpperCase()} (the player you're coaching): life ${h.life}${this.hasStory('human') ? ' | enduring story' : ''}${h.poison ? ` | poison ${h.poison}/10` : ''} | commander tax: ${tax('human')}`,
      `  Hand (private, shown only to you):\n${hand}`,
      this.zoneBlock('Command zone', h.command),
      this.zoneBlock('Battlefield', h.battlefield, { sick: true }),
      this.manaLine('human'),
      this.zoneBlock('Graveyard', h.graveyard, { namesOnly: true }),
      `OPPONENT (${a.deckName}): life ${a.life}${this.hasStory('agent') ? ' | enduring story' : ''}${a.poison ? ` | poison ${a.poison}/10` : ''} | hand ${a.hand.length} cards (hidden) | library ${a.library.length} | commander tax: ${tax('agent')}`,
      this.zoneBlock('Command zone', a.command),
      this.zoneBlock('Battlefield', a.battlefield, { sick: true }),
      this.manaLine('agent'),
      this.zoneBlock('Graveyard', a.graveyard, { namesOnly: true }),
      this.zoneBlock('Exile', a.exile, { namesOnly: true }),
      `Recent log:\n${recent}`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  endGame(winner, summary) {
    if (this.s.over) {
      if (winner !== this.s.winner) throw new Error('Game already over.');
      return 'Game already recorded.';
    }
    this.s.over = true;
    this.s.winner = winner;
    this.s.summary = summary;
    const who = winner === 'agent' ? 'the Opponent (you)' : winner === 'player' ? this.s.playerName : 'draw';
    return this.log('game', `game over — winner: ${who}. ${summary || ''}`);
  }

  pendingSummary() {
    const spells = (this.s.stack || []).map(({card,target,side,entryChoice}) => ({id:card.id,name:card.name,target,side,entryChoice}));
    return 'Pending spells (last resolves first): '+JSON.stringify(spells)+' Combat: '+JSON.stringify(this.s.combat || null);
  }

  // Every card name in this game (for refreshing the card cache).
  allNames() {
    const names = new Set((this.s.stack || []).map(spell => spell.card.name));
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
    const summoningSick = sick && this.isSick(card);
    if (summoningSick) flags.push('summoning sick');
    if (card.token) flags.push(`token${card.tokenText ? `: ${card.tokenText}` : ''}`);
    if (card.counters) flags.push(`counters: ${countersText(card.counters)}`);
    const on = this.attachmentsOf(card);
    if (on.length) flags.push(on.map((a) => `${this.attachKind(a) === 'aura' ? 'enchanted by' : 'equipped with'} ${a.id} ${a.name}`).join(', '));
    const size = this.sizeBreakdown(card);
    if (size && size.size !== size.printed) flags.push(`now ${size.size} (printed ${size.printed}; ${size.parts.join(', ')})`);
    const granted = [...new Set([...this.attachmentBonus(card).keywords, ...this.staticBonus(card).keywords])];
    if (granted.length) flags.push(`has ${granted.join(', ')}`);
    if (card.attachedTo) {
      const host = this.byId(card.attachedTo)?.card;
      if (host) flags.push(`attached to ${host.id} ${host.name}`);
    }
    if (card.note) flags.push(card.note);
    if (flags.length) bits.push(`(${flags.join('; ')})`);
    if (sick && !summoningSick && this.isCreature(card))
      bits.push(this.hasKeyword(card,'haste') ? '(has haste)' : '(controlled since turn start)');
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
      Object.entries(this.commanderDamageTally(side))
        .map(([n, k]) => `${n} ${k}/21`)
        .join(', ') || 'none';
    const whose = s.active === 'agent' ? 'YOUR turn' : s.active === 'human' ? `${s.playerName}'s turn` : 'pre-game';
    const who = (w) => (w === 'agent' ? 'you' : w === 'player' ? s.playerName : w);
    const recent = s.log.slice(-14).map((l) => `  R${roundOf(l.turn)} ${who(l.who)}: ${l.text}`).join('\n') || '  (nothing yet)';
    return [
      `Round ${roundOf(s.turn)} — ${whose}${s.active === 'agent' ? ` — land drop ${s.landPlayed ? 'USED' : 'available'}` : ''}${s.bottomOwed ? ` — you still owe ${s.bottomOwed} card(s) to the bottom (mulligan)` : ''}${s.over ? ` — GAME OVER (winner: ${s.winner === 'agent' ? 'you' : s.winner})` : ''}`,
      this.pendingSummary(),
      `YOU (the Opponent, ${a.deckName}): life ${a.life}${this.hasStory('agent') ? ' | enduring story' : ''}${a.poison ? ` | poison ${a.poison}/10` : ''} | hand ${a.hand.length} | library ${a.library.length} | commander tax: ${tax('agent')} | commander damage taken: ${cmdDmg('agent')}`,
      this.zoneBlock('Command zone', a.command),
      this.zoneBlock('Battlefield', a.battlefield, { sick: true }),
      ...a.battlefield.filter(c => c.hiddenName).map(c => 'Private face-down identity (do not reveal): ' + c.id + ' ' + c.hiddenName),
      this.manaLine('agent'),
      this.zoneBlock('Hand (hidden from the player)', a.hand),
      this.zoneBlock('Graveyard', a.graveyard, { namesOnly: true }),
      this.zoneBlock('Exile', a.exile, { namesOnly: true }),
      `${s.playerName.toUpperCase()} (paper cards, as reported): life ${h.life}${this.hasStory('human') ? ' | enduring story' : ''}${h.poison ? ` | poison ${h.poison}/10` : ''} | hand ${h.handCount ?? '?'} | commander tax: ${tax('human')} | commander damage taken: ${cmdDmg('human')}`,
      this.zoneBlock('Command zone', h.command),
      this.zoneBlock('Battlefield', h.battlefield, { sick: true }),
      this.manaLine('human'),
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
      counters: c.counters,
      ...(() => {
        const b = this.sizeBreakdown(c);
        return { pt: b && b.size !== b.printed ? b.size : null, size: b?.size ?? null, printed: b?.printed ?? null, sizeFrom: b?.parts || [] };
      })(), // pt: shown on the card when it isn't the printed size
      oracle: c.token ? c.tokenText || '' : this.cards?.oracle?.(c.name) || '', // for learning mode
      grantedKeywords: [...this.attachmentBonus(c).keywords, ...this.staticBonus(c).keywords, ...Object.keys(c.counters || {})],
      keywords: [...new Set([...(c.token ? [] : this.cards?.keywords?.(c.name) || []), ...this.attachmentBonus(c).keywords, ...this.staticBonus(c).keywords])],
      attachedTo: c.attachedTo ? (({ card }) => ({ id: card.id, name: card.name }))(this.byId(c.attachedTo) || { card: { id: c.attachedTo, name: '?' } }) : null,
      attachments: this.attachmentsOf(c).map((a) => ({ id: a.id, name: a.name, kind: this.attachKind(a) || 'equipment' })),
      token: !!c.token,
      tokenText: c.tokenText,
      sick: this.isSick(c),
      text: c.token ? c.tokenText : this.cards?.text(c.name, 400),
      type: this.cards?.typeLine(c.name) || '',
      isLand: this.isLand(c),
      image: c.token ? null : this.cards?.image(c.name) || null,
    });
    const side = (x, isAgent) => ({
      deckName: x.deckName,
      enduringStory: this.hasStory(isAgent ? 'agent' : 'human'),
      life: x.life,
      poison: x.poison || 0,
      handCount: isAgent ? x.hand.length : x.handCount,
      libraryCount: isAgent ? x.library.length : undefined,
      battlefield: x.battlefield.map(pub),
      graveyard: x.graveyard.map(pub),
      exile: x.exile.map(pub),
      command: x.command.map((c) => ({ ...pub(c), tax: this.commanderTax(isAgent ? 'agent' : 'human', c.name) })),
      commanderDamageTaken: this.commanderDamageTally(isAgent ? 'agent' : 'human'),
      commanders: this.commandersOf(isAgent ? 'agent' : 'human').map((c) => c.name),
      hand: isAgent && reveal ? x.hand.map(pub) : undefined,
      openMana: (() => {
        const pool = this.manaSources(isAgent ? 'agent' : 'human');
        return pool.sources.reduce((k, src) => k + Math.max(...src.options.map((o) => o.units.length - (o.input || 0))), 0);
      })(),
      recentSpells: isAgent
        ? (x.recentSpells || []).map((sp) => ({ ...sp, image: this.cards?.image(sp.name) || null, text: this.cards?.text(sp.name, 600) || '' }))
        : undefined,
      privateHand: isAgent ? undefined : (x.privateHand || []).map((n, i) => ({ id: `h${i}`, name: n, image: this.cards?.image(n) || null, text: this.cards?.text(n, 400) || '' })),
    });
    return {
      id: s.id,
      playerName: s.playerName,
      coaching: s.coaching,
      persona: s.persona,
      turn: s.turn,
      round: roundOf(s.turn),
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
