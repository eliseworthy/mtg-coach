// The table: the current game, saved decks, the card database, the rules and
// the coach's memory, plus the tools that manage them. The MCP server is a
// thin layer on top of this; the game rules themselves live in game.js and
// the 30 game tools in tools.js.
import fs from 'node:fs';
import path from 'node:path';
import { randomInt } from 'node:crypto';
import { dataPath, readJSON, writeJSON } from './store.js';
import { CardDB } from './cards.js';
import { Rules } from './rules.js';
import { Profile } from './profile.js';
import { Game } from './game.js';
import { parseDecklist } from './deck.js';
import { makePinecone } from './pinecone.js';
import { TOOLS, runTool } from './tools.js';
import { PLAYBOOK, PERSONALITIES, COACHING, gameBrief } from './playbook.js';

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });

export const TABLE_TOOLS = [
  {
    name: 'new_game',
    description:
      "Start a new 1v1 Commander game: you (the Opponent) against the player, who uses paper cards. Shuffles your deck and draws your opening 7. Decks can be the name of a saved deck (see list_decks) or a pasted decklist. Returns the rules of the table to follow for the whole game, your opening hand and what to do next. A game already in progress is kept on disk but stops being the current one.",
    inputSchema: {
      type: 'object',
      properties: {
        opponent_deck: str('YOUR deck: a saved deck name or a full decklist.'),
        opponent_commander: str("Your deck's commander, if the list doesn't mark it."),
        player_deck: str("The player's deck, if they share it (a saved deck name or a decklist). Optional, but it makes coaching much better."),
        player_commander: str("The player's commander, if they name it without sharing a list."),
        player_name: str("The player's name."),
        first_player: str('Who goes first: the player, you, or random.', { enum: ['player', 'you', 'random'] }),
        coaching: str('How much to coach. Default: light.', { enum: Object.keys(COACHING) }),
        personality: str('How you talk. Default: friendly.', { enum: Object.keys(PERSONALITIES) }),
      },
      required: ['opponent_deck', 'player_name'],
    },
  },
  {
    name: 'game_state',
    description: 'The current game as you see it: turn, life, your hand, both battlefields with counters and untapped mana, graveyards, and the recent log. Call this first in every reply during a game.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'how_to_play',
    description: 'The rules of the table for playing the Opponent, plus this game\'s decks, personality, coaching level and memory of the player. Read it again if you lose track.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'set_coaching',
    description: 'Change the coaching level or your personality mid-game, when the player asks.',
    inputSchema: {
      type: 'object',
      properties: {
        coaching: str('New coaching level.', { enum: Object.keys(COACHING) }),
        personality: str('New personality.', { enum: Object.keys(PERSONALITIES) }),
      },
    },
  },
  {
    name: 'list_decks',
    description: 'Saved decklists, with their commanders and card counts. Use the names with new_game.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'save_deck',
    description: 'Save a decklist the player gives you (Moxfield or Archidekt export, MTGO/Arena text, or a hand-typed list) so it can be used in later games.',
    inputSchema: {
      type: 'object',
      properties: {
        name: str('A short name for the deck.'),
        decklist: str('The full list, one card per line.'),
        commander: str("The commander, if the list doesn't mark it."),
      },
      required: ['name', 'decklist'],
    },
  },
  {
    name: 'player_notes',
    description: 'What the coach remembers about the player: record, recent games and coaching notes from past games.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
];

const READ_ONLY = new Set(['lookup_card', 'lookup_rule']);
const deckSlug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'deck';
const looksLikeList = (s) => /\n/.test(s) || /^\s*\d+\s*x?\s+\S/.test(s);

export class Table {
  constructor({ cards, rules, profile } = {}) {
    this.cards = cards || new CardDB();
    // Pinecone only when it's set up; otherwise rules lookups use keywords.
    const pinecone = process.env.PINECONE_API_KEY || process.env.PINECONE_BASE_URL ? makePinecone() : null;
    this.rules = rules || new Rules(undefined, { pinecone });
    this.profile = profile || new Profile();
    this.game = this.loadCurrent();
  }

  // ---------- storage ----------
  loadCurrent() {
    const ref = readJSON(dataPath('current.json'), null);
    if (!ref) return null;
    const s = readJSON(dataPath('games', `${ref.id}.json`), null);
    return s ? new Game(s, this.cards) : null;
  }

  save() {
    if (!this.game) return;
    writeJSON(dataPath('games', `${this.game.s.id}.json`), this.game.s);
    writeJSON(dataPath('current.json'), { id: this.game.s.id });
  }

  decks() {
    const dir = dataPath('decks');
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.txt'))
      .sort()
      .map((f) => ({ id: f.replace(/\.txt$/, ''), text: fs.readFileSync(path.join(dir, f), 'utf8') }));
  }

  // A saved deck by name, or the text itself if it's a pasted list.
  deckText(ref, which) {
    const want = deckSlug(ref);
    const saved = this.decks();
    const hit = saved.find((d) => d.id === want) || saved.find((d) => d.id.includes(want) || want.includes(d.id));
    if (hit) return hit.text;
    if (looksLikeList(ref)) return ref;
    throw new Error(`No saved deck called "${ref}" for ${which}. Saved decks: ${saved.map((d) => d.id).join(', ') || 'none yet'}. Pass one of those names, or paste the whole decklist.`);
  }

  // ---------- tools ----------
  get tools() {
    return [
      ...TABLE_TOOLS,
      ...TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.input_schema,
        ...(READ_ONLY.has(t.name) ? { annotations: { readOnlyHint: true } } : {}),
      })),
    ];
  }

  // Run a tool and return its text. Errors are thrown with a message Claude
  // can act on; the server turns them into isError results.
  async call(name, args = {}) {
    switch (name) {
      case 'new_game':
        return this.newGame(args);
      case 'game_state':
        return this.state();
      case 'how_to_play':
        return [PLAYBOOK, this.game ? gameBrief(this.game.s, this.profile) : ''].filter(Boolean).join('\n\n');
      case 'set_coaching': {
        const g = this.requireGame();
        if (args.coaching) g.s.coaching = args.coaching;
        if (args.personality) g.s.persona = args.personality;
        this.save();
        return `Coaching: ${g.s.coaching}. Personality: ${g.s.persona}.\n${COACHING[g.s.coaching] || ''}`;
      }
      case 'list_decks':
        return this.listDecks();
      case 'save_deck':
        return this.saveDeck(args);
      case 'player_notes':
        return this.profile.block(this.game?.s.playerName || 'the player');
    }
    if (!TOOLS.some((t) => t.name === name)) throw Object.assign(new Error(`Unknown tool ${name}`), { unknown: true });
    const g = this.requireGame();
    try {
      return await runTool({ game: g, cards: this.cards, rules: this.rules, profile: this.profile }, name, args);
    } finally {
      this.save(); // even a failed tool may have logged something
    }
  }

  requireGame() {
    if (!this.game) throw new Error('No game in progress. Call list_decks, ask the player which decks to use, then new_game.');
    return this.game;
  }

  state() {
    if (!this.game) return 'No game in progress. Call list_decks, ask the player which decks you each play, then call new_game.';
    const g = this.game;
    return [
      g.agentSnapshot(),
      g.s.over ? `The game is over. Winner: ${g.s.winner === 'agent' ? 'you' : g.s.winner}. Start another with new_game.` : '',
      `(Coaching: ${g.s.coaching}. Personality: ${g.s.persona}. Rules of the table: how_to_play.)`,
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  listDecks() {
    const saved = this.decks();
    if (!saved.length) return 'No saved decks yet. Ask the player to paste a decklist (a Moxfield export works) and save it with save_deck, or pass the list straight to new_game.';
    return saved
      .map((d) => {
        const p = parseDecklist(d.text);
        const count = p.cards.reduce((n, c) => n + c.count, 0) + p.commanders.length;
        return `- ${d.id}: commander ${p.commanders.join(' & ') || '(not marked)'}, ${count} cards`;
      })
      .join('\n');
  }

  saveDeck({ name, decklist, commander }) {
    const parsed = parseDecklist(decklist, commander);
    if (!parsed.cards.length) throw new Error("That decklist has no cards in it. Paste one card per line, like \"1 Sol Ring\".");
    let text = decklist;
    if (commander && !parsed.commanders.length) text = `Commander\n1 ${commander}\n\nDeck\n${decklist}`;
    const id = deckSlug(name);
    const file = dataPath('decks', `${id}.txt`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    const count = parsed.cards.reduce((n, c) => n + c.count, 0) + parsed.commanders.length;
    return [`Saved as "${id}": commander ${parsed.commanders.join(' & ') || commander || '(not marked: say which card is the commander)'}, ${count} cards.`, ...parsed.warnings].join(' ');
  }

  async newGame(a) {
    const agentDeck = parseDecklist(this.deckText(a.opponent_deck, 'your deck'), a.opponent_commander);
    const humanText = a.player_deck ? this.deckText(a.player_deck, "the player's deck") : '';
    const humanDeck = humanText || a.player_commander ? parseDecklist(humanText, a.player_commander) : { cards: [], commanders: [], warnings: [] };
    if (!agentDeck.cards.length) throw new Error('Your decklist is empty.');
    if (!agentDeck.commanders.length) throw new Error("Couldn't find your deck's commander. Pass opponent_commander, or add a \"Commander\" section to the list.");

    const names = [...agentDeck.commanders, ...agentDeck.cards.map((c) => c.name), ...humanDeck.commanders, ...humanDeck.cards.map((c) => c.name)];
    const { notFound } = await this.cards.ensure(names);
    const firstPlayer = a.first_player === 'random' ? (randomInt(2) ? 'agent' : 'human') : a.first_player === 'you' ? 'agent' : 'human';
    const playerName = String(a.player_name || 'Player').trim().slice(0, 40) || 'Player';
    this.game = Game.create(
      {
        agentDeck,
        humanDeck,
        playerName,
        coaching: COACHING[a.coaching] ? a.coaching : 'light',
        persona: PERSONALITIES[a.personality] ? a.personality : 'friendly',
        firstPlayer,
      },
      this.cards,
    );
    this.save();
    const g = this.game;
    const warnings = [...agentDeck.warnings.map((w) => `Your deck: ${w}`), ...(humanDeck.warnings || []).map((w) => `${playerName}'s deck: ${w}`)];
    const next = [
      `You've shuffled and drawn your opening 7 (below). First decide whether to keep: in Commander, keep hands with 3–4 lands and something to do early. If you mulligan, use the mulligan tool (and put_on_bottom if it tells you to).`,
      firstPlayer === 'agent'
        ? `You go first: after keeping, call start_my_turn and play turn 1, then end_my_turn.`
        : `${playerName} goes first. Greet them in a sentence or two and tell them to take their turn.`,
      notFound.length ? `These cards weren't found in the card database, so ask about them if they matter: ${notFound.join(', ')}.` : '',
    ].filter(Boolean);
    return [
      `New game ${g.s.id}: your ${g.s.agent.deckName} vs ${playerName}${g.s.human.deckName ? `'s ${g.s.human.deckName}` : ''}. ${firstPlayer === 'agent' ? 'You go first.' : `${playerName} goes first.`}`,
      warnings.join('\n'),
      PLAYBOOK,
      gameBrief(g.s, this.profile),
      `## The table now\n${g.agentSnapshot()}`,
      `## What to do next\n${next.join(' ')}`,
    ]
      .filter(Boolean)
      .join('\n\n');
  }
}
