import { cast, resolveTop } from './stack.js';
import { declareBlocks, resolveCombat } from './combat.js';
// Tools Claude uses to play. Every change to the Opponent's cards goes
// through the engine, so the game state can't drift from what Claude says.
const str = (description) => ({ type: 'string', description });
const num = (description) => ({ type: 'integer', description });
const bool = (description) => ({ type: 'boolean', description });
const list = (description) => ({ type: 'array', items: { type: 'string' }, description });
const zone = (description, extra = []) => ({
  type: 'string',
  enum: ['hand', 'battlefield', 'graveyard', 'exile', 'command', 'library', ...extra],
  description,
});
const tool = (name, description, properties = {}, required = []) => ({
  name,
  description,
  input_schema: { type: 'object', properties, required },
});

export const TOOLS = [
  tool('resolve_top','Resolve the top spell after priority passes. Apply its effects only if resolved. Counterspell and Aura attachment are automatic.'),
  tool('declare_blocks','Record all legal blocks in assignment order. Use [] for none.',{
    blocks:{type:'array',items:{type:'object',properties:{attacker:str('ID'),blocker:str('ID')},required:['attacker','blocker']}}
  },['blocks']),
  tool('resolve_combat','Apply one combat damage step automatically including creature deaths and lifelink.'),
  tool('player_attack','Declare recorded player attackers against you.',{attackers:list('IDs'),combat:num('Combat number')},['attackers']),
  // --- turn structure ---
  tool('start_my_turn', 'Begin YOUR turn: untaps your permanents and draws a card (no draw on turn 1 of the game). Call this when the player passes the turn to you.', {
    skip_draw: bool('Skip the draw step because a card says so.'),
  }),
  tool('end_my_turn', 'End your turn and hand it to the player. Call after your second main phase / end step.'),
  tool('mulligan', 'Shuffle your hand back and draw a new 7 (London mulligan; first one is free in Commander). Only before the game starts.'),
  tool('put_on_bottom', 'Put cards from your hand on the bottom of your library (after a mulligan).', { cards: list('Card ids from your hand.') }, ['cards']),

  // --- your cards ---
  tool('draw_cards', 'Draw extra cards because an effect tells you to (not the normal draw step — start_my_turn does that).', { count: num('How many.') }, ['count']),
  tool('play_land', 'Play a land from your hand (one per turn).', {
    card: str('Card id (e.g. c12) or exact name.'),
    tapped: bool('Enters tapped.'),
    extra: bool('True only if a card lets you play an additional land this turn.'),
  }, ['card']),
  tool('cast_spell', 'Cast a spell. Moves it from hand (or command zone for your commander; tax is tracked automatically) to where it resolves. Tap the mana sources you pay with.', {
    cost: str('Adjusted mana cost in braces only for alternative costs or reductions. Explain in note.'),
    free: bool('Only if an effect waives the mana cost. Tax still applies.'),
    x: num('Chosen X value.'),
    card: str('Card id or exact name.'),
    from: zone('Where you cast it from. Default: hand, then command zone.'),
    tap: list('Ids of lands/mana rocks/dorks you tap to pay for it.'),
    pending: bool('Hold on stack for responses.'),
    permission: bool('Only when an effect explicitly allows casting at this time.'),
    targets: str('What it targets, in plain words (e.g. "p7 Rhystic Study").'),
    resolves_to: zone('Where it ends up. Default: battlefield for permanents, graveyard for instants/sorceries. Use "countered" if it was countered.', ['countered']),
    note: str('Anything worth logging (X value, modes chosen, kicker).'),
    attach_to: str('For an Aura: the permanent it enchants (id or name). It gets attached as it resolves.'),
  }, ['card']),
  tool('turn_face_up', 'Turn a face-down creature face up, preserving attachments and counters.', {
    side: str('player for a paper creature, otherwise agent.'), name: str('Newly revealed name of an anonymous paper creature.'),
    card: str('Permanent ID.'), cost: str('Mana cost to turn up, or {0} for a free effect.'), tap: list('Sources to tap.'),
  }, ['card','cost']),
  tool('activate_ability', 'Activate an ability of one of your cards (including mana abilities if they matter, equip, loot, sacrifice outlets).', {
    card: str('Card id or name.'),
    tap_self: bool('The cost includes {T} for this card.'),
    tap: list('Other permanents you tap to pay.'),
    description: str('What the ability does / what you chose.'),
  }, ['card']),
  tool('attack', 'Only for your own attackers on the agent turn. Use player_attack for the human. Taps them (unless they have vigilance) and checks summoning sickness. Then ask the player how they block and WAIT for the answer.', {
    combat: num('Combat number, default 1'),
    attackers: list('Ids of attacking creatures.'),
    target: str('Who/what is attacked (default: the player; or a planeswalker id).'),
  }, ['attackers']),
  tool('move_card', 'Move a card between zones for anything else: creature dies, sacrifice, bounce, exile, reanimate, discard, mill. Works on the player\'s recorded cards too with side="player".', {
    keep_zone: bool('True if the owner chooses to leave the commander in its destination instead of command.'),
    card: str('Card id or name.'),
    to: zone('Destination zone.'),
    from: zone('Where it is now (needed if it is in your library).'),
    position: { type: 'string', enum: ['top', 'bottom'], description: 'For library: top or bottom.' },
    tapped: bool('For battlefield: enters tapped.'),
    side: { type: 'string', enum: ['you', 'player'], description: 'Whose card. Default: you (yours).' },
  }, ['card', 'to']),
  tool('set_tapped', 'Tap or untap permanents (yours, or the player\'s recorded ones with side="player").', {
    cards: list('Card ids.'),
    tapped: bool('true = tap, false = untap.'),
    side: { type: 'string', enum: ['you', 'player'] },
  }, ['cards', 'tapped']),
  tool('add_counters', 'Pass the base amount per event. Hardened Scales is applied automatically. Put counters on permanents (yours or the player\'s), or remove them with a negative amount. Use it for every +1/+1, -1/-1, loyalty, shield, oil, hone or other counter; +1/+1 and -1/-1 cancel out automatically, and each hone counter on an Equipment gives the equipped creature +1/+0. Counters stay on a card until it leaves the battlefield, including when Equipment moves to another creature.', {
    cards: { type: 'array', items: { type: 'string' }, description: 'Card ids, e.g. ["c12"], or several for "each creature you control".' },
    kind: str('"+1/+1", "-1/-1", "loyalty", "shield", "oil", …'),
    amount: num('How many on each card. Negative removes. Default 1.'),
  }, ['cards', 'kind']),
  tool('attach', "Attach an Equipment or Aura, either player's: equip (it checks it's that player's turn and pays the equip cost: your sources in tap, or the player's untapped mana automatically), an Aura onto its target, or anything an effect attaches (free: true). It remembers what's attached to what, moves it off the creature it was on, adds its bonuses to the creature's size and keywords (haste included), and cleans up when either one leaves the battlefield. Never track equipment or auras in notes.", {
    card: str('The Equipment or Aura: id (c40 / p12) or name.'),
    to: str('What it attaches to: id or name. Equipment only goes on its controller\'s creatures.'),
    side: { type: 'string', enum: ['you', 'player'], description: 'Whose Equipment or Aura it is. Default: you.' },
    tap: list("For equip: the sources that pay. Yours: required when equip costs mana. The player's: only if they said what they tapped."),
    free: bool('An effect or a resolving spell attached it, not the equip ability: no cost, any time.'),
  }, ['card', 'to']),
  tool('unattach', 'Take an Equipment or Aura off what it is attached to (an unattach effect, or fixing a mistake). It stays on the battlefield. Moving it to another creature is just attach.', {
    card: str('The Equipment or Aura: id or name.'),
    side: { type: 'string', enum: ['you', 'player'], description: 'Whose it is. Default: you.' },
  }, ['card']),
  tool('set_card_note', 'Attach a note to a permanent: damage marked, "animated 3/3", "goaded". Not for equipment or auras (use attach) or counters (use add_counters). Empty note clears it.', {
    card: str('Card id.'),
    note: str('The note, e.g. "3 damage marked" or "goaded".'),
    side: { type: 'string', enum: ['you', 'player'] },
  }, ['card', 'note']),
  tool('create_tokens', 'Create tokens on your battlefield.', {
    name: str('Token name, e.g. "Treasure" or "Saproling".'),
    text: str('Types/abilities, e.g. "Artifact — sac: add one mana of any color".'),
    power: num('Power (creatures only).'),
    toughness: num('Toughness (creatures only).'),
    count: num('How many.'),
    tapped: bool('Enter tapped.'),
  }, ['name']),
  tool('search_library', 'Search your library for a named card (tutors, fetchlands, ramp) and move it, then shuffle.', {
    name: str('Exact card name to find.'),
    to: zone('Where it goes (hand, battlefield, graveyard...).'),
    tapped: bool('If to battlefield: enters tapped.'),
  }, ['name', 'to']),
  tool('look_at_top', 'Look at the top N cards of your library (scry, surveil, impulse draw, dig effects).', { count: num('How many.') }, ['count']),
  tool('arrange_top', 'After look_at_top: decide where each looked-at card goes. List ids. "top" is in order, first = new top card.', {
    top: list('Ids to put back on top, in order.'),
    bottom: list('Ids to put on the bottom.'),
    graveyard: list('Ids to put in the graveyard (surveil, mill).'),
    hand: list('Ids to put into your hand.'),
    exile: list('Ids to exile.'),
  }),
  tool('reveal_until', "Exile (or reveal) cards from the top of YOUR library until one matches a type — for any effect that makes you do that, including the player's cards (e.g. The Borg Queen: \"target opponent exiles cards from the top of their library until they exile a creature card\"). Never ask the player to handle your library.", {
    type: str('Card type to stop at: creature, artifact, instant, nonland, ...'),
    to: zone('Where the cards go. Default exile.'),
  }, ['type']),
  tool('change_control', "Move a card between players: the player assimilates/steals one of your cards (to='player'), or you take one of theirs (to='you'). Finds it on the battlefield, in exile, in a graveyard, etc. It remembers the owner, so it goes back to the right graveyard later.", {
    card: str('Card id (c12 / p7) or name.'),
    to: { type: 'string', enum: ['player', 'you'], description: 'Who controls it now.' },
    note: str('Counters or changes, e.g. "+1/+1 counter, Borg artifact creature".'),
    tapped: bool('Enters tapped.'),
  }, ['card', 'to']),
  tool('shuffle_library', 'Shuffle your library.'),

  // --- both players ---
  tool('combat_damage', "Record combat damage to a player, once per damage step after blocks, including separate first strike and regular hits: list every creature that dealt damage to them and how much. Use it both when your attackers hit the player and when the player's attackers hit you. It applies lifelink automatically for these hits, lowers their life, gives poison counters instead for infect (and adds toxic's poison), and counts commander damage on its own (21 from one commander is lethal), so never call change_life or commander_damage for the same damage.", {
    to: { type: 'string', enum: ['you', 'player'], description: 'Who took the damage.' },
    step: {type:'string', enum:['first','regular'], description:'First strike damage or regular damage. Double strike deals in both.'},
    combat: num('Combat number within this turn, starting at 1. Only increment for an extra combat phase.'),
    hits: {
      type: 'array',
      description: 'One entry per creature that dealt combat damage to that player.',
      items: {
        type: 'object',
        properties: {
          source: str('The attacking creature: id (c12 / p7) or name.'),
          amount: num('Damage it dealt to the player.'),
          commander: bool("Set true only for the player's commander when it isn't recorded on their battlefield."),
        },
        required: ['source', 'amount'],
      },
    },
  }, ['to', 'hits', 'step']),
  tool('poison_counters', 'Give or remove poison counters outside combat: proliferate, an ability, or a correction. Combat damage from infect or toxic creatures is counted by combat_damage. 10 poison counters and that player loses.', {
    player: { type: 'string', enum: ['you', 'player'] },
    amount: num('Poison counters to add, or negative to remove.'),
    reason: str('Why.'),
  }, ['player', 'amount']),
  tool('change_life', 'Change a life total for anything except combat damage (combat damage goes through combat_damage). Negative to lose life.', {
    player: { type: 'string', enum: ['you', 'player'] },
    amount: num('Change, e.g. -3 or 2.'),
    reason: str('Why.'),
  }, ['player', 'amount']),
  tool('commander_damage', 'Fix commander damage by hand: commander combat damage that was missed, or a correction (a negative amount takes it back). Normal combat goes through combat_damage.', {
    to: { type: 'string', enum: ['you', 'player'], description: 'Who took the damage.' },
    commander: str('Commander name or id.'),
    amount: num('Damage to add, or negative to take back.'),
    life_already_changed: bool('True if the life total already includes this damage (e.g. it went through change_life by mistake), so only the commander damage is recorded.'),
  }, ['to', 'commander', 'amount']),

  // --- the player's paper cards ---
  tool('player_cast', "The PLAYER casts a spell (their commander too). Works out which of their untapped lands and mana sources pay for it, taps them, and puts the card where it goes: battlefield for permanents, graveyard for instants and sorceries. If they can't pay, it returns an error: tell them they don't have enough mana. Lands are played, not cast: use player_permanent for those.", {
    card: str('Card name, as printed.'),
    from: zone("Where they cast it from. Default: the command zone for their commander, otherwise hand."),
    tap: list('Only if the player said what they tapped: their permanent ids or names. Otherwise leave it out and the likeliest sources are tapped.'),
    x: num('The value of X, for spells with X in the cost.'),
    attach_to: str('For an Aura: the permanent it enchants (id or name).'),
    cost: str('Only if they pay something other than the printed cost (a reduction, an alternative cost, kicker), e.g. "{1}{U}". Commander tax is added for you.'),
    free: bool('They cast it without paying its mana cost (cascade, free spells).'),
    pending: bool('Set false for a routine player cast on an empty stack when you pass priority and the player is not holding priority. It resolves immediately. Otherwise leave pending.'),
    permission: bool('Only when an effect explicitly allows casting at this time.'),
    targets: str('What it targets, in plain words.'),
    resolves_to: zone('Where it ends up, if not the default. Use "countered" if it was countered.', ['countered']),
    note: str('Anything worth logging (modes, kicker).'),
  }, ['card']),
  tool('player_pay', "The PLAYER pays mana for something that isn't casting a spell: an activated ability (equip, Rogue's Passage), a ward cost, a tax. Taps their sources like player_cast does, or errors if they can't pay.", {
    cost: str('The mana to pay, e.g. "{2}" or "{1}{W}".'),
    for: str('What it pays for, in plain words (e.g. "equip Bonesplitter to p12").'),
    card: str('Their permanent whose ability it is (id or name), if any.'),
    tap_self: bool('The ability also costs {T}: tap that permanent too (it can\'t pay mana for its own ability).'),
    tap: list('Only if the player said what they tapped.'),
  }, ['cost']),
  tool('player_permanent', "Record a change on the PLAYER's battlefield (their paper cards). add: something entered WITHOUT being cast: a land they played, a token, something put onto the battlefield (spells they cast go through player_cast, which taps their mana). remove: it left (died, exiled, bounced). update: tapped/untapped or a note.", {
    action: { type: 'string', enum: ['add', 'remove', 'update'] },
    name: str('Card name (for add) or name/id (for remove/update).'),
    id: str('Their permanent id (p12) for remove/update.'),
    to: zone('For remove: where it went. Default graveyard. "hand" adds one to their hand count.'),
    from: zone('For add: where it came from. Default: "hand" for a land they played (their hand count goes down), otherwise not from their hand. Say "library" for a land a ramp spell fetched, or "hand" for something put onto the battlefield from their hand.', ['elsewhere']),
    tapped: bool('Tapped state.'),
    note: str('Anything else worth noting. Not counters (add_counters) or equipment and auras (attach).'),
    count: num('For add: how many copies (tokens).'),
    token: bool('For add: it is a token. Include its base power/toughness, types and abilities in note.'),
  }, ['action']),
  tool('player_info', "Record other public information about the player: extra draws, discards, their exact hand size, cards in their graveyard/exile that didn't come from the battlefield or a spell they cast (mill), or a free-form note. Their normal draw each turn, lands they play and spells they cast from hand are counted automatically.", {
    enduring_story: bool('Set true if the player confirms they already earned an enduring story earlier. Storied alone is insufficient.'),
    drew: num('Extra cards they drew (not their normal draw for the turn, which is counted already).'),
    discarded: list('Cards they discarded from their hand.'),
    hand_count: num('Their exact hand size, only to correct the count.'),
    graveyard_add: list('Card names that went to their graveyard.'),
    exile_add: list('Card names that went to their exile.'),
    note: str('Anything else worth remembering this game.'),
  }),

  // --- knowledge ---
  tool('lookup_card', 'Get the exact Oracle text of any card. Use whenever you are not certain what a card does — especially cards the player mentions.', { name: str('Card name (fuzzy is OK).') }, ['name']),
  tool('lookup_rule', 'Search the Magic Comprehensive Rules by meaning: ask in plain words ("does ward trigger when my opponent enchants my creature?", "deathtouch and trample damage assignment") or give a rule number. Returns the matching rules with their numbers.', { query: str('The question or topic, in plain words, or a rule number.') }, ['query']),

  // --- coaching memory ---
  tool('save_coaching_note', "Save a lesson about the PLAYER that's worth remembering in future games: a recurring habit, a blind spot, a strength, a goal they set. Not for one-off events.", {
    lesson: str('One sentence, specific and actionable.'),
    category: { type: 'string', enum: ['habit', 'blind_spot', 'strength', 'goal', 'deck'], description: 'Kind of note.' },
  }, ['lesson', 'category']),
  tool('end_game', 'The game is over (life 0, 21 commander damage, 10 poison counters, decking, concession). Records the result and lessons in your long-term memory.', {
    winner: { type: 'string', enum: ['you', 'player', 'draw'], description: 'you = you won, player = they won.' },
    summary: str('Two sentences: how the game went and what decided it.'),
    lessons: list('1–3 lessons for the player from this game.'),
  }, ['winner', 'summary']),
];

