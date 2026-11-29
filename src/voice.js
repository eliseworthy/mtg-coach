// Voice in and out.
//   Speaking: ElevenLabs character voices when it can speak, otherwise
//             Deepgram Aura-2, with its own cast.
//   Listening: Deepgram Nova-3, primed with the card names in play
//              ("keyterms") so Magic cards get transcribed correctly.
// On a Sprite both go through Sprites connectors (no keys on the machine).
// Fly's ElevenLabs connector is for voice agents and refuses text-to-speech,
// so on a Sprite the speaking is Deepgram's (its connector allows /v1/listen
// and /v1/speak). Locally they use DEEPGRAM_API_KEY / ELEVENLABS_API_KEY.
// If neither is set up, the browser's built-in speech takes over.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { dataPath } from './store.js';
import { discover } from './gateway.js';

const NUM = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
const COLOR = { W: 'white', U: 'blue', B: 'black', R: 'red', G: 'green', C: 'colorless', S: 'snow', X: 'X', P: 'Phyrexian' };
const MTG_WORDS = ['mana', 'untap', 'commander', 'command zone', 'graveyard', 'exile', 'trample', 'flying', 'deathtouch', 'lifelink', 'scry', 'mulligan', 'planeswalker', 'counterspell'];

// Make chat text sound right out loud: "{2}{G}" → "two green", drop card ids.
export function speechText(text) {
  return String(text)
    .replace(/<\/?coach>/gi, ' ')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/\s*\((?:[ctp]\d+(?:,\s*)?)+\)/g, '')
    .replace(/\b[ctp]\d+\b\s*/g, '')
    .replace(/\{T\}/g, ' tap ')
    .replace(/\{Q\}/g, ' untap ')
    .replace(/\{(\d+)\}/g, (_, n) => ` ${NUM[Number(n)] || n} `)
    .replace(/\{([WUBRGC])\/([WUBRGCP])\}/g, (_, a, b) => ` ${COLOR[a]} or ${COLOR[b]} `)
    .replace(/\{([WUBRGCSXP])\}/g, (_, c) => ` ${COLOR[c]} `)
    .replace(/[*_#`>|]/g, '')
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

// Card names worth priming the transcriber with, most useful first.
export function keytermsFor(game, max = 70) {
  if (!game) return MTG_WORDS;
  const s = game.s;
  const names = [];
  const add = (n) => n && !names.includes(n) && names.push(n);
  for (const c of s.human.command) add(c.name);
  for (const c of s.agent.command) add(c.name);
  for (const c of s.human.battlefield) if (!c.token) add(c.name);
  for (const c of s.agent.battlefield) if (!c.token) add(c.name);
  for (const line of s.humanDeckList || []) {
    const n = line.replace(/^\d+\s+/, '');
    if (!/^(Plains|Island|Swamp|Mountain|Forest|Wastes)$/.test(n)) add(n);
  }
  const terms = names.filter((n) => n.length <= 48).slice(0, max - 6);
  return [...terms, ...MTG_WORDS].slice(0, max);
}

// Voice casting: which ElevenLabs voice plays which character. Voices are
// chosen from the ones in your account by their labels (gender, accent, age,
// description), with a shortlist of preferred names first. Override any of
// them with VOICE_OPPONENT_ID / VOICE_COACH_ID in .env.
const RIKER = { names: ['Brian', 'Adam', 'Eric', 'Chris', 'Will', 'Bill'], gender: 'male', accent: /american/, age: /middle/, words: /deep|confident|warm|resonant|smooth|charming|authoritative/, avoid: /old|elderly|young|child|whisper/ };
export const CASTING = {
  riker: RIKER,
  riker_imzadi: RIKER,
  weird_uncle: { names: ['Bill', 'Clyde', 'Arnold', 'Dave', 'Brian'], gender: 'male', accent: /american/, age: /old|elderly|middle/, words: /raspy|gravel|grumpy|gruff|crisp|veteran|old|husky|character/, avoid: /young|child|whisper/ },
  friendly: { names: ['Liam', 'Chris', 'Will', 'Eric', 'Charlie'], gender: 'male', accent: /american/, age: /young|middle/, words: /friendly|casual|upbeat|conversational|warm|articulate/, avoid: /old|elderly|whisper/ },
  focused: { names: ['Daniel', 'George', 'Callum', 'Brian'], gender: 'male', accent: /british|american/, age: /middle/, words: /calm|authoritative|measured|deep|crisp|news|professional/, avoid: /child|whisper|young/ },
  coach: { names: ['Matilda', 'Sarah', 'Alice', 'Laura', 'Rachel', 'Charlotte', 'Jessica'], gender: 'female', accent: /american|british/, age: /young|middle/, words: /calm|warm|soft|friendly|professional|educational|reassuring|clear|confident/, avoid: /child|whisper|old|elderly/ },
};

function voiceText(v) {
  return `${JSON.stringify(v.labels || {})} ${v.description || ''}`.toLowerCase();
}

export function castVoice(voices, persona = 'friendly', role = 'opponent', { exclude } = {}) {
  const spec = role === 'coach' ? CASTING.coach : CASTING[persona] || CASTING.friendly;
  const score = (v) => {
    const t = voiceText(v);
    const gender = v.labels?.gender?.toLowerCase() || (/\bfemale\b/.test(t) ? 'female' : /\bmale\b/.test(t) ? 'male' : '');
    let n = 0;
    const nameRank = spec.names.findIndex((name) => (v.name || '').toLowerCase().split(/[\s-]/)[0] === name.toLowerCase());
    if (nameRank >= 0) n += 12 - nameRank;
    if (gender === spec.gender) n += 6;
    else if (gender) n -= 12;
    if (spec.accent.test(t)) n += 3;
    if (spec.age.test(v.labels?.age?.toLowerCase() || t)) n += 2;
    if (spec.words.test(t)) n += 3;
    if (spec.avoid.test(t)) n -= 4;
    if (v.id === exclude) n -= 100;
    return n;
  };
  return [...voices].sort((a, b) => score(b) - score(a))[0] || null;
}

// The Deepgram Aura-2 cast. Override with DEEPGRAM_VOICE_OPPONENT /
// DEEPGRAM_VOICE_COACH (e.g. aura-2-saturn-en). Voices:
// https://developers.deepgram.com/docs/tts-models
const ZEUS = { id: 'aura-2-zeus-en', name: 'Zeus', description: 'masculine, American, deep, smooth, trustworthy' };
export const AURA_CASTING = {
  riker: ZEUS,
  riker_imzadi: ZEUS,
  weird_uncle: { id: 'aura-2-atlas-en', name: 'Atlas', description: 'masculine, American, mature, enthusiastic, friendly' },
  friendly: { id: 'aura-2-aries-en', name: 'Aries', description: 'masculine, American, warm, energetic' },
  focused: { id: 'aura-2-draco-en', name: 'Draco', description: 'masculine, British, warm baritone' },
  coach: { id: 'aura-2-harmonia-en', name: 'Harmonia', description: 'feminine, American, calm, clear, empathetic' },
};

export function castAura(persona = 'friendly', role = 'opponent') {
  const env = role === 'coach' ? process.env.DEEPGRAM_VOICE_COACH : process.env.DEEPGRAM_VOICE_OPPONENT || process.env.DEEPGRAM_TTS_MODEL;
  if (env) return { id: env, name: env.replace(/^aura-2-|-en$/g, ''), description: 'set in .env' };
  return role === 'coach' ? AURA_CASTING.coach : AURA_CASTING[persona] || AURA_CASTING.friendly;
}

// Old name, kept for anything that still calls it.
export const pickDefaultVoice = (voices) => castVoice(voices, 'riker', 'opponent');

function makeProvider({ name, keyEnv, baseEnv, directBase, authHeader }) {
  let resolved = null;
  let failed = null;
  return {
    name,
    async resolve() {
      if (resolved) return resolved;
      const key = process.env[keyEnv];
      // A connector's gateway URL, e.g. a Sprites custom connector for ElevenLabs.
      if (process.env[baseEnv]) resolved = { base: process.env[baseEnv].trim().replace(/\/+$/, '').replace(/\/v1$/, ''), headers: {}, via: 'connector' };
      else if (key) resolved = { base: directBase, headers: authHeader(key), via: 'API key' };
      else {
        if (failed && Date.now() - failed < 60_000) return null; // don't re-probe every request
        try {
          resolved = { base: await discover(name), headers: {}, via: 'connector' };
        } catch {
          failed = Date.now();
          return null;
        }
      }
      return resolved;
    },
  };
}

export function makeVoice({ cacheDir = dataPath('tts') } = {}) {
  const eleven = makeProvider({
    name: 'elevenlabs',
    keyEnv: 'ELEVENLABS_API_KEY',
    baseEnv: 'ELEVENLABS_BASE_URL',
    directBase: 'https://api.elevenlabs.io',
    authHeader: (k) => ({ 'xi-api-key': k }),
  });
  const deepgram = makeProvider({
    name: 'deepgram',
    keyEnv: 'DEEPGRAM_API_KEY',
    baseEnv: 'DEEPGRAM_BASE_URL',
    directBase: 'https://api.deepgram.com',
    authHeader: (k) => ({ Authorization: `Token ${k}` }),
  });
  let voiceList = null;
  // Set once ElevenLabs refuses to speak (Fly's connector does), so we stop
  // asking and use Deepgram.
  let elevenMute = null;
  let elevenMuteUntil = 0;
  const elevenMuted = () => !!elevenMute && Date.now() < elevenMuteUntil;
  const elevenSpeaks = async () => !elevenMuted() && !!(await eleven.resolve());

  async function call(provider, path, init = {}, timeout = 30_000) {
    const p = await provider.resolve();
    if (!p) throw new Error(`${provider.name} isn't set up.`);
    const res = await fetch(`${p.base}${path}`, { ...init, headers: { ...p.headers, ...(init.headers || {}) }, signal: AbortSignal.timeout(timeout) });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`${provider.name} returned ${res.status}: ${body.slice(0, 300)}`);
    }
    return res;
  }

  async function listVoices() {
    if (voiceList) return voiceList;
    if (!(await eleven.resolve())) return [];
    let json;
    try {
      json = await (await call(eleven, '/v1/voices')).json();
    } catch {
      json = await (await call(eleven, '/v2/voices?page_size=100')).json();
    }
    voiceList = (json.voices || []).map((v) => ({
      id: v.voice_id,
      name: v.name,
      description: [v.labels?.gender, v.labels?.accent, v.labels?.age, v.labels?.description || v.description].filter(Boolean).join(', '),
      labels: v.labels,
      preview: v.preview_url || null,
    }));
    return voiceList;
  }

  function cached(parts, make) {
    const file = `${cacheDir}/${crypto.createHash('sha1').update(parts.join('|')).digest('hex')}.mp3`;
    if (fs.existsSync(file)) return fs.readFileSync(file);
    return make().then((audio) => {
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(file, audio);
      return audio;
    });
  }

  async function speakEleven(clean, { voiceId, persona, role }) {
    let voice = voiceId;
    if (!voice) {
      const voices = await listVoices();
      const opponent = voices.find((v) => v.id === process.env.VOICE_OPPONENT_ID) || castVoice(voices, persona || 'friendly', 'opponent');
      voice = role === 'coach'
        ? (voices.find((v) => v.id === process.env.VOICE_COACH_ID) || castVoice(voices, persona || 'friendly', 'coach', { exclude: opponent?.id }))?.id
        : opponent?.id;
    }
    if (!voice) throw new Error('No ElevenLabs voices in the account.');
    const model = process.env.ELEVENLABS_MODEL || 'eleven_flash_v2_5';
    return cached(['el', voice, model, clean], async () => {
      const res = await call(eleven, `/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_128`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
        body: JSON.stringify({ text: clean, model_id: model }),
      });
      return Buffer.from(await res.arrayBuffer());
    });
  }

  async function speakDeepgram(clean, model) {
    return cached(['dg', model, model, clean], async () => {
      const res = await call(deepgram, `/v1/speak?model=${encodeURIComponent(model)}&encoding=mp3`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: clean }),
      });
      return Buffer.from(await res.arrayBuffer());
    });
  }

  // Spaces as %20 (not +) and one `keyterm=` per card, so the query survives proxies.
  async function transcribe(audio, contentType, keyterms = [], extra = []) {
    const params = [['model', 'nova-3'], ['smart_format', 'true'], ['language', 'en'], ...keyterms.map((k) => ['keyterm', k]), ...extra.map((x) => ['extra', x])];
    const qs = params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
    const res = await call(deepgram, `/v1/listen?${qs}`, {
      method: 'POST',
      headers: { 'Content-Type': contentType || 'audio/webm' },
      body: audio,
    });
    return res.json();
  }

  return {
    async status() {
      const [e, d] = await Promise.all([eleven.resolve(), deepgram.resolve()]);
      let voices = [];
      let voiceError = null;
      if (e) {
        try {
          voices = await listVoices();
        } catch (err) {
          voiceError = err.message;
        }
      }
      return {
        speak: e && !elevenMuted() ? `elevenlabs (${e.via})` : d ? `deepgram (${d.via})` : null,
        elevenMute: elevenMuted() ? elevenMute : null,
        listen: d ? `deepgram (${d.via})` : null,
        voices: voices.map(({ labels, ...v }) => v),
        defaultVoice: castVoice(voices, 'riker')?.id || null,
        voiceError,
      };
    },

    // Who plays whom, for a personality.
    async cast(persona) {
      if (!(await elevenSpeaks())) {
        if (!(await deepgram.resolve())) return null;
        return { provider: 'deepgram', opponent: castAura(persona, 'opponent'), coach: castAura(persona, 'coach') };
      }
      const voices = await listVoices();
      const opponent = voices.find((v) => v.id === process.env.VOICE_OPPONENT_ID) || castVoice(voices, persona, 'opponent');
      const coach = voices.find((v) => v.id === process.env.VOICE_COACH_ID) || castVoice(voices, persona, 'coach', { exclude: opponent?.id });
      return { provider: 'elevenlabs', opponent, coach };
    },

    // Returns mp3 bytes. Cached on disk by voice + text, so repeated lines
    // ("Your turn.") cost nothing.
    // `only` ('elevenlabs' | 'deepgram') skips the fallback, for check-voice.
    async speak(text, { voiceId, persona, role, only } = {}) {
      const clean = speechText(text).slice(0, 2500);
      if (!clean) throw Object.assign(new Error('Nothing to say.'), { status: 400 });
      if (only === 'deepgram') return speakDeepgram(clean, castAura(persona, role === 'coach' ? 'coach' : 'opponent').id);
      const hasDeepgram = only === 'elevenlabs' ? false : !!(await deepgram.resolve());
      if (await elevenSpeaks()) {
        try {
          return await speakEleven(clean, { voiceId, persona, role });
        } catch (e) {
          // Refused or no key: stop asking. Fly's own ElevenLabs connector never
          // allows speech (403 "not supported"); a key problem (401) gets
          // retried in 5 minutes, in case it's fixed in the dashboard meanwhile.
          const code = Number(e.message.match(/returned (\d{3})/)?.[1]);
          if (code === 401 || code === 403) {
            elevenMute = e.message;
            elevenMuteUntil = /not supported/i.test(e.message) ? Infinity : Date.now() + 5 * 60_000;
            console.log(`ElevenLabs can't speak right now (${e.message.slice(0, 160)}). Using Deepgram voices.`);
          }
          if (!hasDeepgram) throw e;
        }
      }
      if (!hasDeepgram) throw Object.assign(new Error('No voice service is set up.'), { status: 503 });
      return speakDeepgram(clean, castAura(persona, role === 'coach' ? 'coach' : 'opponent').id);
    },

    async listen(audio, contentType, keyterms = []) {
      const json = await transcribe(audio, contentType, keyterms);
      return json.results?.channels?.[0]?.alternatives?.[0]?.transcript?.trim() || '';
    },

    // For check-voice: send repeated `extra` values and see what Deepgram got back.
    async probe(audio, contentType, extra) {
      const json = await transcribe(audio, contentType, [], extra);
      return json.metadata?.extra || {};
    },
  };
}
