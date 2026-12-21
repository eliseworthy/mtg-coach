// A scripted stand-in for Claude so you can test the app with no network:
//   MOCK_LLM=1 CARDS_OFFLINE=1 npm start
// It plays a land each turn and narrates. Good enough to exercise the UI,
// the tool loop and persistence.

let n = 0;
const id = () => `toolu_mock_${++n}`;

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    const t = m.content.find?.((b) => b.type === 'text');
    if (t) return { text: t.text, index: i };
  }
  return { text: '', index: -1 };
}

// Pretend token counts, so spending and limits can be tested offline.
export const MOCK_USAGE = { input_tokens: 1500, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 60 };

export function createMockLLM(getGame) {
  const llm = {
    mode: 'mock',
    async create(body) {
      return { usage: { ...MOCK_USAGE }, ...(await llm.reply(body)) };
    },
    async reply({ messages, system }) {
      const { text, index } = lastUserText(messages);
      if (JSON.stringify(system || '').includes('coach standing behind')) {
        const hand = text.match(/Hand \(private, shown only to you\):\n([\s\S]*?)\n  [A-Z]/)?.[1] || '';
        const first = hand.trim().split('\n')[0]?.trim().split(' — ')[0] || 'nothing';
        return { content: [{ type: 'text', text: `- Line A: cast ${first}.\n- Line B: hold it.\nRecommend A: tempo.` }], stop_reason: 'end_turn' };
      }
      const step = messages.slice(index + 1).filter((m) => m.role === 'assistant').length;
      const said = text.split('<game_state>')[0];
      const game = getGame?.();
      const textReply = (t) => ({ content: [{ type: 'text', text: t }], stop_reason: 'end_turn' });
      const toolReply = (name, input, t) => ({
        content: [...(t ? [{ type: 'text', text: t }] : []), { type: 'tool_use', id: id(), name, input }],
        stop_reason: 'tool_use',
      });

      if (/new game/i.test(said)) {
        return textReply("Keeping this seven. Good luck — <coach>Before you keep, count your lands: 3–4 is the sweet spot in Commander.</coach> Your turn!");
      }
      if (/pass|your turn|done/i.test(said)) {
        if (step === 0) return toolReply('start_my_turn', {});
        if (step === 1) {
          const land = game?.s.agent.hand.find((c) => game.cards.isType(c.name, 'land'));
          if (land) return toolReply('play_land', { card: land.id });
          return toolReply('end_my_turn', {}, 'No land this turn.');
        }
        if (step === 2) return toolReply('end_my_turn', {});
        return textReply('Land, go. <coach>Nice — you used all your mana last turn.</coach> Your turn.');
      }
      if (/\battack/i.test(said)) return textReply('I take it on the chin. Anything else before you pass?');
      const failed = messages[messages.length - 1]?.content?.find?.((b) => b.type === 'tool_result' && b.is_error);
      if (failed) return textReply(`Hold on: ${String(failed.content).replace(/^Error:\s*/, '').split(/\. (?:Their untapped|The sources|Call lookup)/)[0].replace(/\.$/, '')}.`);
      const cast = said.match(/I cast ([^.,!]+)/i);
      if (cast && step === 0) return toolReply('player_cast', { card: cast[1].trim() });
      const play = said.match(/I play ([^.,!]+)/i);
      if (play && step === 0) return toolReply('player_permanent', { action: 'add', name: play[1].trim() });
      if (/coach/i.test(said)) return textReply('<coach>Think about what your opponent can do with their open mana before you commit.</coach>');
      return textReply('Got it.');
    },
  };
  return llm;
}
