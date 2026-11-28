// Run: npm run check-voice
// Checks the Deepgram and ElevenLabs keys (or Sprites connectors) work.
import { loadEnv } from '../src/store.js';
loadEnv();
const { makeVoice } = await import('../src/voice.js');
const { discover } = await import('../src/gateway.js');

async function resolve(name, keyEnv, direct, auth) {
  if (process.env[keyEnv]) return { base: direct, headers: auth(process.env[keyEnv]), via: 'API key in .env' };
  try {
    return { base: await discover(name), headers: {}, via: 'Sprites connector' };
  } catch {
    return null;
  }
}

let ok = true;
const dg = await resolve('deepgram', 'DEEPGRAM_API_KEY', 'https://api.deepgram.com', (k) => ({ Authorization: `Token ${k}` }));
if (!dg) {
  console.log('✗ Deepgram: not set up (add DEEPGRAM_API_KEY to .env, or a Deepgram connector on the Sprite)');
  ok = false;
} else {
  const res = await fetch(`${dg.base}/v1/projects`, { headers: dg.headers }).catch((e) => ({ ok: false, status: e.message }));
  console.log(res.ok ? `✓ Deepgram works (${dg.via})` : `✗ Deepgram rejected the request (${res.status}) via ${dg.via}. Check the key.`);
  ok &&= res.ok;
}

const voice = makeVoice();
const st = await voice.status();
if (!st.speak?.startsWith('elevenlabs')) {
  if (process.env.ELEVENLABS_API_KEY === '') console.log('✗ ElevenLabs: ELEVENLABS_API_KEY is in .env but has no value after the = sign.');
  else console.log('✗ ElevenLabs: not set up (add ELEVENLABS_API_KEY to .env, or an ElevenLabs connector on the Sprite)');
  ok = false;
} else if (st.voiceError) {
  console.log(`✗ ElevenLabs couldn't list voices: ${st.voiceError}`);
  ok = false;
} else {
  console.log(`✓ ElevenLabs works: ${st.voices.length} voices in your account. The cast:`);
  const who = { riker: 'Commander Riker', weird_uncle: 'Your weird uncle', friendly: 'Friendly regular', focused: 'Focused grinder' };
  for (const [persona, label] of Object.entries(who)) {
    const c = await voice.cast(persona);
    console.log(`   ${label.padEnd(18)} ${c.opponent?.name || '?'}${c.opponent?.description ? ` (${c.opponent.description})` : ''}`);
  }
  const coach = (await voice.cast('riker')).coach;
  console.log(`   ${'The coach'.padEnd(18)} ${coach?.name || '?'}${coach?.description ? ` (${coach.description})` : ''}`);
  console.log('   To recast someone, set VOICE_OPPONENT_ID or VOICE_COACH_ID in .env.');
  try {
    const audio = await voice.speak('Ready.', { persona: 'riker', role: 'opponent' });
    console.log(`✓ ElevenLabs speech works (${audio.length} bytes of audio)`);
  } catch (e) {
    console.log(`✗ ElevenLabs speech failed: ${e.message}`);
    ok = false;
  }
}
if (!ok && !process.env.DEEPGRAM_API_KEY && !process.env.ELEVENLABS_API_KEY) {
  // On a Sprite: show what the gateway offers, to spot naming or access problems.
  const { gatewayList, summarize } = await import('../src/gateway.js');
  try {
    const items = summarize(await gatewayList());
    console.log('\nConnectors this Sprite can see:');
    if (!items.length) console.log('   (none — check each connector\'s Access Configuration lets this Sprite in, e.g. Name Prefix "mtg-")');
    for (const i of items) console.log(`   ${i.connected ? '✓ connected  ' : '· not set up '} ${i.name}  ${i.url}`);
  } catch (e) {
    console.log(`\nCouldn't read the Sprites gateway list (${e.message}). If you're not on a Sprite, add the keys to .env instead.`);
  }
}
process.exit(ok ? 0 : 1);
