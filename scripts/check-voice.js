// Run: npm run check-voice
// Checks that speaking and listening work, through API keys in .env or
// Sprites connectors, and shows who voices which character.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadEnv } from '../src/store.js';
loadEnv();
const { makeVoice } = await import('../src/voice.js');

// A throwaway cache, so every check makes a real request.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'check-voice-'));
const voice = makeVoice({ cacheDir: tmp });
const st = await voice.status();
const deepgramVia = st.listen?.match(/\((.+)\)/)?.[1];
let listens = false;
let speaks = null;

// Deepgram: speak a line, then transcribe that clip (tests /v1/speak and /v1/listen).
if (!deepgramVia) {
  console.log('✗ Deepgram: not set up (add DEEPGRAM_API_KEY to .env, or a Deepgram connector on the Sprite)');
} else {
  try {
    const audio = await voice.speak('Ready for battle.', { persona: 'riker', only: 'deepgram' });
    console.log(`✓ Deepgram speech works via ${deepgramVia} (${audio.length} bytes of audio)`);
    speaks = 'deepgram';
    try {
      const heard = await voice.listen(audio, 'audio/mpeg', ['Commander']);
      console.log(`✓ Deepgram listening works: it heard "${heard}"`);
      listens = true;
      // Do repeated settings (one per card name) reach Deepgram intact?
      const got = await voice.probe(audio, 'audio/mpeg', ['probe_one:Talrand, Sky Summoner', 'probe_two:ok']);
      const intact = got.probe_one === 'Talrand, Sky Summoner' && got.probe_two === 'ok';
      console.log(intact
        ? '✓ Card-name hints reach Deepgram intact'
        : `✗ Card-name hints get changed on the way to Deepgram. Sent probe_one="Talrand, Sky Summoner" and probe_two="ok"; Deepgram got ${JSON.stringify(got)}`);
      // The hints in action: the same clip transcribed without and with them.
      const line = 'I cast Ulalek, Fused Atrocity, then Talrand, Sky Summoner, and attack with Ulamog\'s Nullifier.';
      const clip = await voice.speak(line, { persona: 'friendly', only: 'deepgram' });
      const plain = await voice.listen(clip, 'audio/mpeg', []);
      const primed = await voice.listen(clip, 'audio/mpeg', ['Ulalek, Fused Atrocity', 'Talrand, Sky Summoner', "Ulamog's Nullifier"]);
      console.log(`  said:               "${line}"`);
      console.log(`  heard, no hints:    "${plain}"`);
      console.log(`  heard, with hints:  "${primed}"`);
    } catch (e) {
      console.log(`✗ Deepgram listening failed: ${e.message}`);
    }
  } catch (e) {
    console.log(`✗ Deepgram speech failed via ${deepgramVia}: ${e.message}`);
  }
}

// ElevenLabs: optional, nicer voices when it's allowed to speak.
const elevenVia = st.speak?.startsWith('elevenlabs') ? st.speak.match(/\((.+)\)/)?.[1] : null;
if (process.env.ELEVENLABS_API_KEY === '') {
  console.log('· ElevenLabs: ELEVENLABS_API_KEY is in .env but has no value after the = sign.');
} else if (!elevenVia) {
  console.log('· ElevenLabs: not set up (optional: Deepgram can do the voices).');
} else if (st.voiceError) {
  console.log(`✗ ElevenLabs couldn't list voices: ${st.voiceError}`);
} else {
  try {
    const audio = await voice.speak('Ready.', { persona: 'riker', only: 'elevenlabs' });
    console.log(`✓ ElevenLabs speech works via ${elevenVia} (${audio.length} bytes of audio)`);
    speaks = 'elevenlabs';
  } catch (e) {
    if (/not supported/i.test(e.message)) {
      console.log("· ElevenLabs is connected, but Fly's ElevenLabs connector doesn't allow text-to-speech");
      console.log('  (it\'s built for ElevenLabs voice agents), so Deepgram does the voices.');
    } else if (/returned 401/.test(e.message) && /xi-api-key|authorization/i.test(e.message)) {
      console.log("✗ ElevenLabs didn't receive your key. In the Fly connector, set Authentication method to");
      console.log('  Custom header with header name xi-api-key, and check the access token is filled in.');
    } else {
      console.log(`✗ ElevenLabs speech failed: ${e.message}`);
    }
  }
}

if (speaks) {
  const provider = (await voice.cast('riker'))?.provider || speaks;
  console.log(`\nThe cast (${provider === 'elevenlabs' ? 'ElevenLabs' : 'Deepgram Aura-2'}):`);
  const who = { riker: 'Commander Riker', weird_uncle: 'Your weird uncle', friendly: 'Friendly regular', focused: 'Focused grinder' };
  const line = (label, v) => console.log(`   ${label.padEnd(18)} ${v?.name || '?'}${v?.description ? ` (${v.description.slice(0, 90)})` : ''}`);
  for (const [persona, label] of Object.entries(who)) line(label, (await voice.cast(persona))?.opponent);
  line('The coach', (await voice.cast('riker'))?.coach);
  console.log(provider === 'elevenlabs'
    ? '   To recast someone, set VOICE_OPPONENT_ID or VOICE_COACH_ID in .env.'
    : '   To recast someone, set DEEPGRAM_VOICE_OPPONENT or DEEPGRAM_VOICE_COACH in .env (e.g. aura-2-saturn-en).');
}

const ok = listens && !!speaks;
console.log(ok ? '\nReady: voices and listening both work.' : '\nNot ready yet: see the ✗ lines above.');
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
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
