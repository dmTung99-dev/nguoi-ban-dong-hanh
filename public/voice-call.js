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
      // Đo độ trễ: khung cuối có tiếng, lúc STT trả chữ mới gần nhất, lúc người dùng nói xong câu vừa chốt (0 = chưa biết).
      this.lastSpeech = 0; this.textAt = 0; this.speechEnd = 0; this.commitAt = 0; // commitAt: lúc STT chốt câu
      this.sends = 0; // số lần gửi máy chủ cho câu hiện tại, lớn hơn 1 là đã bị hủy rồi gửi lại
      this.sttRetries = 0; this.started = false;
      this.metric = null; // số đo của lượt đang trả lời, chưa báo về máy chủ
      this.stats = { turns: [], missed: 0, resent: 0, fillers: 0, holds: 0 }; // tổng kết cuộc gọi, ghi log khi kết thúc
      this.turn = null; // lượt đang trả lời
      this.holdMs = 1000; this.holdTimer = null; // khác null: đang giữ tiếng vì có thêm chữ khi AI đang nghĩ
      this.silentMs = 5000; this.silentTimer = null; // chờ câu trả lời quá lâu thì gửi lại một lần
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
      this.sttReady = false;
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
        if (words(text).length >= 2 && !isFiller(text) && !isEcho(text, this.said)) this._cut("người dùng ngắt lời AI"); // ngắt lời AI
      } else if (this.mode === "thinking" && fresh) this._hold();
      if (this.mode !== "speaking" && this.on.caption && !isFiller(text)) this.on.caption(text); // chữ đang nghe, hiện ngay; tiếng đệm lẻ thì chờ chốt câu
    }
    // Có thêm chữ khi AI đang nghĩ: có thể là người dùng nói tiếp, cũng có thể là STT gửi lại chữ cũ hay tiếng người khác.
    // Claude vẫn trả lời tiếp, chỉ chưa phát tiếng. STT chốt câu mới thì _committed hủy lượt này và gửi lại cả hai câu; không có chữ mới thì phát.
    _hold() {
      const t = this.turn;
      if (!this.holdTimer) { this.stats.holds++; log(`Lượt #${this.turnId}: có thêm chữ khi AI đang nghĩ, tạm chưa phát tiếng`); }
      clearTimeout(this.holdTimer);
      if (this.sources.size) { this._silence(); t.left = 0; t.plan++; this.said = ""; t.items.forEach(([, s]) => (s.begun = false)); } // đã hẹn giờ phát nhưng loa chưa kêu
      this.holdTimer = setTimeout(() => {
        this.holdTimer = null;
        if (t.items.length) t.held = performance.now() - t.firstAt;
        log(`Lượt #${this.turnId}: không có chữ mới sau ${this.holdMs} ms, ${t.items.length ? `phát câu trả lời (đã giữ ${Math.round(t.held)} ms)` : "câu trả lời tới thì phát ngay"}`);
        t.items.forEach(([audio, s]) => this._play(audio, s, t));
        t.settle();
      }, this.holdMs);
    }
    _silence() {
      for (const s of this.sources) { s.onended = null; try { s.stop(); } catch {} }
      this.sources.clear(); this.nextTime = 0;
    }
    _committed(text) {
      text = text.trim();
      const speaking = this.mode === "speaking", busy = speaking || this.mode === "thinking";
      const echo = speaking ? isEcho(text, this.said) : performance.now() - this.quietAt < 1500 && isEcho(text, this.said, 4);
      const last = this.history[this.history.length - 1];
      log(`Chốt câu (${this.mode}): "${text}"`);
      // Nếu câu chốt không có thêm chữ thì tiếng nghe được sau chữ cuối cùng là tiếng ồn, không phải lời nói.
      const sameText = words(text).join(" ") === words(this.dbg.pending).join(" ");
      const speechEnd = sameText && this.textAt ? Math.min(this.lastSpeech, this.textAt) : this.lastSpeech;
      this.dbg.pending = ""; this.dbg.loud = this.dbg.soft = 0; this._touch();
      if (!words(text).length || echo || (busy && isFiller(text))) {
        log("→ Bỏ qua câu này:", !words(text).length ? "không có chữ" : echo ? `coi là tiếng vọng từ loa, AI vừa nói: "${this.said.trim()}"` : "coi là tiếng đệm khi AI đang nghĩ hoặc đang nói");
        if (this.mode === "listening" && this.on.caption) this.on.caption("");
        return;
      }
      this._cut();
      this.speechEnd = speechEnd; this.commitAt = performance.now(); this.sends = 0;
      if (last && last.role === "user") last.text += " " + text;
      else this.history.push({ role: "user", text });
      this.on.message("user", text);
      this._turn();
    }

    // ---------- Trả lời ----------
    _mode(m) { if (this.mode !== m) { if (this.mode === "speaking") this.quietAt = performance.now(); log(`Trạng thái: ${this.mode} → ${m}`); this._touch(); this.mode = m; this.on.mode(m); } }
    _cut(why) {
      if (why) log(`Dừng lượt #${this.turnId}:`, why);
      this._report();
      clearTimeout(this.holdTimer); clearTimeout(this.silentTimer); this.holdTimer = null;
      this.turnId++;
      if (this.turnAbort) { this.turnAbort.abort(); this.turnAbort = null; }
      this._silence();
      if (!this.closed) this._mode("listening");
    }
    // retry: gửi lại vì lỗi. slow: gửi lại vì chờ quá lâu. Mỗi loại chỉ một lần.
    async _turn(retry = false, slow = false) {
      this._cut();
      const id = this.turnId, abort = (this.turnAbort = new AbortController());
      const live = () => id === this.turnId && !this.closed;
      // items: các mẩu tiếng đã nhận mà loa chưa kêu; plan: tăng mỗi lần bỏ lịch phát cũ; held: số ms tiếng đã sẵn sàng nhưng bị giữ lại.
      const turn = (this.turn = { left: 0, done: false, played: 0, message: null, sentAt: performance.now(), timing: null, firstChars: 0, replyChars: 0, items: [], firstAt: 0, plan: 0, held: 0, live });
      const settle = (turn.settle = () => { if (live() && turn.done && !turn.left && !this.holdTimer) this._mode("listening"); });
      this.said = ""; this.sends++;
      this._mode("thinking");
      let error = "";
      const t0 = performance.now(), ms = () => Math.round(performance.now() - t0) + " ms";
      log(`Lượt #${id}: gửi máy chủ${retry || slow ? " (thử lại)" : ""}, ${this.history.length} tin trong lịch sử`);
      if (!slow && this.history.length) this.silentTimer = setTimeout(() => {
        warn(`Lượt #${id}: chờ ${this.silentMs} ms chưa có câu trả lời, gửi lại một lần`);
        this._turn(retry, true);
      }, this.silentMs);
      const receive = (audio, sentence) => {
        if (!audio) return;
        clearTimeout(this.silentTimer);
        if (!turn.played) { turn.firstAt ||= performance.now(); turn.items.push([audio, sentence]); }
        if (!this.holdTimer) this._play(audio, sentence, turn);
      };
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
              receive(d.audio, sentence);
            } else if (d.type === "audio") receive(d.audio, sentence);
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
        warn(`Lượt #${id}: lỗi sau ${ms()}:`, e.message || "luồng trả lời bị đứt giữa chừng", turn.items.length ? "(đã phát một phần, phần còn lại bị mất)" : "");
      }
      if (!live()) return;
      clearTimeout(this.silentTimer);
      turn.done = true;
      if (this.metric) this._report();
      if (error && !turn.items.length) {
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
    // Phát một mẩu âm thanh nối ngay sau mẩu trước. Mẩu đầu tiên chờ thêm 0,1 giây để mạng chập chờn không làm ngắt tiếng.
    _play(audio, sentence, turn) {
      const bytes = unb64(audio), pcm = new Int16Array(bytes, 0, bytes.byteLength >> 1);
      if (!pcm.length) return;
      const buffer = this.ctx.createBuffer(1, pcm.length, sentence.rate), out = buffer.getChannelData(0);
      for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768;
      const src = this.ctx.createBufferSource();
      src.buffer = buffer; src.connect(this.out);
      const now = this.ctx.currentTime, next = this.nextTime + (sentence.begun || !this.nextTime ? 0 : 0.08); // nghỉ một chút giữa hai câu
      if (sentence.begun && next < now) log(`Mạng chậm, tiếng bị ngắt ${Math.round((now - next) * 1000)} ms`);
      const at = next > now ? next : now + 0.1;
      this.nextTime = at + buffer.duration;
      this.sources.add(src); turn.left++;
      src.onended = () => { this.sources.delete(src); turn.left--; turn.settle(); };
      src.start(at);
      if (sentence.begun) return;
      sentence.begun = true;
      const { text } = sentence, { plan } = turn;
      this.said += " " + text;
      // Chỉ ghi vào lịch sử những câu đã thật sự phát ra, để Claude biết đúng người dùng đã nghe tới đâu.
      setTimeout(() => {
        if (!turn.live() || plan !== turn.plan) return;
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

  const api = { VoiceCall, isEcho, isFiller };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.VoiceCallLib = api;
})(typeof window !== "undefined" ? window : globalThis);
