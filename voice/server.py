"""Orderly Voice: our own real-time voice server on a Modal GPU.

Browser mic (16 kHz PCM) --WebSocket--> Silero VAD (who's talking) -> turn logic (have they finished?)
-> Whisper (speech -> text) -> Orderly brain on Lambda (agent + order state) -> Kokoro (text -> voice, 24 kHz PCM)
-> back over the same WebSocket. Barge-in: caller speaks over the bot -> we stop and listen.
All models are open source and run here; no speech vendor is involved.
"""
import asyncio, base64, hashlib, hmac, json, os, re, time
import modal

WHISPER = "large-v3-turbo"
VOICE = "af_heart"  # Kokoro's warmest English voice


def bake():  # download weights at build time so calls never wait on downloads
    from faster_whisper import WhisperModel
    from kokoro import KPipeline
    from silero_vad import load_silero_vad
    WhisperModel(WHISPER, device="cpu", compute_type="int8")
    p = KPipeline(lang_code="a")
    list(p("Hello there.", voice=VOICE))
    load_silero_vad()


image = (
    modal.Image.from_registry("nvidia/cuda:12.4.1-cudnn-runtime-ubuntu22.04", add_python="3.11")
    .apt_install("espeak-ng", "git")
    .pip_install("faster-whisper==1.1.1", "kokoro==0.9.4", "silero-vad==5.1.2", "soundfile", "numpy<2.1",
                 "torch==2.6.0", "torchaudio==2.6.0", "ctranslate2==4.5.0", "fastapi[standard]", "httpx", "en_core_web_sm@https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl")
    .run_function(bake)
)
app = modal.App("orderly-voice", image=image)

UNFINISHED = re.compile(r"\b(and|or|but|so|um+|uh+|er|like|with|of|the|a|an|to|for|i want|i need|i'?d like|can i|give me|plus|also|then|because|maybe)$", re.I)
BYE = re.compile(r"\b(goodbye|bye bye|bye for now|have a (lovely|great|nice) (day|evening|night))\b", re.I)


def mulaw_decode(b, np):
    u = ~np.frombuffer(b, dtype=np.uint8).astype(np.int16) & 0xFF
    sign, exp, man = u & 0x80, (u >> 4) & 7, u & 0x0F
    mag = (((man << 3) + 0x84) << exp) - 0x84
    return np.where(sign != 0, -mag, mag).astype(np.float32) / 32768


def mulaw_encode(x, np):
    x = np.clip(x, -1, 1) * 32635
    sign = (x < 0).astype(np.uint8) * 0x80
    m = np.minimum(np.abs(x).astype(np.int32) + 0x84, 32767)
    exp = np.floor(np.log2(np.maximum(m, 1))).astype(np.int32) - 7
    exp = np.clip(exp, 0, 7)
    man = (m >> (exp + 3)) & 0x0F
    return (~(sign | (exp << 4) | man)).astype(np.uint8).tobytes()


def unfinished(t: str) -> bool:
    t = t.strip()
    return bool(UNFINISHED.search(re.sub(r"[.,!?]+$", "", t))) or not re.search(r"[.!?]$", t)


def check_pass(token: str):
    """Pass minted by Lambda: base64url(json{bid,exp}).hmac -> business id, or None."""
    try:
        body, sig = token.split(".")
        good = base64.urlsafe_b64encode(hmac.new(os.environ["VOICE_SECRET"].encode(), body.encode(), hashlib.sha256).digest()).rstrip(b"=").decode()
        if not hmac.compare_digest(sig, good): return None
        data = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
        return data if data["exp"] > time.time() else None
    except Exception:
        return None


