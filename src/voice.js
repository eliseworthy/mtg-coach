// Voice in and out.
//   Speaking: ElevenLabs (character voices), or Deepgram Aura as a fallback.
//   Listening: Deepgram Nova-3, primed with the card names in play
//              ("keyterms") so Magic cards get transcribed correctly.
// On a Sprite both go through Sprites connectors (no keys on the machine).
// Locally they use DEEPGRAM_API_KEY / ELEVENLABS_API_KEY from .env.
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
      if (process.env[baseEnv]) resolved = { base: process.env[baseEnv].replace(/\/$/, ''), headers: {}, via: 'connector' };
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
        speak: e ? `elevenlabs (${e.via})` : d ? `deepgram (${d.via})` : null,
        listen: d ? `deepgram (${d.via})` : null,
        voices: voices.map(({ labels, ...v }) => v),
        defaultVoice: castVoice(voices, 'riker')?.id || null,
        voiceError,
      };
    },

    // Who plays whom, for a personality.
    async cast(persona) {
      if (!(await eleven.resolve())) return null;
      const voices = await listVoices();
      const opponent = voices.find((v) => v.id === process.env.VOICE_OPPONENT_ID) || castVoice(voices, persona, 'opponent');
      const coach = voices.find((v) => v.id === process.env.VOICE_COACH_ID) || castVoice(voices, persona, 'coach', { exclude: opponent?.id });
      return { opponent, coach };
    },

    // Returns mp3 bytes. Cached on disk by voice + text, so repeated lines
    // ("Your turn.") cost nothing.
    async speak(text, { voiceId, persona, role } = {}) {
      const clean = speechText(text).slice(0, 2500);
      if (!clean) throw Object.assign(new Error('Nothing to say.'), { status: 400 });
      const useEleven = !!(await eleven.resolve());
      if (!useEleven && !(await deepgram.resolve())) throw Object.assign(new Error('No voice service is set up.'), { status: 503 });
      let voice = voiceId;
      if (useEleven && !voice) {
        const cast = await this.cast(persona || 'friendly');
        voice = (role === 'coach' ? cast?.coach : cast?.opponent)?.id;
      }
      // Deepgram fallback: a man's voice for your opponent, a woman's for the coach.
      if (!useEleven && role === 'coach' && !process.env.DEEPGRAM_TTS_MODEL) voice = 'aura-2-thalia-en';
      const model = useEleven ? process.env.ELEVENLABS_MODEL || 'eleven_flash_v2_5' : voice || process.env.DEEPGRAM_TTS_MODEL || 'aura-2-apollo-en';
      const key = crypto.createHash('sha1').update(`${useEleven ? 'el' : 'dg'}|${voice}|${model}|${clean}`).digest('hex');
      const file = `${cacheDir}/${key}.mp3`;
      if (fs.existsSync(file)) return fs.readFileSync(file);

      const res = useEleven
        ? await call(eleven, `/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_128`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
            body: JSON.stringify({ text: clean, model_id: model }),
          })
        : await call(deepgram, `/v1/speak?model=${encodeURIComponent(model)}&encoding=mp3`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: clean }),
          });
      const audio = Buffer.from(await res.arrayBuffer());
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(file, audio);
      return audio;
    },

    async listen(audio, contentType, keyterms = []) {
      const qs = new URLSearchParams({ model: 'nova-3', smart_format: 'true', language: 'en' });
      for (const k of keyterms) qs.append('keyterm', k);
      const res = await call(deepgram, `/v1/listen?${qs}`, {
        method: 'POST',
        headers: { 'Content-Type': contentType || 'audio/webm' },
        body: audio,
      });
      const json = await res.json();
      return json.results?.channels?.[0]?.alternatives?.[0]?.transcript?.trim() || '';
    },
  };
}
