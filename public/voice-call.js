// Điều khiển một cuộc trò chuyện: micro → STT của ElevenLabs → /api/voice-turn → phát từng câu trả lời.
(function (root) {
  const words = (s) => (String(s).toLowerCase().normalize("NFC").match(/[\p{L}\p{N}]+/gu) || []);

  // Micro có thể nghe lại chính tiếng AI từ loa. Coi là tiếng vọng nếu phần lớn cụm từ nghe được nằm đúng thứ tự trong lời AI.
  function isEcho(heard, spoken, minWords = 2) {
    const h = words(heard), s = words(spoken);
    if (h.length < minWords || !s.length) return false;
    const n = Math.min(3, h.length);
    const grams = (w) => { const g = []; for (let i = 0; i + n <= w.length; i++) g.push(w.slice(i, i + n).join(" ")); return g; };
    const known = new Set(grams(s)), hg = grams(h);
    return hg.filter((g) => known.has(g)).length / hg.length >= 0.6;
  }
  // Tiếng đệm khi đang nghe AI nói, không phải muốn ngắt lời.
  const FILLERS = new Set(["dạ", "ừ", "ừm", "ờ", "à", "ạ", "vâng", "uh", "um", "mm", "hmm", "yeah", "yes", "ok", "okay"]);
  const isFiller = (s) => { const w = words(s); return w.length <= 2 && w.every((x) => FILLERS.has(x)); };

  const b64 = (buf) => { const a = new Uint8Array(buf); let s = ""; for (let i = 0; i < a.length; i += 8192) s += String.fromCharCode(...a.subarray(i, i + 8192)); return btoa(s); };
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)).buffer;

  const FATAL_STT = new Set(["auth_error", "quota_exceeded", "unaccepted_terms"]);

  class VoiceCall {
    // post(path, extraBody, signal) → Response.  on: { ready, mode, message, latency, level, fail }
    constructor({ ctx, stream, session, post, on }) {
      Object.assign(this, { ctx, stream, session, post, on });
      this.history = []; this.mode = "listening"; this.muted = false; this.closed = false;
      this.sources = new Set(); this.nextTime = 0; this.turnId = 0; this.turnAbort = null; this.failures = 0;
      this.said = ""; this.quietAt = 0; this.lastSpeech = 0; this.sttRetries = 0; this.started = false;
    }

    async start() {
      await this.ctx.audioWorklet.addModule("/mic-worklet.js");
      if (this.closed) return;
      this.out = this.ctx.createAnalyser(); this.out.fftSize = 512; this.out.connect(this.ctx.destination);
      this.mic = new AudioWorkletNode(this.ctx, "mic-worklet", { numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit" });
      this.mic.port.onmessage = ({ data }) => this._mic(data);
      this.ctx.createMediaStreamSource(this.stream).connect(this.mic);
      this._connect(this.session.sttUrl);
    }

    stop() {
      if (this.closed) return;
      this.closed = true;
      this._cut();
      try { this.ws && this.ws.close(); } catch {}
      this.stream.getTracks().forEach((t) => t.stop());
      this.ctx.close().catch(() => {});
    }
    _fail(message) { if (this.closed) return; this.stop(); this.on.fail(message); }
    setMuted(m) { this.muted = m; this.lastSpeech = 0; }
    outputDb() {
      if (!this.out) return -100;
      const a = new Float32Array(this.out.fftSize); this.out.getFloatTimeDomainData(a);
      return 10 * Math.log10(a.reduce((x, v) => x + v * v, 0) / a.length + 1e-10);
    }

    // ---------- Nghe ----------
    _mic({ pcm, db }) {
      if (this.closed) return;
      if (this.muted) { new Int16Array(pcm).fill(0); db = -100; } // vẫn gửi im lặng để giữ kết nối
      this.on.level(db);
      if (this.mode === "listening" && db > -45) this.lastSpeech = performance.now();
      if (this.ws && this.ws.readyState === 1 && this.sttReady)
        this.ws.send(JSON.stringify({ message_type: "input_audio_chunk", audio_base_64: b64(pcm), commit: false, sample_rate: 16000 }));
    }
    _connect(url) {
      this.sttReady = false;
      let reason = "";
      const ws = (this.ws = new WebSocket(url));
      ws.onmessage = (m) => {
        const d = JSON.parse(m.data);
        if (d.message_type === "session_started") {
          this.sttReady = true; this.sttRetries = 0;
          if (!this.started) { this.started = true; this.on.ready(); this._turn(); }
        } else if (d.message_type === "partial_transcript") this._partial(d.text || "");
        else if (d.message_type === "committed_transcript") this._committed(d.text || "");
        else if (d.error) {
          reason = String(d.error);
          console.warn("[STT]", d.message_type, d.error);
          if (FATAL_STT.has(d.message_type)) this._fail(reason);
        }
      };
      ws.onclose = (e) => { if (!this.closed && this.ws === ws) this._reconnect(e.reason || reason); };
    }
    async _reconnect(reason) {
      this.sttReady = false;
      if (++this.sttRetries > 3) return this._fail(reason || "");
      await new Promise((r) => setTimeout(r, 400 * this.sttRetries));
      if (this.closed) return;
      try {
        const r = await this.post("/api/voice-session", { resume: true });
        const s = await r.json();
        if (!r.ok) return this._fail(s.message);
        if (!this.closed) this._connect(s.sttUrl);
      } catch { if (!this.closed) this._reconnect(reason); }
    }

    _partial(text) {
      if (!words(text).length) return;
      if (this.mode === "speaking") {
        if (words(text).length >= 2 && !isFiller(text) && !isEcho(text, this.said)) this._cut(); // ngắt lời AI
      } else if (this.mode === "thinking") this._cut(); // người dùng nói tiếp: chờ nói xong rồi trả lời gộp
    }
    _committed(text) {
      text = text.trim();
      const speaking = this.mode === "speaking";
      const echo = speaking ? isEcho(text, this.said) : performance.now() - this.quietAt < 1500 && isEcho(text, this.said, 4);
      const last = this.history[this.history.length - 1];
      if (!words(text).length || echo || (speaking && isFiller(text))) {
        // Tiếng ồn đã làm dừng câu trả lời đang chuẩn bị: trả lời lại.
        if (this.mode === "listening" && (!last || last.role === "user")) this._turn();
        return;
      }
      this._cut();
      if (last && last.role === "user") last.text += " " + text;
      else this.history.push({ role: "user", text });
      this.on.message("user", text);
      this._turn();
    }

    // ---------- Trả lời ----------
    _mode(m) { if (this.mode !== m) { if (this.mode === "speaking") this.quietAt = performance.now(); this.mode = m; this.on.mode(m); } }
    _cut() {
      this.turnId++;
      if (this.turnAbort) { this.turnAbort.abort(); this.turnAbort = null; }
      for (const s of this.sources) { s.onended = null; try { s.stop(); } catch {} }
      this.sources.clear(); this.nextTime = 0;
      if (!this.closed) this._mode("listening");
    }
    async _turn(retry = false) {
      this._cut();
      const id = this.turnId, abort = (this.turnAbort = new AbortController());
      const live = () => id === this.turnId && !this.closed;
      const turn = { left: 0, done: false, played: 0, message: null };
      const settle = () => { if (live() && turn.done && !turn.left) this._mode("listening"); };
      this.said = "";
      this._mode("thinking");
      let error = "";
      try {
        const r = await this.post("/api/voice-turn", { history: this.history }, abort.signal);
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).message || "");
        const reader = r.body.getReader(), dec = new TextDecoder();
        let buf = "", finished = false;
        while (!finished) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const d = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
            if (d.type === "sentence") {
              const audio = await this.ctx.decodeAudioData(unb64(d.audio));
              if (!live()) return;
              this._play(audio, d.text, turn, live, settle);
            } else if (d.type === "error") throw new Error(d.message);
            else if (d.type === "done") finished = true;
          }
        }
        if (!finished) throw new Error("");
        this.failures = 0;
      } catch (e) {
        if (!live()) return;
        error = e.message || " ";
      }
      if (!live()) return;
      turn.done = true;
      if (error && !turn.played && !turn.left) {
        console.warn("[Turn]", error);
        if (!retry) return void this._turn(true);
        return this._fail(error.trim());
      }
      settle();
    }
    _play(audio, text, turn, live, settle) {
      const src = this.ctx.createBufferSource();
      src.buffer = audio; src.connect(this.out);
      const at = Math.max(this.ctx.currentTime + 0.02, this.nextTime);
      this.nextTime = at + audio.duration + 0.08;
      this.sources.add(src); turn.left++;
      this.said += " " + text;
      src.onended = () => { this.sources.delete(src); turn.left--; settle(); };
      src.start(at);
      // Chỉ ghi vào lịch sử những câu đã thật sự phát ra, để Claude biết đúng người dùng đã nghe tới đâu.
      setTimeout(() => {
        if (!live()) return;
        if (!turn.played++) {
          if (this.lastSpeech && this.history.length) this.on.latency(performance.now() - this.lastSpeech);
          this.lastSpeech = 0;
          turn.message = { role: "assistant", text };
          this.history.push(turn.message);
        } else turn.message.text += " " + text;
        this.on.message("ai", text);
        this._mode("speaking");
      }, Math.max(0, (at - this.ctx.currentTime) * 1000));
    }
  }

  const api = { VoiceCall, isEcho, isFiller };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.VoiceCallLib = api;
})(typeof window !== "undefined" ? window : globalThis);