@app.cls(gpu=["L4", "A10G", "T4"], secrets=[modal.Secret.from_name("orderly-voice")], scaledown_window=300, timeout=1800, max_containers=3)
@modal.concurrent(max_inputs=12)
class Voice:
    @modal.enter()
    def load(self):
        import numpy as np, torch
        from faster_whisper import WhisperModel
        from kokoro import KPipeline
        from silero_vad import load_silero_vad
        self.np, self.torch = np, torch
        self.stt = WhisperModel(WHISPER, device="cuda", compute_type="float16")
        self.tts = KPipeline(lang_code="a", device="cuda")
        self.gpu = asyncio.Lock()
        list(self.tts("Warming up.", voice=VOICE))  # first-run CUDA kernels
        self.stt.transcribe(np.zeros(16000, dtype=np.float32), language="en")

    # ---------- model calls (run off the event loop, one GPU job at a time) ----------
    def _transcribe(self, pcm, prompt=None):
        segs, _ = self.stt.transcribe(pcm, language="en", beam_size=1, vad_filter=False, condition_on_previous_text=False,
                                      initial_prompt=prompt, hotwords=prompt)
        return " ".join(s.text.strip() for s in segs).strip()

    def _speak(self, text):
        out = [a.cpu().numpy() if hasattr(a, "cpu") else a for _, _, a in self.tts(text, voice=VOICE, speed=1.0)]
        audio = self.np.concatenate(out) if out else self.np.zeros(0, dtype=self.np.float32)
        np = self.np
        n = int(len(audio) * 16000 / 24000)
        audio = np.interp(np.linspace(0, len(audio) - 1, n), np.arange(len(audio)), audio) if n else audio
        return mulaw_encode(audio, np)

    @modal.asgi_app()
    def web(self):
        from fastapi import FastAPI, WebSocket, WebSocketDisconnect
        from fastapi.middleware.cors import CORSMiddleware
        import httpx, numpy as np
        from silero_vad import load_silero_vad
        api = FastAPI()
        api.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])
        brain = httpx.AsyncClient(base_url=os.environ["BRAIN_URL"], timeout=40, headers={"x-voice-secret": os.environ["VOICE_SECRET"]})
        me = self

        @api.get("/warm")
        async def warm():  # the customer page calls this on load so the GPU is awake before they tap "Talk to us"
            return {"ok": True}

        @api.websocket("/ws")
        async def ws(sock: WebSocket):
            await sock.accept()
            p = check_pass(sock.query_params.get("pass", ""))
            if not p:
                await sock.close(code=4401); return
            bid, sid = p["bid"], p["sid"]
            vad = load_silero_vad()  # tiny CPU model, one per call (it keeps per-stream state)
            terms = p.get("terms", [])[:40]
            prompt = (f"A Nigerian customer speaking Nigerian English or Pidgin is calling {terms[0]}. They may ask for: " + ", ".join(terms[1:]) + ".") if terms else None  # bias Whisper toward this business's words
            msgs, state = [], {"speaking_until": 0.0, "task": None, "pending": "", "inflight": None}
            send = lambda o: sock.send_text(json.dumps(o))

            async def think(text=None, greet=False):
                try:
                    await send({"type": "state", "v": "thinking"})
                    if text: msgs.append({"role": "user", "content": text}); state["inflight"] = text
                    r = (await brain.post(p.get("brain") or "/api/voice/brain", json={"businessId": bid, "sessionId": sid, "messages": msgs, "greet": greet, "resume": bool(p.get("resume"))})).json()
                    reply = r.get("reply") or "Sorry, could you say that again?"
                    state["inflight"] = None
                    msgs.append({"role": "assistant", "content": reply})
                    await send({"type": "bot", "text": reply, "order": r.get("order")})
                    await send({"type": "state", "v": "speaking"})
                    # speak sentence by sentence so the first words play right away
                    for s in [x for x in re.split(r"(?<=[.!?])\s+", reply) if x.strip()]:
                        async with me.gpu:
                            pcm = await asyncio.to_thread(me._speak, s)
                        await sock.send_bytes(pcm)
                        state["speaking_until"] = max(state["speaking_until"], time.time()) + len(pcm) / 16000
                    if BYE.search(reply): await send({"type": "end"})
                except asyncio.CancelledError:
                    if text and msgs and msgs[-1].get("content") == text:
                        msgs.pop(); state["pending"] = (text + " " + state["pending"]).strip()  # merge into the next turn
                    state["inflight"] = None
                    raise
                except Exception as e:
                    print("think error", repr(e))
                    await send({"type": "error", "text": "I had a small hiccup. Please say that again."})

            state["task"] = asyncio.create_task(think(greet=True))

            # ---------- turn-taking over 32 ms frames ----------
            buf, talking, speech_ms, silence_ms, pre, cache = [], False, 0, 0, [], (0, "")
            leftover = np.zeros(0, dtype=np.float32)
            try:
                while True:
                    msg = await sock.receive()
                    if msg.get("type") == "websocket.disconnect": break
                    if msg.get("text"):
                        if json.loads(msg["text"]).get("type") == "hangup": break
                        continue
                    chunk = mulaw_decode(msg["bytes"], np)
                    leftover = np.concatenate([leftover, chunk])
                    while len(leftover) >= 512:
                        frame, leftover = leftover[:512], leftover[512:]
                        prob = vad(me.torch.from_numpy(frame), 16000).item()
                        if prob > 0.5:
                            speech_ms += 32; silence_ms = 0
                            if not talking and speech_ms >= 96:
                                talking = True; buf = pre[-10:]  # keep ~300 ms before speech began
                            bot_busy = state["task"] and not state["task"].done()
                            if talking and speech_ms >= 280 and (bot_busy or time.time() < state["speaking_until"]):
                                # caller is talking over us: stop speaking / drop the half-made reply, and listen
                                if bot_busy: state["task"].cancel()
                                state["speaking_until"] = 0
                                await send({"type": "stop"}); await send({"type": "state", "v": "listening"})
                        else:
                            silence_ms += 32
                            if silence_ms > 160: speech_ms = 0
                        (buf if talking else pre).append(frame)
                        if len(pre) > 20: pre = pre[-10:]
                        if talking and silence_ms >= 480:
                            audio = np.concatenate(buf)
                            if cache[0] != len(buf):  # only re-transcribe if they said more
                                async with me.gpu:
                                    cache = (len(buf), await asyncio.to_thread(me._transcribe, audio, prompt))
                            text = cache[1]
                            if text and state["task"] and not state["task"].done():  # still answering their last bit: fold it in
                                state["task"].cancel(); await asyncio.wait([state["task"]])
                            full = (state["pending"] + " " + text).strip()
                            if not text or len(audio) < 4800:
                                talking, buf, cache = False, [], (0, ""); continue
                            if unfinished(full) and silence_ms < 1400:
                                continue  # sounds unfinished: keep listening a little longer
                            talking, buf, state["pending"], cache = False, [], "", (0, "")
                            await send({"type": "user", "text": full})
                            state["task"] = asyncio.create_task(think(full))
            except WebSocketDisconnect:
                pass
            finally:
                if state["task"]: state["task"].cancel()

        return api
