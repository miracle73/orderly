// Orderly Voice: our own GPU voice server (voice/server.py on Modal: Silero VAD + Whisper + Kokoro).
// Lambda only mints short signed call passes and serves the "brain" (agent + order state) to that server.
const crypto = require('crypto');
const enabled = () => !!(process.env.VOICE_URL && process.env.VOICE_SECRET);
const b64u = b => Buffer.from(b).toString('base64url');

// Pass the browser presents to the voice server: base64url(json).hmac, valid 2 minutes, one business only.
function callPass(bid, sid, terms, resume = false) {
  const body = b64u(JSON.stringify({ bid, sid, terms, resume, exp: Math.floor(Date.now() / 1000) + 120 }));
  return body + '.' + crypto.createHmac('sha256', process.env.VOICE_SECRET).update(body).digest('base64url');
}

// Server-to-server check for calls from the voice server.
const fromVoiceServer = req => {
  const a = Buffer.from(String(req.get('x-voice-secret') || '')), b = Buffer.from(process.env.VOICE_SECRET || '');
  return a.length === b.length && b.length > 0 && crypto.timingSafeEqual(a, b);
};

module.exports = { enabled, callPass, fromVoiceServer };
