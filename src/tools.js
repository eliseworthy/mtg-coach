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
    card: str('Card id or exact name.'),
    from: zone('Where you cast it from. Default: hand, then command zone.'),
    tap: list('Ids of lands/mana rocks/dorks you tap to pay for it.'),
    targets: str('What it targets, in plain words (e.g. "p7 Rhystic Study").'),
    resolves_to: zone('Where it ends up. Default: battlefield for permanents, graveyard for instants/sorceries. Use "countered" if it was countered.', ['countered']),
    note: str('Anything worth logging (X value, modes chosen, kicker).'),
  }, ['card']),
  tool('activate_ability', 'Activate an ability of one of your cards (including mana abilities if they matter, equip, loot, sacrifice outlets).', {
    card: str('Card id or name.'),
    tap_self: bool('The cost includes {T} for this card.'),
    tap: list('Other permanents you tap to pay.'),
    description: str('What the ability does / what you chose.'),
  }, ['card']),
  tool('attack', 'Declare attackers. Taps them (unless they have vigilance) and checks summoning sickness. Then ask the player how they block and WAIT for the answer.', {
    attackers: list('Ids of attacking creatures.'),
    target: str('Who/what is attacked (default: the player; or a planeswalker id).'),
  }, ['attackers']),
  tool('move_card', 'Move a card between zones for anything else: creature dies, sacrifice, bounce, exile, reanimate, discard, mill. Works on the player\'s recorded cards too with side="player".', {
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
  tool('add_counters', 'Put counters on permanents (yours or the player\'s), or remove them with a negative amount. Use it for every +1/+1, -1/-1, loyalty, shield, oil or other counter; +1/+1 and -1/-1 cancel out automatically.', {
    cards: { type: 'array', items: { type: 'string' }, description: 'Card ids, e.g. ["c12"], or several for "each creature you control".' },
    kind: str('"+1/+1", "-1/-1", "loyalty", "shield", "oil", …'),
    amount: num('How many on each card. Negative removes. Default 1.'),
  }, ['cards', 'kind']),
  tool('set_card_note', 'Attach a note to a permanent: damage marked, auras/equipment attached, "animated 3/3", "goaded". (Counters go through add_counters.) Empty note clears it.', {
    card: str('Card id.'),
    note: str('The note, e.g. "equipped with c40 Swiftfoot Boots".'),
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
  tool('change_life', 'Change a life total. Negative to lose life.', {
    player: { type: 'string', enum: ['you', 'player'] },
    amount: num('Change, e.g. -3 or 2.'),
    reason: str('Why.'),
  }, ['player', 'amount']),
  tool('commander_damage', 'Record combat damage dealt by a commander (also reduces life — do not call change_life for the same damage).', {
    to: { type: 'string', enum: ['you', 'player'], description: 'Who took the damage.' },
    commander: str('Commander name.'),
    amount: num('Damage dealt.'),
  }, ['to', 'commander', 'amount']),

  // --- the player's paper cards ---
  tool('player_cast', "The PLAYER casts a spell (their commander too). Works out which of their untapped lands and mana sources pay for it, taps them, and puts the card where it goes: battlefield for permanents, graveyard for instants and sorceries. If they can't pay, it returns an error: tell them they don't have enough mana. Lands are played, not cast: use player_permanent for those.", {
    card: str('Card name, as printed.'),
    from: zone("Where they cast it from. Default: the command zone for their commander, otherwise hand."),
    tap: list('Only if the player said what they tapped: their permanent ids or names. Otherwise leave it out and the likeliest sources are tapped.'),
    x: num('The value of X, for spells with X in the cost.'),
    cost: str('Only if they pay something other than the printed cost (a reduction, an alternative cost, kicker), e.g. "{1}{U}". Commander tax is added for you.'),
    free: bool('They cast it without paying its mana cost (cascade, free spells).'),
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
    to: zone('For remove: where it went. Default graveyard.'),
    tapped: bool('Tapped state.'),
    note: str('Counters, attachments, etc.'),
    count: num('For add: how many copies (tokens).'),
    token: bool('For add: it is a token.'),
  }, ['action']),
  tool('player_info', "Record other public information about the player: hand size, cards in their graveyard/exile that didn't come from the battlefield or a spell they cast (discards, mill), or a free-form note.", {
    hand_count: num('Cards in their hand now.'),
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
  tool('end_game', 'The game is over (life 0, 21 commander damage, decking, concession). Records the result and lessons in your long-term memory.', {
    winner: { type: 'string', enum: ['you', 'player', 'draw'], description: 'you = you won, player = they won.' },
    summary: str('Two sentences: how the game went and what decided it.'),
    lessons: list('1–3 lessons for the player from this game.'),
  }, ['winner', 'summary']),
];

export async function runTool({ game, cards, rules, profile }, name, input) {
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
      return g.drawCards(input.count || 1);
    case 'play_land':
      return g.playLand(input.card, { tapped: input.tapped, extra: input.extra });
    case 'cast_spell':
      return g.castSpell(input.card, { from: input.from, tap: input.tap, targets: input.targets, resolvesTo: input.resolves_to, note: input.note });
    case 'activate_ability':
      return g.activate(input.card, { tapSelf: input.tap_self, tap: input.tap, description: input.description });
    case 'attack':
      return g.attack(input.attackers, { target: input.target });
    case 'move_card':
      return g.moveCard(input.card, input.to, { from: input.from, position: input.position, tapped: input.tapped, side: input.side });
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
    case 'change_life':
      return g.changeLife(input.player, input.amount, input.reason);
    case 'commander_damage':
      return g.commanderDamage(input.to, input.commander, input.amount);
    case 'player_permanent': {
      if (input.action === 'add' && input.name) await cards.lookup(input.name);
      const result = g.playerPermanent(input);
      const text = input.action === 'add' ? cards.text(input.name) : '';
      return text ? `${result}. Oracle: ${text}` : result;
    }
    case 'player_cast': {
      await cards.lookup(input.card);
      const result = g.playerCast(input.card, { from: input.from, tap: input.tap, x: input.x, cost: input.cost, free: input.free, targets: input.targets, resolvesTo: input.resolves_to, note: input.note });
      const text = cards.text(input.card);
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