// Every tool call ends with a state-based check on attachments: an Aura whose
// permanent left goes to the graveyard, Equipment falls off and stays.
// Restore in place since the turn loop also holds references to sides and cards.
function restoreState(target, saved) {
  for (const key of Object.keys(target)) if (!Object.hasOwn(saved, key)) delete target[key];
  if (Array.isArray(target)) target.length = saved.length;
  for (const [key, value] of Object.entries(saved)) {
    const current = target[key];
    if (current === value) continue;
    if (value && current && typeof value === 'object' && typeof current === 'object' &&
        Array.isArray(value) === Array.isArray(current) && current.id === value.id)
      restoreState(current, value);
    else target[key] = value;
  }
}

export async function runTool(ctx, name, input) {
  // The agent retries rejected calls. Preserve the root object held by the loop.
  const state = ctx.game?.s;
  if (!state) return applyTool(ctx, name, input);
  // Conversation history belongs to runAgent, outside the tool transaction.
  // Avoid copying an entire game's signed model responses for every action.
  const { messages, transcript, ...mutable } = state;
  const before = structuredClone(mutable);
  const reports = [];
  ctx.game.effectReports = reports;
  try {
    const result = await applyTool(ctx, name, input);
    return reports.length ? result + ' Already resolved, do not repeat: ' + reports.join(' ') : result;
  } catch (error) {
    if (Object.hasOwn(state, 'messages')) before.messages = messages;
    if (Object.hasOwn(state, 'transcript')) before.transcript = transcript;
    restoreState(state, before);
    ctx.game.fx = null;
    throw error;
  } finally {
    delete ctx.game.effectReports;
  }
}

