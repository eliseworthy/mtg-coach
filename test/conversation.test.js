import {execFileSync} from 'node:child_process';
import {test} from 'vitest';

// No network calls, production state or Git history needed in CI.
test('conversation replays preserve player intent and response windows',()=>{
  execFileSync(process.execPath,['audit/conversation.mjs','work'],{encoding:'utf8'});
});
