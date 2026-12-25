// Điều khiển một cuộc trò chuyện: micro → STT của ElevenLabs → /api/voice-turn → phát từng câu trả lời.
(function (root) {
  const chars = (s) => String(s).trim().normalize("NFC").length; // tính cả dấu cách và dấu câu, như cách ElevenLabs tính tiền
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

  // Tiếng ngập ngừng khi đang nghĩ. "Dạ", "Ừ", "Vâng" là câu trả lời nên không nằm ở đây.
  const PAUSES = new Set(["ừm", "ờ", "à", "um", "uh", "mm", "hmm"]);
  const isHesitation = (s) => { const w = words(s); return w.length > 0 && w.length <= 2 && w.every((x) => PAUSES.has(x)); };

  // Lời hưởng ứng trong lúc nghe ("Dạ vâng ạ", "Ừ đúng rồi cháu"): người nghe đang theo dõi, không phải muốn ngắt lời.
  // partial = true: câu đang nghe dở, chấp nhận cả khi cụm cuối mới nói được một nửa ("ừ đúng…").
  const NODS = [...FILLERS, "đúng rồi", "đúng vậy", "đúng thế", "phải rồi", "phải đấy", "thế à", "thế hả", "thế ạ", "vậy à", "vậy hả", "vậy ạ", "hay quá", "hay nhỉ", "nhỉ", "i see", "that's right", "right", "uh huh", "mm hmm", "oh"].map(words);
  const VOCATIVES = new Set(["cháu", "con", "em"]);
  function isNod(text, partial = false) {
    const w = words(text);
    if (!w.length || w.length > 7) return false;
    for (let i = 0; i < w.length;) {
      const hit = NODS.filter((p) => p.every((x, k) => w[i + k] === x)).sort((a, b) => b.length - a.length)[0];
      if (hit) i += hit.length;
      else if (i && VOCATIVES.has(w[i]) && (i === w.length - 1 || (i === w.length - 2 && w[i + 1] === "ạ"))) return true; // "ừ đúng rồi cháu ạ"
      else return partial && NODS.some((p) => p.length > w.length - i && w.slice(i).every((x, k) => p[k] === x));
    }
    return true;
  }

  // Một chữ là đủ để AI dừng ngay. Bỏ qua nếu chính AI vừa nói chữ đó (có thể là tiếng vọng), trừ lời kêu cứu.
  const STOPS = new Set(["thôi", "khoan", "dừng", "ngừng", "đợi", "stop", "wait"]), CRIES = new Set(["cứu", "help"]);
  const isStop = (text, spoken) => { const w = words(text); return w.length === 1 && (CRIES.has(w[0]) || (STOPS.has(w[0]) && !words(spoken).includes(w[0]))); };
  const MAX_RESUMES = 2; // mỗi lượt chỉ dừng nhầm tối đa 2 lần; sau đó phải có câu chốt hẳn hoặc lệnh dừng mới ngắt
  const MAX_GUESSES = 2; // mỗi câu chỉ tự gộp chữ chưa chốt tối đa 2 lần, để tiếng người khác không làm AI chờ mãi
  const HEARD_ALL = 0.4; // còn dưới 0,4 giây thì coi như đã nghe hết câu

  const b64 = (buf) => { const a = new Uint8Array(buf); let s = ""; for (let i = 0; i < a.length; i += 8192) s += String.fromCharCode(...a.subarray(i, i + 8192)); return btoa(s); };
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)).buffer;

  const FATAL_STT = new Set(["auth_error", "quota_exceeded", "unaccepted_terms"]);

  // Log chẩn đoán trong Console của trình duyệt, lọc theo chữ "[Call". Giờ ở đầu dòng cùng dạng với log máy chủ để dễ đối chiếu.
  const stamp = () => { const d = new Date(); return `${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, "0")} [Call]`; };
  const log = (...a) => console.log(stamp(), ...a);
  const warn = (...a) => console.warn(stamp(), ...a);

  // Lọc ồn: tiếng nhỏ hơn ngưỡng (dB) được thay bằng im lặng trước khi gửi cho STT. Cùng mức với trang có avatar.
  const GATE_DB = { medium: -52, strong: -42 };
  const GATE_HOLD = 6; // giữ mở thêm 6 khung (600 ms) để không cắt cụt cuối câu

  const SPEECH_DB = -52; // khi không lọc ồn: tiếng lớn hơn mức này được coi là đang nói

  class VoiceCall {
    // post(path, extraBody, signal) → Response.  on: { ready, mode, message, latency, level, caption, fail }
    // noise: "medium" | "strong" (bỏ trống thì không lọc)
    constructor({ ctx, stream, session, post, on, noise }) {
      Object.assign(this, { ctx, stream, session, post, on });
      this.gateDb = GATE_DB[noise] ?? -Infinity; this.gateHold = 0; this.held = null;
      this.history = []; this.mode = "listening"; this.muted = false; this.closed = false;
      this.sources = new Set(); this.nextTime = 0; this.turnId = 0; this.turnAbort = null; this.failures = 0;
      this.said = ""; this.quietAt = 0;
      this.turn = null; this.paused = false; this.nod = ""; // lượt đang trả lời; đang tạm dừng vì nghi có người ngắt lời; lời đáp ngắn cho câu hỏi AI đang nói dở
      // Đo độ trễ: khung cuối có tiếng, lúc STT trả chữ mới gần nhất, lúc người dùng nói xong câu vừa chốt (0 = chưa biết).
      this.lastSpeech = 0; this.textAt = 0; this.speechEnd = 0; this.commitAt = 0; // commitAt: lúc STT chốt câu
      this.sends = 0; // số lần gửi máy chủ cho câu hiện tại, lớn hơn 1 là đã bị hủy rồi gửi lại
      this.sttRetries = 0; this.started = false;
      this.metric = null; // số đo của lượt đang trả lời, chưa báo về máy chủ
      this.stats = { turns: [], missed: 0, resent: 0, fillers: 0, holds: 0 }; // tổng kết cuộc gọi, ghi log khi kết thúc
      // holdTimer khác null: đang giữ tiếng vì có thêm chữ khi AI đang nghĩ. holdMs: chữ lặp lại câu vừa chốt; holdNewMs: chữ mới.
      this.holdMs = 1000; this.holdNewMs = 1500; this.holdTimer = null;
      this.silentMs = 5000; this.silentTimer = null; // chờ câu trả lời quá lâu thì gửi lại một lần
      this.guess = null; this.guesses = 0; // chữ STT chưa chốt nhưng đã gộp vào câu hỏi: { text, base }, base là câu của người dùng trước khi gộp
      this.waitMs = 1500; this.waiting = false; // người dùng mới "Ừm" để nghĩ: chờ họ nói tiếp rồi mới trả lời
      this.resumeMs = 2500; this.resumeTimer = null; // có chữ nghe dở mà không chốt câu: chờ chừng này rồi tự nói
      // Chỉ dùng cho log: lần cuối có diễn biến, lần cuối STT trả chữ, câu đang nghe dở, số khung 100 ms có tiếng mà STT chưa trả chữ.
      this.dbg = { at: performance.now(), pending: "", loud: 0, soft: 0, warned: false };
    }

    async start() {
      await this.ctx.audioWorklet.addModule("/mic-worklet.js");
      if (this.closed) return;
      this.out = this.ctx.createAnalyser(); this.out.fftSize = 512; this.out.connect(this.ctx.destination);
      this.mic = new AudioWorkletNode(this.ctx, "mic-worklet", { numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit" });
      this.mic.port.onmessage = ({ data }) => this._mic(data);
      const hp = this.ctx.createBiquadFilter(); hp.type = "highpass"; hp.frequency.value = 120; // bỏ tiếng ù trầm (quạt, xe cộ)
      this.ctx.createMediaStreamSource(this.stream).connect(hp); hp.connect(this.mic);
      log(`Bắt đầu cuộc ${this.session.callId || "?"}, lọc ồn từ ${this.gateDb} dB, AudioContext:`, this.ctx.state);
      this.ctx.onstatechange = () => log("AudioContext:", this.ctx.state);
      for (const t of this.stream.getTracks()) { t.onmute = () => warn("Micro bị hệ thống tạm ngắt"); t.onunmute = () => log("Micro hoạt động lại"); t.onended = () => warn("Micro đã dừng"); }
      this._connect(this.session.sttUrl);
    }
    _touch() { this.dbg.at = performance.now(); this.dbg.warned = false; }
    // Chỉ ghi log khi im lặng bất thường, không thay đổi cuộc gọi.
    _watch(db, open) {
      const g = this.dbg;
      if (this.mode === "listening") { if (open && db > -45) g.loud++; else if (!open && db > this.gateDb - 8) g.soft++; }
      const quiet = performance.now() - g.at, last = this.history[this.history.length - 1];
      if (g.warned || !this.started || quiet < 4000) return;
      let why = "";
      if (this.mode === "thinking") { if (quiet > 8000) why = "chờ máy chủ trả lời quá lâu"; }
      else if (this.mode === "listening") {
        if (!this.sttReady) why = "mất kết nối STT";
        else if (g.pending) why = "STT đã nghe được chữ nhưng chưa chốt câu (không có committed_transcript)";
        else if (last && last.role === "user") why = "đã có câu của người dùng nhưng không có lượt trả lời nào đang chạy";
        else if (g.loud >= 10) why = "micro có tiếng nhưng STT không trả về chữ";
        else if (g.soft >= 10) why = `có tiếng nhưng nhỏ hơn ngưỡng lọc ồn (${this.gateDb} dB). Nếu là người dùng nói thì cần nói gần hơn hoặc chọn mức Vừa`;
      }
      if (!why) return;
      g.warned = true;
      warn("⚠ KHÔNG PHẢN HỒI:", why, { mode: this.mode, giayImLang: +(quiet / 1000).toFixed(1), dangNgheDo: g.pending, khungCoTieng: g.loud, khungBiLoc: g.soft, micDb: Math.round(db), stt: this.ws && this.ws.readyState, audio: this.ctx.state, luotCuoi: last && last.role });
    }

    stop() {
      if (this.closed) return;
      this.closed = true;
      this._summary();
      this._cut();
      try { this.ws && this.ws.close(); } catch {}
      this.stream.getTracks().forEach((t) => t.stop());
      this.ctx.close().catch(() => {});
    }
    _summary() {
      const { turns, missed, resent, fillers, holds } = this.stats, n = turns.length;
      const avg = (k) => (turns.reduce((a, d) => a + d[k], 0) / n / 1000).toFixed(2);
      log(`Kết thúc cuộc ${this.session.callId || "?"}: ${n} lượt đo được, ${missed} lượt không đo được, ${resent} lượt phải gửi lại, bỏ qua ${fillers} tiếng đệm và ${holds} lần tạm giữ tiếng khi AI đang nghĩ`);
      if (n) log(`Trung bình ${avg("total")}s = ElevenLabs nghe ${avg("stt")} + chờ nghe thêm hoặc gửi lại ${avg("resend")} + Claude ${avg("claude")} + ElevenLabs đọc ${avg("tts")} + mạng và đệm ${avg("other")}. Nhanh nhất ${(Math.min(...turns.map((d) => d.total)) / 1000).toFixed(2)}s, chậm nhất ${(Math.max(...turns.map((d) => d.total)) / 1000).toFixed(2)}s`);
    }
    _fail(message) { if (this.closed) return; this.stop(); this.on.fail(message); }
    setMuted(m) { log(m ? "Tắt micro" : "Bật micro"); this.muted = m; }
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
      const wasOpen = this.gateHold > 0;
      this.gateHold = db > this.gateDb ? GATE_HOLD : Math.max(0, this.gateHold - 1);
      const open = this.gateHold > 0;
      this._watch(db, open);
      if (db > Math.max(this.gateDb, SPEECH_DB)) this.lastSpeech = performance.now(); // cùng ngưỡng với lọc ồn: đúng phần tiếng STT nghe được
      if (this.gateDb > -Infinity) {
        // Gửi chậm một khung (100 ms): khi cổng vừa mở thì khung ngay trước cũng được gửi, để không mất phụ âm đầu câu.
        const prev = this.held;
        this.held = pcm;
        if (!prev) return;
        if (!open && !wasOpen) new Int16Array(prev).fill(0);
        pcm = prev;
      }
      if (this.ws && this.ws.readyState === 1 && this.sttReady)
        this.ws.send(JSON.stringify({ message_type: "input_audio_chunk", audio_base_64: b64(pcm), commit: false, sample_rate: 16000 }));
    }
    _connect(url) {
      this.sttReady = false; this.guess = null;
      let reason = "";
      const ws = (this.ws = new WebSocket(url));
      ws.onmessage = (m) => {
        const d = JSON.parse(m.data);
        if (d.message_type === "session_started") {
          log("STT đã kết nối"); this._touch();
          this.sttReady = true; this.sttRetries = 0;
          if (!this.started) { this.started = true; this.on.ready(); this._turn(); }
        } else if (d.message_type === "partial_transcript") this._partial(d.text || "");
        else if (d.message_type === "committed_transcript") this._committed(d.text || "");
        else if (d.error) {
          reason = String(d.error);
          warn("STT báo lỗi:", d.message_type, d.error);
          if (FATAL_STT.has(d.message_type)) this._fail(reason);
        } else log("STT gửi loại tin khác:", d.message_type);
      };
      ws.onclose = (e) => { if (!this.closed) warn(`STT đóng kết nối (${e.code})`, e.reason || reason, this.dbg.pending ? `– mất câu đang nghe dở: "${this.dbg.pending}"` : ""); if (!this.closed && this.ws === ws) this._reconnect(e.reason || reason); };
    }
    async _reconnect(reason) {
      this.sttReady = false;
      log("Nối lại STT, lần", this.sttRetries + 1);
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
      // Tiếng thở hay tiếng ồn hay bị STT nghe thành "Ừ", "Dạ". Khi AI đang nghĩ thì không hủy câu trả lời vì chữ đó.
      if (this.mode === "thinking" && isFiller(text)) return this.stats.fillers++, log(`Bỏ qua tiếng đệm khi AI đang nghĩ: "${text}"`);
      const fresh = text !== this.dbg.pending;
      if (fresh) { this.textAt = performance.now(); log(`Nghe dở (${this.mode}): "${text}"`); this._touch(); }
      this.dbg.pending = text; this.dbg.loud = this.dbg.soft = 0;
      if (this.mode === "speaking") {
        const real = words(text).length >= 2 && !isNod(text, true) && !isEcho(text, this.said) && !this._guessed(text) && !(this.turn && this.turn.resumes >= MAX_RESUMES);
        if (real || isStop(text, this.said)) this._pause(text); // ngắt lời AI
      } else if (this.mode === "thinking" && fresh) this._hold(text);
      if (this.mode !== "speaking" && this.on.caption && !isFiller(text)) this.on.caption(text); // chữ đang nghe, hiện ngay; tiếng đệm lẻ thì chờ chốt câu
      if (this.paused || (fresh && !isFiller(text))) this._later(this.resumeMs);
    }
    // Đang tạm dừng vì nghi có người ngắt lời, hoặc đang chờ người dùng nói tiếp sau tiếng "Ừm": yên lặng đủ lâu thì tự nói, để không im mãi.
    _later(ms) {
      clearTimeout(this.resumeTimer);
      if (this.paused) this.resumeTimer = setTimeout(() => this._resume(`không có câu nào được chốt sau ${ms} ms`), ms);
      else if (this.waiting) this.resumeTimer = setTimeout(() => { log(`Không nghe thêm gì sau ${ms} ms, trả lời`); this._turn(); }, ms);
    }
    // Có thêm chữ khi AI đang nghĩ: có thể là người dùng nói tiếp, cũng có thể là STT gửi lại chữ cũ hay tiếng người khác.
    // Claude vẫn trả lời tiếp, chỉ chưa phát tiếng. STT chốt câu mới thì _committed hủy lượt này và gửi lại cả hai câu; không có chữ mới thì phát.
    _hold(text) {
      const t = this.turn, last = this.history[this.history.length - 1], known = new Set(words(last && last.role === "user" ? last.text : ""));
      // Chữ chưa có trong câu vừa chốt thường là người dùng nói tiếp thật: chờ lâu hơn cho STT kịp gửi chữ sau hoặc chốt câu.
      const ms = words(text).some((w) => !known.has(w)) ? this.holdNewMs : this.holdMs;
      if (!this.holdTimer) { this.stats.holds++; log(`Lượt #${this.turnId}: có thêm chữ khi AI đang nghĩ, tạm chưa phát tiếng`); }
      clearTimeout(this.holdTimer);
      if (this.sources.size) { // đã hẹn giờ phát nhưng loa chưa kêu
        this._stopSound();
        for (const c of t.chunks) { clearTimeout(c.sentence.timer); c.sentence.begun = false; c.end = 0; }
      }
      this.holdTimer = setTimeout(() => {
        this.holdTimer = null;
        // Người dùng đã nói thêm mà STT mãi chưa chốt câu: trả lời cả phần đó, không phát câu trả lời cho câu cũ.
        if (this.guesses < MAX_GUESSES && words(text).filter((w) => !known.has(w) && !FILLERS.has(w)).length >= 2) return this._take(text);
        if (t.chunks.length) t.held = performance.now() - t.firstAt;
        log(`Lượt #${this.turnId}: không có chữ mới sau ${ms} ms, ${t.chunks.length ? `phát câu trả lời (đã giữ ${Math.round(t.held)} ms)` : "câu trả lời tới thì phát ngay"}`);
        for (const c of t.chunks) this._schedule(c, t);
        t.settle();
      }, ms);
    }
    // Gộp chữ STT chưa chốt vào câu của người dùng rồi hỏi lại Claude. STT chốt câu sau đó thì _committed thay bằng chữ đã chốt.
    _take(text) {
      const last = this.history[this.history.length - 1], base = this.guess ? this.guess.base : last.text;
      log(`Lượt #${this.turnId}: STT chưa chốt câu, gộp chữ đang nghe rồi hỏi lại: "${text}"`);
      this._cut();
      this.guess = { text, base }; this.guesses++;
      last.text = base + " " + text;
      this.speechEnd = Math.min(this.lastSpeech || this.textAt, this.textAt); this.commitAt = performance.now(); this.sends = 0;
      this._turn();
    }
    // Chữ này đã nằm trong phần tự gộp, tức là đã được hỏi rồi.
    _guessed(text) { const g = this.guess && new Set(words(this.guess.text)); return !!g && words(text).every((w) => g.has(w) || FILLERS.has(w)); }
    _committed(text) {
      text = text.trim();
      const speaking = this.mode === "speaking" || this.paused, busy = speaking || this.mode === "thinking";
      const echo = speaking ? isEcho(text, this.said) : performance.now() - this.quietAt < 1500 && isEcho(text, this.said, 4);
      log(`Chốt câu (${this.mode}): "${text}"`);
      // Nếu câu chốt không có thêm chữ thì tiếng nghe được sau chữ cuối cùng là tiếng ồn, không phải lời nói.
      const sameText = words(text).join(" ") === words(this.dbg.pending).join(" ");
      const speechEnd = sameText && this.textAt ? Math.min(this.lastSpeech, this.textAt) : this.lastSpeech;
      this.dbg.pending = ""; this.dbg.loud = this.dbg.soft = 0; this._touch();
      const nod = speaking && isNod(text), guess = this.guess, asked = this._guessed(text);
      if (words(text).length) { // STT đã chốt đoạn này, câu sau tính lại từ đầu
        this.guess = null; this.guesses = 0;
        if (guess) this.on.message("user", text);
      }
      if (asked && words(text).length) {
        log("→ Câu này đã được gộp và hỏi trước rồi, không hỏi lại");
        if (this.paused) this._resume("tiếng vừa nghe đã được trả lời");
        return;
      }
      if (!words(text).length || echo || nod || (busy && isFiller(text))) {
        // Đáp ngắn trong lúc AI đang hỏi ("Dạ đúng rồi"): để AI hỏi xong rồi mới nhận làm câu trả lời.
        if (nod && !echo && this.turn && this.turn.now && /\?["”’)]*$/.test(this.turn.now.text)) this.nod = text;
        log("→ Bỏ qua câu này:", !words(text).length ? "không có chữ" : echo ? `coi là tiếng vọng từ loa, AI vừa nói: "${this.said.trim()}"` : "coi là tiếng đệm khi AI đang nghĩ hoặc đang nói");
        if (this.mode === "listening" && this.on.caption) this.on.caption("");
        if (this.paused) return this._resume("tiếng vừa nghe không phải lời ngắt");
        return;
      }
      const last = this.history[this.history.length - 1];
      if (guess && last && last.role === "user") last.text = guess.base; // thay chữ tạm bằng chữ đã chốt
      this._heard(text, speechEnd, !speaking && isHesitation(text), !guess);
    }
    // Nhận một câu của người dùng và trả lời. thinking: người dùng còn đang nghĩ, chờ một chút xem có nói tiếp không.
    _heard(text, speechEnd, thinking = false, show = true) {
      this._cut();
      const last = this.history[this.history.length - 1];
      this.speechEnd = speechEnd; this.commitAt = performance.now(); this.sends = 0;
      if (last && last.role === "user") last.text += " " + text;
      else this.history.push({ role: "user", text });
      if (show) this.on.message("user", text);
      if (thinking) { this.waiting = true; log("→ Người dùng còn đang nghĩ, chờ nói tiếp"); return this._later(this.waitMs); }
      this._turn();
    }

    // ---------- Trả lời ----------
    _mode(m) { if (this.mode !== m) { if (this.mode === "speaking") this.quietAt = performance.now(); log(`Trạng thái: ${this.mode} → ${m}`); this._touch(); this.mode = m; this.on.mode(m); } }
    _stopSound() {
      for (const s of this.sources) { s.onended = null; try { s.stop(); } catch {} }
      this.sources.clear(); this.nextTime = 0;
    }
    // Câu đang phát mà người dùng chưa nghe hết, null nếu không có.
    _unheard() {
      const t = this.turn, first = t && t.chunks.find((c) => !c.done);
      if (!first) return null;
      const s = first.sentence, left = Math.max(...t.chunks.filter((c) => c.sentence === s).map((c) => c.end || Infinity)) - this.ctx.currentTime;
      const whole = t.done || t.chunks[t.chunks.length - 1].sentence !== s; // đã nhận đủ âm thanh của câu này
      return this.paused || !whole || left >= HEARD_ALL ? s : null;
    }
    // Nghi có người ngắt lời: tắt tiếng ngay nhưng giữ lại phần chưa nói. Có câu chốt thì bỏ hẳn, không thì nói tiếp (_resume).
    _pause(text) {
      const t = this.turn;
      if (!t) return this._cut("người dùng ngắt lời AI");
      log(`Tạm dừng lượt #${this.turnId}: có thể người dùng ngắt lời ("${text}")`);
      const cur = this._unheard(), first = t.chunks.find((c) => !c.done);
      this._stopSound();
      for (const c of t.chunks) {
        if (c.sentence === cur) { if (c.done) { c.done = false; t.left++; } } // nói lại từ đầu câu cho dễ hiểu
        else if (!cur && first && c.sentence === first.sentence && !c.done) { c.done = true; t.left--; }
        if (!c.done) { clearTimeout(c.sentence.timer); c.sentence.begun = false; c.end = 0; }
      }
      this.paused = true;
      this._mode("listening");
    }
    _resume(why) {
      if (this.closed || !this.paused) return;
      const t = this.turn;
      clearTimeout(this.resumeTimer);
      this.paused = false; t.resumes++; this.dbg.pending = "";
      log(`Nói tiếp lượt #${this.turnId}: ${why}`);
      if (this.on.caption) this.on.caption("");
      this._mode("speaking");
      for (const c of t.chunks) if (!c.done) this._schedule(c, t);
      t.settle();
    }
    _cut(why) {
      if (why) log(`Dừng lượt #${this.turnId}:`, why);
      this._report();
      // Ghi lại câu người dùng chưa nghe hết, để Claude biết (xem toClaudeMessages ở máy chủ).
      if (this.turn && this.turn.message && (this.paused || this.mode === "speaking")) {
        const s = this._unheard();
        if (s && s.shown) this.turn.message.cut = s.text;
      }
      this.turn = null; this.paused = this.waiting = false; this.nod = "";
      clearTimeout(this.resumeTimer); clearTimeout(this.holdTimer); clearTimeout(this.silentTimer); this.holdTimer = null;
      this.turnId++;
      if (this.turnAbort) { this.turnAbort.abort(); this.turnAbort = null; }
      this._stopSound();
      if (!this.closed) this._mode("listening");
    }
    // retry: gửi lại vì lỗi. slow: gửi lại vì chờ quá lâu. Mỗi loại chỉ một lần.
    async _turn(retry = false, slow = false) {
      this._cut();
      const id = this.turnId, abort = (this.turnAbort = new AbortController());
      const live = () => id === this.turnId && !this.closed;
      // chunks: các mẩu tiếng đã nhận; firstAt: lúc nhận mẩu đầu; held: số ms tiếng đã sẵn sàng nhưng bị giữ lại.
      const turn = { left: 0, done: false, played: 0, message: null, sentAt: performance.now(), timing: null, firstChars: 0, replyChars: 0, chunks: [], firstAt: 0, held: 0, now: null, resumes: 0, live };
      const settle = (turn.settle = () => {
        if (!live() || !turn.done || turn.left || this.paused || this.holdTimer) return;
        const nod = this.nod;
        this._mode("listening");
        if (nod) { log(`Nhận lời đáp lúc AI đang hỏi: "${nod}"`); this._heard(nod, 0); }
      });
      this.turn = turn;
      this.said = ""; this.sends++;
      this._mode("thinking");
      let error = "";
      const t0 = performance.now(), ms = () => Math.round(performance.now() - t0) + " ms";
      log(`Lượt #${id}: gửi máy chủ${retry || slow ? " (thử lại)" : ""}, ${this.history.length} tin trong lịch sử`);
      if (!slow && this.history.length) this.silentTimer = setTimeout(() => {
        warn(`Lượt #${id}: chờ ${this.silentMs} ms chưa có câu trả lời, gửi lại một lần`);
        this._turn(retry, true);
      }, this.silentMs);
      try {
        const r = await this.post("/api/voice-turn", { history: this.history, callId: this.session.callId, turn: id }, abort.signal);
        log(`Lượt #${id}: máy chủ nhận, HTTP ${r.status} sau ${ms()}`);
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).message || "");
        const reader = r.body.getReader(), dec = new TextDecoder();
        let buf = "", finished = false, sentence = null;
        while (!finished) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const d = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
            if (!live()) return;
            if (d.type === "sentence") {
              log(`Lượt #${id}: có âm thanh sau ${ms()}: "${d.text}"`);
              turn.timing = turn.timing || d.timing;
              const n = chars(d.text); turn.firstChars ||= n; turn.replyChars += n;
              sentence = { text: d.text, rate: d.rate, begun: false };
              this._play(d.audio, sentence, turn);
            } else if (d.type === "audio") this._play(d.audio, sentence, turn);
            else if (d.type === "error") throw new Error(d.message);
            else if (d.type === "done") finished = true;
          }
        }
        if (!finished) throw new Error("");
        log(`Lượt #${id}: nhận đủ sau ${ms()}`);
        this.failures = 0;
      } catch (e) {
        if (!live()) return;
        error = e.message || " ";
        warn(`Lượt #${id}: lỗi sau ${ms()}:`, e.message || "luồng trả lời bị đứt giữa chừng", turn.chunks.length ? "(đã phát một phần, phần còn lại bị mất)" : "");
      }
      if (!live()) return;
      clearTimeout(this.silentTimer);
      turn.done = true;
      if (this.metric) this._report();
      if (error && !turn.chunks.length) {
        if (!retry) return void this._turn(true, slow);
        return this._fail(error.trim());
      }
      settle();
    }
    // Độ trễ từ lúc người dùng nói xong tới lúc loa phát tiếng đầu, tách theo từng khâu. null = lượt này không đo được.
    _latency(turn) {
      const end = this.speechEnd, { claude = 0, tts = 0 } = turn.timing || {};
      this.speechEnd = 0;
      const last = this.history[this.history.length - 1];
      this.metric = { turn, at: performance.now(), d: null, heardChars: chars(last && last.role === "user" ? last.text : "") };
      if (turn.done) queueMicrotask(() => this._report()); // đã nhận đủ câu trả lời trước khi loa kịp phát
      if (!end) { this.stats.missed++; log("Độ trễ: không đo được lượt này"); return this.on.latency(null); }
      const total = performance.now() - end, stt = Math.max(0, this.commitAt - end), resend = Math.max(0, turn.sentAt - this.commitAt) + (turn.held || 0);
      const d = { total, stt, resend, claude, tts, other: Math.max(0, total - stt - resend - claude - tts), sends: this.sends };
      this.metric.d = d;
      this.stats.turns.push(d); if (d.sends > 1) this.stats.resent++;
      const r = Math.round;
      log(`Độ trễ ${r(total)} ms = ElevenLabs nghe ${r(stt)} + chờ nghe thêm hoặc gửi lại ${r(resend)}${turn.held ? ` (giữ tiếng ${r(turn.held)})` : ""} + Claude ${r(claude)} + ElevenLabs đọc ${r(tts)} + mạng và đệm ${r(d.other)}`);
      this.on.latency(d);
    }
    // Báo số đo của lượt về máy chủ. Chờ nhận đủ câu trả lời (hoặc bị ngắt) mới báo, để biết AI đã viết bao nhiêu ký tự.
    _report() {
      const m = this.metric;
      this.metric = null;
      if (!m || !this.on.metric) return;
      const { firstChars, replyChars } = m.turn;
      log(`Số ký tự: người dùng nói ${m.heardChars}, AI trả lời ${replyChars} (câu đầu ${firstChars})`);
      this.on.metric({ ...m.d, heardChars: m.heardChars, firstChars, replyChars, ago: performance.now() - m.at });
    }
    _play(audio, sentence, turn) {
      const bytes = unb64(audio), pcm = new Int16Array(bytes, 0, bytes.byteLength >> 1);
      if (!pcm.length) return;
      const buffer = this.ctx.createBuffer(1, pcm.length, sentence.rate), out = buffer.getChannelData(0);
      for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768;
      if (!sentence.queued) { sentence.queued = true; this.said += " " + sentence.text; }
      const chunk = { buffer, sentence, done: false, end: 0 };
      clearTimeout(this.silentTimer); turn.firstAt ||= performance.now();
      turn.chunks.push(chunk); turn.left++;
      if (!this.paused && !this.holdTimer) this._schedule(chunk, turn); // đang tạm dừng hay giữ tiếng thì để đó, _resume hoặc _hold sẽ phát
    }
    // Phát một mẩu âm thanh nối ngay sau mẩu trước. Mẩu đầu tiên chờ thêm 0,1 giây để mạng chập chờn không làm ngắt tiếng.
    _schedule(chunk, turn) {
      const { buffer, sentence } = chunk, src = this.ctx.createBufferSource();
      src.buffer = buffer; src.connect(this.out);
      const now = this.ctx.currentTime, next = this.nextTime + (sentence.begun || !this.nextTime ? 0 : 0.08); // nghỉ một chút giữa hai câu
      if (sentence.begun && next < now) log(`Mạng chậm, tiếng bị ngắt ${Math.round((now - next) * 1000)} ms`);
      const at = next > now ? next : now + 0.1;
      this.nextTime = chunk.end = at + buffer.duration;
      this.sources.add(src);
      src.onended = () => { this.sources.delete(src); chunk.done = true; turn.left--; turn.settle(); };
      src.start(at);
      if (sentence.begun) return;
      sentence.begun = true;
      const { text } = sentence;
      // Chỉ ghi vào lịch sử những câu đã thật sự phát ra, để Claude biết đúng người dùng đã nghe tới đâu.
      sentence.timer = setTimeout(() => {
        if (!turn.live() || this.paused) return;
        turn.now = sentence;
        if (sentence.shown) return; // nói lại sau khi dừng nhầm: đã ghi rồi
        sentence.shown = true;
        if (!turn.played++) {
          this.dbg.pending = ""; // chữ nghe dở mà STT không chốt: không tính cho lượt sau
          if (this.history.length) this._latency(turn);
          turn.message = { role: "assistant", text };
          this.history.push(turn.message);
        } else turn.message.text += " " + text;
        this.on.message("ai", text);
        this._mode("speaking");
      }, Math.max(0, (at - this.ctx.currentTime) * 1000));
    }
  }

  const api = { VoiceCall, isEcho, isFiller, isNod, isStop };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.VoiceCallLib = api;
})(typeof window !== "undefined" ? window : globalThis);