async function applyTool(ctx, name, input) {
  const state = ctx.game?.s;
  if (state?.over && !['lookup_card','lookup_rule','save_coaching_note'].includes(name)) {
    if (name === 'end_game' && (input.winner === 'you'?'agent':input.winner) === state.winner) return 'Already recorded.';
    throw new Error('Game already over.');
  }
  if ((state?.combat?.waiting || (state?.stack?.at(-1)?.waiting && !ctx.handlingResponse)) && !['lookup_card','lookup_rule','save_coaching_note','end_game'].includes(name))
    throw new Error('Wait for player priority after attack or spell.');
  if (state?.stack?.length && ['attack','player_attack','declare_blocks','resolve_combat','combat_damage','end_my_turn','start_my_turn','play_land'].includes(name))
    throw new Error('Resolve pending spells first.');
  const sides = ['human', 'agent'].filter(side => ctx.game?.s?.[side]?.battlefield && !ctx.game.s[side].enduringStory);
  let result = await dispatch(ctx, name, input);
  for (const side of sides) {
    const board = ctx.game.s[side];
    if (!board.enduringStory || typeof result !== 'string') continue;
    const sizes = board.battlefield.flatMap(card => {
      const size = ctx.game.currentPT(card);
      return size ? [`${card.name} (${card.id}) ${size}`] : [];
    });
    result += ` ${side === 'human' ? 'The player has' : 'You have'} an enduring story for the rest of the game.`;
    if (sizes.length) result += ` Current sizes: ${sizes.join(', ')}.`;
  }
  const settled = ctx.game?.settleAttachments?.() || '';
  return settled && typeof result === 'string' ? `${result} ${settled}` : result;
}

