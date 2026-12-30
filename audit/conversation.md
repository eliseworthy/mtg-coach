# Betta conversation audit, December 29

Run `node audit/conversation.mjs` from the repository root with Git history available. For a single release or CI use `node audit/conversation.mjs work`. A failing working-tree check exits nonzero.

| Revision | Shared checks | Response-window checks |
|---|---:|---:|
| Dec 28 before the gameplay audits, 9b2e17b | 18/33 | Not supported |
| First Dec 29 conversation release, 49ed3c3 | 27/33 | 15/23 |
| Follow-up | 33/33 | 23/23 |

The script runs each revision's own game, tools, prompt builder and agent. It supplies fixed model outputs for the same player messages. Some scenarios deliberately omit a tool, repeat a play, or attempt an action during a question. These are stress tests, not estimates of how frequently real players will encounter bugs. Older builds lacked a spell stack, so those cases are excluded from the shared comparison.

## Findings

- The first release lost two previously passing behaviors. A question mark after a cast blocked the play, and the missed-action check replaced a reasonable explanation that a creature needed to wait. The follow-up separates a response invitation from the play and accepts the explanation.
- Three additional basic-land handoffs and a land followed by a question previously depended on the model issuing the right tools. The agent now handles them directly on simple boards.
- Short replies depend on the question. “Yes” after “Any response?” keeps priority, while “yes” after “Let it resolve?” releases it. An ambiguous affirmative leaves the choice open.
- Reviewing the supplied game transcripts showed repetitive prompts, duplicate coaching and internal corrections leaking into dialogue. The updated instructions ask one decision at a time and keep routine plays short.

No live generation was scored. Scripted replies measure state changes, turn handling and message delivery. They cannot establish personality, strategic accuracy, or how often a model selects the correct tool. A fresh game with the same deck and persona remains the best check of tone.

## Live follow-up

Run `node --env-file=.env audit/live-conversation.mjs --live` for a billable synthetic replay. The script checks the board after each exchange and prints the actual dialogue for review. It uses a local rules file, not production Pinecone. Use `--timing-only` to isolate response timing.

An initial fixture backdated Dwalin on round one despite a conflicting event log. That run was discarded. With an actual turn change, the starting build passed 12/12 board checks but attempted the wrong turn tool once. It gave a contradictory explanation of responding to a mana ability and repeated a long haste explanation. An intermediate run twice chose the opponent attack tool for human IDs.

The follow-up full replay passed 12/12 with zero tool errors. It still produced two generic closing questions. Both are now covered by deterministic tests. A separate two-message replay with local rules retrieval kept the stack paused during a timing question and accepted the subsequent decline. The full paired runs used the model without the optional rules service. These are individual samples, not statistical evidence of reliability.
