# Orderly Voice Server: integration guide (for another app)

A real-time voice server on a GPU: **Silero VAD** (turn-taking) + **Whisper large-v3-turbo** (speech→text) + **Kokoro** (text→speech).
Your app supplies the "brain" (what to reply). The voice server handles listening, turn-taking, barge-in and speaking.

- **Voice server:** `https://nwadiaromiraclechukwuma--orderly-voice-voice-web.modal.run`
- **Shared secret:** `VOICE_SECRET` (64-char hex). Get it from the Orderly owner and keep it **only on your backend**.

## How it fits

```
Browser ──1. ask your backend for a pass──▶ Your backend (signs pass with VOICE_SECRET)
Browser ──2. WebSocket wss://…/ws?pass=…──▶ Voice server (GPU)
Voice server ──3. POST <your brain URL> (header x-voice-secret)──▶ Your backend → {reply}
Voice server ──4. speaks the reply (audio) ──▶ Browser
```

## 1. Wake-up (optional, recommended)
`GET https://…modal.run/warm` → `{"ok":true}`. Call it when your page loads; a sleeping GPU takes about 15–30 s to start.

## 2. Mint a call pass (your backend)
Pass = `base64url(JSON) + "." + base64url(HMAC_SHA256(VOICE_SECRET, base64url(JSON)))`. No `=` padding.

JSON fields:
| Field | Required | Meaning |
|---|---|---|
| `bid` | yes | your tenant/business id (sent back to your brain) |
| `sid` | yes | session id, `[a-zA-Z0-9_-]{8,64}`; reuse it to resume a dropped call |
| `exp` | yes | unix seconds; keep it short (now + 120) |
| `brain` | yes for other apps | **absolute URL** of your brain endpoint |
| `terms` | no | `[name, ...keywords]`: biases speech recognition toward your words (max 40) |
| `resume` | no | `true` when reconnecting a dropped call |

Node.js:
```js
const crypto = require('crypto');
function voicePass({ bid, sid, brain, terms = [], resume = false }) {
  const body = Buffer.from(JSON.stringify({ bid, sid, brain, terms, resume, exp: Math.floor(Date.now() / 1000) + 120 })).toString('base64url');
  return body + '.' + crypto.createHmac('sha256', process.env.VOICE_SECRET).update(body).digest('base64url');
}
// Give the browser: { url: 'wss://nwadiaromiraclechukwuma--orderly-voice-voice-web.modal.run/ws', pass, sessionId: sid }
```

## 3. Implement your brain endpoint (your backend)
`POST <brain URL>`. The voice server sends header `x-voice-secret: <VOICE_SECRET>`; reject the request if it doesn't match (use a constant-time compare).

Request body:
```json
{ "businessId": "<bid>", "sessionId": "<sid>", "greet": false, "resume": false,
  "messages": [ { "role": "user", "content": "..." }, { "role": "assistant", "content": "..." } ] }
```
- `greet: true` means the call just started: return your opening line.
- `resume: true` (with greet) means the call reconnected: return something like "Sorry, the line dropped, please go on."
- Otherwise reply to the last user message. `messages` is the full conversation so far.

Response (within about 10 s; the hard limit is 40 s):
```json
{ "reply": "Text to speak.", "order": null }
```
- Write `reply` for the ear: short, no links, markdown or emojis, numbers in words.
- If `reply` contains "goodbye" / "bye bye" / "have a nice day", the call ends after it's spoken.
- `order` is optional: any JSON, forwarded to the browser for display.

## 4. Browser WebSocket protocol
Connect: `new WebSocket(url + '?pass=' + encodeURIComponent(pass))`, `binaryType = 'arraybuffer'`.

**Audio format (both directions): 16 kHz, mono, 8-bit G.711 μ-law**, binary frames (send about 50 ms = 800 bytes per frame).

Client → server:
| Frame | Meaning |
|---|---|
| binary | microphone audio (μ-law 16 kHz) |
| `{"type":"hangup"}` | caller ended the call |

Server → client:
| Frame | Meaning |
|---|---|
| binary | assistant voice (μ-law 16 kHz); queue and play in order |
| `{"type":"state","v":"listening\|thinking\|speaking"}` | status for the UI |
| `{"type":"user","text":"..."}` | what the caller said |
| `{"type":"bot","text":"...","order":{...}}` | what the assistant will say |
| `{"type":"stop"}` | caller interrupted: **stop and clear all queued audio now** |
| `{"type":"end"}` | hang up after the queued audio finishes |
| `{"type":"error","text":"..."}` | recoverable problem; show it |

A bad or expired pass closes the socket with code **4401**.

## 5. Browser reference client
Copy the `<script type="module">` voice block from `public/call.html` in the Orderly repo. It contains:
- **Mic:** an AudioWorklet that downsamples to 16 kHz and encodes μ-law.
- **Playback:** μ-law decoding and gapless scheduled playback in a 16 kHz `AudioContext`.
- **Reconnect:** reuses `sessionId` and sets `resume`.
- **Handling:** `stop`, `end`, and the status display.

Use `getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })`. Echo cancellation matters for barge-in.

## 6. Limits and behaviour
- **Turn-taking:**
  - It replies after about 0.5 s of silence.
  - It waits up to 1.4 s when the speech sounds unfinished ("and…", "um…").
  - If the caller speaks over the bot for about 0.3 s, the bot stops talking.
- **Language:** English, including Nigerian, British and American accents, plus Pidgin.
- **Capacity:** up to 12 concurrent calls per GPU container, and up to 3 containers. The GPU sleeps after 5 idle minutes.
- **Latency (warm):** first greeting audio in under 1 s; replies about 1.5–2.5 s after the caller stops, plus your brain's time.
- **Security:**
  - Never send `VOICE_SECRET` to the browser.
  - Keep passes short-lived.
  - Validate `x-voice-secret` on your brain.