// Keep the printed spelling in saved games so future Oracle and stat lookups
// still work when a player types an unaccented name (Fili → Fíli).
async function printedName(cards, input) {
  const card = await cards.lookup(input);
  return card?.name && card.name.localeCompare(input, 'en', { sensitivity: 'base' }) === 0 ? card.name : input;
}

async function dispatch({ game, cards, rules, profile, interactive = false }, name, input) {
  const g = game;
  switch (name) {
    case 'start_my_turn':
      return g.startTurn({ skipDraw: input.skip_draw });
    case 'end_my_turn':
      return g.endTurn();
    case 'mulligan':
      return g.mulligan();
    case 'put_on_bottom':
      return g.putOnBottom(input.cards);
    case 'draw_cards':
      return g.drawCards(input.count ?? 1);
    case 'play_land':
      return g.playLand(input.card, { tapped: input.tapped, extra: input.extra });
    case 'cast_spell': return cast(g,'agent',input.card,input,interactive);
    case 'resolve_top': return resolveTop(g);
    case 'declare_blocks': return declareBlocks(g,input.blocks);
    case 'resolve_combat': return resolveCombat(g);
    case 'player_attack': return g.attack(input.attackers,{from:'human',target:'agent',combat:input.combat});
    case 'attach':
      return g.attach(input.card, input.to, { side: input.side, tap: input.tap, free: input.free });
    case 'unattach':
      return g.unattach(input.card, { side: input.side });
    case 'turn_face_up': {
      const name = input.name ? await printedName(cards, input.name) : undefined;
      return g.turnFaceUp(input.card, {...input, name});
    }
    case 'activate_ability':
      return g.activate(input.card, { tapSelf: input.tap_self, tap: input.tap, description: input.description });
    case 'attack':
      {
        const msg = g.attack(input.attackers, {target:input.target,combat:input.combat});
        if (interactive) g.s.combat.waiting = true;
        return msg;
      }
    case 'move_card':
      return g.moveCard(input.card, input.to, { keepZone: input.keep_zone, from: input.from, position: input.position, tapped: input.tapped, side: input.side });
    case 'set_tapped':
      return g.setTapped(input.cards, input.tapped, input.side);
    case 'add_counters':
      return g.addCounters(input.cards ?? input.card, input.kind, input.amount);
    case 'set_card_note':
      return g.setNote(input.card, input.note, input.side);
    case 'create_tokens':
      return g.createTokens(input);
    case 'search_library':
      return g.searchLibrary(input.name, input.to, { tapped: input.tapped });
    case 'look_at_top':
      return g.lookAtTop(input.count);
    case 'arrange_top':
      return g.arrangeTop(input);
    case 'reveal_until':
      return g.revealUntil(input.type, input.to);
    case 'change_control':
      return g.changeControl(input.card, input.to, { note: input.note, tapped: input.tapped });
    case 'shuffle_library':
      return g.shuffleLibrary();
    case 'combat_damage':
      if (interactive && g.side(input.to) === 'human' && !g.s.combat)
        throw new Error('Declare attackers before combat damage.');
      return g.combatDamage(input.to, input.hits, {step:input.step, combat:input.combat});
    case 'poison_counters':
      return g.addPoison(input.player, input.amount, input.reason);
    case 'change_life':
      g.checkLifeReason(input.amount, input.reason);
      return g.changeLife(input.player, input.amount, input.reason);
    case 'commander_damage':
      return g.commanderDamage(input.to, input.commander, input.amount, { lifeAlreadyChanged: !!input.life_already_changed });
    case 'player_permanent': {
      const name = input.action === 'add' && input.name && !input.token ? await printedName(cards, input.name) : input.name;
      const result = g.playerPermanent({ ...input, name });
      const text = input.action === 'add' && !input.token ? cards.text(name) : '';
      return text ? `${result.replace(/\.$/, '')}. Oracle: ${text}` : result;
    }
    case 'player_cast': {
      const hidden = /\bface[ -]down\b/i.test(input.note || '') || input.card === 'Face-down creature';
      const name = hidden ? input.card : await printedName(cards, input.card);
      const result = cast(g,'human',name,input,interactive);
      if (hidden) return result;
      const text = cards.text(name);
      return text ? `${result} Oracle: ${text}` : result;
    }
    case 'player_pay':
      return g.playerPay(input.cost, { forWhat: input.for, card: input.card, tapSelf: input.tap_self, tap: input.tap });
    case 'player_info':
      return g.playerInfo(input);
    case 'lookup_card': {
      const c = await cards.lookup(input.name);
      if (!c) return `Couldn't find "${input.name}" on Scryfall. Ask the player to read you the card.`;
      return `${c.name}: ${cards.text(c.name, 1200)}`;
    }
    case 'lookup_rule':
      return rules.search(input.query);
    case 'save_coaching_note':
      profile.addLesson(input.lesson, input.category, g.s.id);
      return 'Saved to long-term memory.';
    case 'end_game': {
      const winner = input.winner === 'player' || input.winner === 'draw' ? input.winner : 'agent'; // 'you' (or the old 'agent')
      const msg = g.endGame(winner, input.summary);
      profile.recordGame(g.s, winner, input.summary, input.lessons || []);
      return `${msg} Result and ${input.lessons?.length || 0} lesson(s) saved.`;
    }
    default:
      throw new Error(`Unknown tool ${name}`);
  }
}
