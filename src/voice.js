// Orderly's own voice pipeline (no voice platform):
//   browser mic --stream--> Deepgram (live STT, short-lived token minted here)
//   final utterance --> /api/voice/turn --> our agent + Postgres order state --> ElevenLabs TTS --> browser
const enabled = () => !!(process.env.DEEPGRAM_API_KEY && process.env.ELEVENLABS_API_KEY);

// Short-lived Deepgram token so the browser can stream audio directly without seeing our API key.
async function sttToken() {
  const r = await fetch('https://api.deepgram.com/v1/auth/grant', {
    method: 'POST',
    headers: { Authorization: `Token ${process.env.DEEPGRAM_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttl_seconds: 60 }),
  });
  if (!r.ok) throw Object.assign(new Error('Voice is unavailable right now'), { status: 502 });
  return (await r.json()).access_token;
}

// Text -> MP3 (base64). Flash model = lowest latency.
const JESSICA = 'cgSgspJ2msm6clMCkdW9'; // default voice, works on every plan
async function speak(text, voice = process.env.ELEVENLABS_VOICE_ID || JESSICA) {
  const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voice}?output_format=mp3_44100_64`, {
    method: 'POST',
    headers: { 'xi-api-key': process.env.ELEVENLABS_API_KEY, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
    body: JSON.stringify({ text, model_id: 'eleven_flash_v2_5', voice_settings: { stability: 0.45, similarity_boost: 0.8, style: 0.25, use_speaker_boost: true } }),
  });
  if (r.status === 402 && voice !== JESSICA) return speak(text, JESSICA); // library voice needs a paid plan
  if (!r.ok) { console.error('tts', r.status, (await r.text()).slice(0, 200)); return null; }
  return Buffer.from(await r.arrayBuffer()).toString('base64');
}

module.exports = { enabled, sttToken, speak };
