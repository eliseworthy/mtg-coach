#!/usr/bin/env node
// Commander Commander Commander as an MCP server. Claude (in the Claude
// desktop app, Claude Code, or any MCP client) plays the Opponent; this
// process keeps the game engine, the saved decks, the rules and the coach's
// memory on your machine.
//
// Transport: stdio, one JSON-RPC message per line. Zero dependencies.
// Protocol: both eras. A request with io.modelcontextprotocol/protocolVersion
// in its _meta is served statelessly under 2026-07-28 (server/discover and
// friends); an `initialize` request gets the older handshake (2025-11-25 and
// earlier). Claude apps of either age can connect.

// stdout carries protocol messages only: anything else logged goes to stderr.
console.log = console.error;
console.info = console.error;

const { readJSON, ROOT, loadEnv, dataDir } = await import('./store.js');
loadEnv(); // PINECONE_API_KEY, DATA_DIR… from .env, if present
const { Table } = await import('./table.js');

const pkg = readJSON(`${ROOT}/package.json`, {});
export const SERVER_INFO = { name: 'mtg-coach', title: 'Commander Commander Commander', version: pkg.version || '0.0.0' };
export const MODERN = '2026-07-28';
export const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const CAPABILITIES = { tools: {}, prompts: {} };

export const INSTRUCTIONS = `This server runs a 1v1 Magic: The Gathering Commander game between the person in this chat, who plays with paper cards at their own table, and you, the Opponent, who plays a real decklist through its game engine. You also coach them.
- To start: call list_decks, ask which deck you play and which they play (a saved name or a pasted list), then call new_game. Its result has the rules of the table: follow them for the whole game.
- During a game, call game_state first in every reply.
- Never reveal your hand or library.
- If you lose track of how to play, call how_to_play.`;

const PROMPTS = [
  {
    name: 'play_commander',
    title: 'Play a game of Commander',
    description: 'Start a 1v1 Commander game: Claude plays the Opponent and coaches you while you play your paper deck.',
    arguments: [
      { name: 'my_deck', description: 'Your deck (a saved deck name, or leave empty to choose)', required: false },
      { name: 'opponent_deck', description: 'The deck the Opponent plays (a saved deck name, or leave empty to choose)', required: false },
    ],
  },
];

function promptMessages(name, args = {}) {
  if (name !== 'play_commander') return null;
  const mine = args.my_deck ? `I'm playing ${args.my_deck}.` : 'Ask me which deck I\'m playing.';
  const theirs = args.opponent_deck ? `You play ${args.opponent_deck}.` : 'Ask me which deck you should play.';
  return [
    {
      role: 'user',
      content: {
        type: 'text',
        text: `Let's play a game of Commander. I'm at my table with paper cards; you're my opponent and my coach. List the saved decks first. ${mine} ${theirs} Then ask my name and who goes first, and start the game.`,
      },
    },
  ];
}

class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

// One server per process. `handle` takes a parsed JSON-RPC message and
// resolves to the response object, or null for notifications.
export function createServer(table = new Table()) {
  let queue = Promise.resolve(); // tool calls run one at a time: the game is one shared state

  async function dispatch(method, params) {
    switch (method) {
      case 'initialize': {
        const asked = params.protocolVersion;
        return {
          protocolVersion: LEGACY.includes(asked) ? asked : LEGACY[0],
          capabilities: CAPABILITIES,
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        };
      }
      case 'server/discover':
        return { supportedVersions: [MODERN], capabilities: CAPABILITIES, instructions: INSTRUCTIONS };
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: table.tools };
      case 'tools/call': {
        const name = params.name;
        if (!table.tools.some((t) => t.name === name)) throw new RpcError(-32602, `Unknown tool: ${name}`);
        const run = queue.then(() => table.call(name, params.arguments || {}));
        queue = run.catch(() => {});
        try {
          const text = await run;
          return { content: [{ type: 'text', text: String(text ?? '') }], isError: false };
        } catch (e) {
          // Tool errors go back to Claude as results, so it can fix the call.
          return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
        }
      }
      case 'prompts/list':
        return { prompts: PROMPTS };
      case 'prompts/get': {
        const messages = promptMessages(params.name, params.arguments);
        if (!messages) throw new RpcError(-32602, `Unknown prompt: ${params.name}`);
        return { description: PROMPTS[0].description, messages };
      }
      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  }

  async function handle(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return msg && 'id' in msg && !('result' in msg) && !('error' in msg) ? error(msg.id ?? null, -32600, 'Invalid request') : null;
    }
    const { id, method } = msg;
    if (id === undefined || id === null) return null; // a notification (initialized, cancelled…): nothing to answer
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
    const meta = params._meta || {};
    const version = meta['io.modelcontextprotocol/protocolVersion'];
    const modern = version !== undefined && method !== 'initialize';
    try {
      if (modern) {
        if (version !== MODERN) throw new RpcError(-32022, 'Unsupported protocol version', { supported: [MODERN, ...LEGACY], requested: version });
        if (!meta['io.modelcontextprotocol/clientCapabilities']) throw new RpcError(-32602, 'Missing io.modelcontextprotocol/clientCapabilities in _meta');
      }
      const result = await dispatch(method, params);
      return {
        jsonrpc: '2.0',
        id,
        result: modern || method === 'server/discover' ? { resultType: 'complete', ...result, _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO } } : result,
      };
    } catch (e) {
      if (e instanceof RpcError) return error(id, e.code, e.message, e.data);
      console.error('[mcp]', e);
      return error(id, -32603, e.message || 'Internal error');
    }
  }

  return { handle, table };
}

function error(id, code, message, data) {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

// ---------- stdio ----------
export function serveStdio({ input = process.stdin, output = process.stdout, server = createServer() } = {}) {
  let buffer = '';
  let pending = 0;
  let ended = false;
  const write = (obj) => obj && output.write(`${JSON.stringify(obj)}\n`);
  const done = () => ended && pending === 0 && input === process.stdin && process.exit(0);

  input.setEncoding('utf8');
  input.on('data', (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        write(error(null, -32700, 'Parse error'));
        continue;
      }
      pending++;
      server
        .handle(msg)
        .then(write, (e) => console.error('[mcp]', e))
        .finally(() => {
          pending--;
          done();
        });
    }
  });
  input.on('end', () => {
    ended = true;
    done();
  });
  console.error(`[mtg-coach] MCP server ${SERVER_INFO.version} ready (stdio). Data: ${dataDir()}`);
  return server;
}

// Run as a program (not when a test imports this file).
const { fileURLToPath } = await import('node:url');
const { realpathSync } = await import('node:fs');
const self = fileURLToPath(import.meta.url);
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(self)) serveStdio();
