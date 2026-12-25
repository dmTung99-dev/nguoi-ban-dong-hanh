const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");

// Claude và ElevenLabs giả lập, đặt trước khi nạp server.
const state = { reply: ["Dạ, cháu nghe ", "đây ạ. Hôm nay bác ", "ăn cơm chưa ạ?"], ttsFail: null, tts: [], claude: [], slow: false, claudeClosed: 0 };
const fake = http.createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c)).on("end", () => {
    const json = (s, d) => { res.writeHead(s, { "Content-Type": "application/json" }); res.end(JSON.stringify(d)); };
    if (req.url.startsWith("/v1/voices")) return json(200, { voices: [{ voice_id: "hmFd9o2cAm591QXCRbgD", name: "Hiền Anh" }] });
    if (req.url.startsWith("/v1/single-use-token")) return json(200, { token: "tok" });
    if (req.url.startsWith("/v1/text-to-speech")) {
      if (state.ttsFail) return json(401, { detail: state.ttsFail });
      const { text } = JSON.parse(b);
      state.tts.push(text);
      if (state.ttsParts) return void (async () => {
        res.writeHead(200);
        for (const p of state.ttsParts) { if (p === "HONG") return res.destroy(); res.write(p); await new Promise((r) => setTimeout(r, 60)); }
        res.end();
      })();
      // Câu đầu trả về chậm hơn để kiểm tra thứ tự.
      return setTimeout(() => { res.writeHead(200); res.end("mp3:" + text); }, state.tts.length === 1 ? 120 : 5);
    }
    if (req.url.startsWith("/v1/messages")) {
      state.claude.push({ url: req.url, beta: req.headers["anthropic-beta"], body: JSON.parse(b) });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const ev = (d) => res.write(`event: ${d.type}\ndata: ${JSON.stringify(d)}\n\n`);
      ev({ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "x", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      state.reply.forEach((text) => ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }));
      if (state.slow) return void res.on("close", () => state.claudeClosed++);
      ev({ type: "content_block_stop", index: 0 });
      ev({ type: "message_delta", delta: { stop_reason: state.reply.length ? "end_turn" : "refusal", stop_sequence: null }, usage: { output_tokens: 5 } });
      ev({ type: "message_stop" });
      return res.end();
    }
    json(404, {});
  });
});

let base, server, handleRequest, V;
test.before(async () => {
  await new Promise((r) => fake.listen(0, r));
  const url = `http://localhost:${fake.address().port}`;
  Object.assign(process.env, { ELEVEN_API_URL: url, ANTHROPIC_BASE_URL: url, ELEVENLABS_API_KEY: "SECRET-EL", ANTHROPIC_API_KEY: "SECRET-AN", ACCESS_CODE: "abc" });
  ({ handleRequest } = require("../server.js"));
  V = require("../voice-pipeline.js");
  server = http.createServer((q, s) => handleRequest(q, s));
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}`;
});
test.after(() => { for (const s of [server, fake]) { s.closeAllConnections(); s.close(); } });
test.beforeEach(() => { state.tts = []; state.claude = []; state.ttsFail = null; state.ttsParts = null; state.slow = false; state.reply = ["Dạ, cháu nghe ", "đây ạ. Hôm nay bác ", "ăn cơm chưa ạ?"]; });

const post = (path, body, headers = { "X-Access-Code": "abc" }, signal) => fetch(base + path, { method: "POST", headers, body: JSON.stringify(body), signal });
const lines = async (r) => (await r.text()).trim().split("\n").map((l) => JSON.parse(l));
const said = (l) => l.filter((x) => x.type === "sentence").map((x) => x.text);
const hello = [{ role: "assistant", text: "Dạ, cháu chào bác." }, { role: "user", text: "Chào cháu" }];

test("cắt câu: gộp câu quá ngắn, giữ số thập phân, trả phần còn lại khi kết thúc", () => {
  const s = V.sentenceSplitter();
  assert.deepEqual(s.push("Dạ. Cháu rất vui ạ. Giá 3.5 "), ["Dạ. Cháu rất vui ạ."]);
  assert.deepEqual(s.push("nghìn đồng"), []);
  assert.deepEqual(s.flush(), ["Giá 3.5 nghìn đồng"]);
});

test("mở phiên: trả về địa chỉ STT, không lộ API key", async () => {
  const r = await post("/api/voice-session", { lang: "vi", region: "bac" });
  const t = await r.text();
  assert.equal(r.status, 200);
  assert.ok(!t.includes("SECRET"));
  const u = new URL(JSON.parse(t).sttUrl);
  assert.equal(u.searchParams.get("commit_strategy"), "turn_prediction");
  assert.equal(u.searchParams.get("token"), "tok");
});

test("làm nóng giọng: chỉ đọc thử một lần cho mỗi giọng, lỗi thì lần sau thử lại", async () => {
  state.ttsFail = { message: "lỗi tạm thời" };
  assert.equal((await post("/api/voice-warm", { region: "nam" })).status, 200);
  assert.equal(state.tts.length, 0);
  state.ttsFail = null;
  await post("/api/voice-warm", { region: "nam" });
  await post("/api/voice-warm", { region: "nam" });
  assert.deepEqual(state.tts, ["Dạ."]);
});

test("ghi thời gian từng lượt ra CSV, không ghi nội dung, chặn dữ liệu lạ", async () => {
  const fs = require("node:fs"), dir = fs.mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "luot-")), file = dir + "/a/b.csv";
  process.env.TURN_REPORT_FILE = file;
  try {
    const { callId } = await (await post("/api/voice-session", { region: "nam" })).json();
    assert.match(callId, /^\d{8}-\d{6}-[0-9a-f]{4}$/);
    const send = (o) => post("/api/voice-metric", { callId, region: "nam", history: [{ role: "user", text: "BÍ MẬT" }], ...o });
    await send({ turn: 1, metric: { total: 5000.4, stt: 1000, resend: 2500, claude: 900, tts: 300, other: 300.4, sends: 2, heardChars: 40, firstChars: 25, replyChars: 90, ago: 800 } });
    await send({ turn: 2, metric: null });
    await send({ turn: 3, metric: { total: "=1+1", stt: -5 } });
    assert.equal((await send({ turn: 1, callId: "a,b" })).status, 400);
    const out = fs.readFileSync(file, "utf8"), rows = out.trim().split("\n").map((l) => l.split(","));
    assert.equal(rows.length, 4);
    assert.ok(rows.every((r) => r.length === 18));
    assert.deepEqual(rows[1].slice(2), [callId, "1", "nam", "claude-haiku-5-5", "5000", "1000", "300", "1300", "900", "2500", "300", "2", V.TTS_MODEL, "40", "25", "90"]);
    assert.deepEqual(rows[2].slice(6, 14), Array(8).fill(""));
    assert.deepEqual(rows[3].slice(6, 14), Array(8).fill(""));
    assert.ok(!out.includes("BÍ MẬT"));
  } finally { delete process.env.TURN_REPORT_FILE; fs.rmSync(dir, { recursive: true }); }
});

test("sai mã truy cập bị chặn, không gọi Claude", async () => {
  for (const p of ["/api/voice-session", "/api/voice-warm", "/api/voice-metric", "/api/voice-turn"]) assert.equal((await post(p, { history: hello }, {})).status, 403);
  assert.equal((await fetch(base + "/api/voice-diag")).status, 403);
  assert.equal(state.claude.length, 0);
});

test("lượt đầu là lời chào có sẵn, không gọi Claude", async () => {
  const l = await lines(await post("/api/voice-turn", { lang: "vi", address: "bà", name: "Lan", history: [] }));
  assert.match(said(l)[0], /chào bà Lan/);
  assert.equal(l.at(-1).type, "done");
  assert.equal(state.claude.length, 0);
});

test("trả lời theo đúng thứ tự câu dù TTS câu đầu chậm hơn", async () => {
  const l = await lines(await post("/api/voice-turn", { lang: "vi", history: hello }));
  assert.deepEqual(said(l), ["Dạ, cháu nghe đây ạ.", "Hôm nay bác ăn cơm chưa ạ?"]);
  assert.equal(Buffer.from(l[0].audio, "base64").toString(), "mp3:Dạ, cháu nghe đây ạ.");
  assert.equal(l[0].rate, 24000);
  const { body } = state.claude[0];
  assert.equal(body.model, "claude-haiku-5-5");
  assert.equal(body.messages[0].role, "user");
  assert.equal(body.messages.at(-1).content, "Chào cháu");
  assert.equal(body.fallbacks, undefined);
});

test("Sonnet bật chuyển mô hình dự phòng khi bị từ chối", async () => {
  await lines(await post("/api/voice-turn", { brain: "smart", history: hello }));
  assert.equal(state.claude[0].body.model, "claude-sonnet-5-5");
  assert.equal(state.claude[0].body.fallbacks, "default");
  assert.match(state.claude[0].beta, /server-side-fallback/);
});

test("Claude không trả lời gì thì vẫn nói một câu lịch sự", async () => {
  state.reply = [];
  assert.match(said(await lines(await post("/api/voice-turn", { history: hello })))[0], /nói sang chuyện khác/);
});

test("tài khoản ElevenLabs bị khoá: báo đúng lý do", async () => {
  state.ttsFail = { status: "detected_unusual_activity", message: "Unusual activity detected" };
  const l = await lines(await post("/api/voice-turn", { history: hello }));
  assert.equal(l.length, 1);
  assert.match(l[0].message, /khoá gói miễn phí/);
});

test("người dùng ngắt lời thì dừng gọi Claude", async () => {
  state.slow = true;
  const before = state.claudeClosed, c = new AbortController();
  const r = await post("/api/voice-turn", { history: hello }, undefined, c.signal);
  await r.body.getReader().read();
  c.abort();
  for (let i = 0; i < 40 && state.claudeClosed === before; i++) await new Promise((x) => setTimeout(x, 25));
  assert.equal(state.claudeClosed, before + 1);
});

test("dữ liệu lịch sử hỏng không làm sập máy chủ", async () => {
  for (const history of ["x", [null, 5, { role: "system", text: 3 }], { a: 1 }]) assert.equal((await lines(await post("/api/voice-turn", { history }))).at(-1).type, "done");
  assert.equal((await post("/api/voice-turn", null)).status, 200);
});

test("Netlify: gửi dần từng câu và giữ query string", async () => {
  const { default: fn } = await import("../netlify/functions/api.mjs");
  const r = await fn(new Request("http://x/.netlify/functions/api/voice-turn", { method: "POST", headers: { "x-access-code": "abc" }, body: JSON.stringify({ history: hello }) }));
  const l = await lines(r);
  assert.equal(l.length, 3);
  const c = await (await fn(new Request("http://x/api/config", { headers: { "x-access-code": "abc" } }))).json();
  assert.equal(c.hasClaudeKey, true);
});

test("nhận ra tiếng vọng từ loa, không nhầm với lời người dùng", () => {
  const { isEcho, isFiller } = require("../public/voice-call.js");
  const ai = "Dạ, hôm nay bác ăn cơm chưa ạ?";
  assert.ok(isEcho("hôm nay bác ăn cơm", ai));
  assert.ok(!isEcho("bác ăn rồi cháu ạ", ai));
  assert.ok(!isEcho("bác ăn cơm", ai, 4));
  assert.ok(isFiller("Dạ vâng."));
  assert.ok(!isFiller("Thôi"));
});

// Cuộc gọi giả: máy chủ không bao giờ trả lời, chỉ đếm số lượt được gửi.
function fakeCall() {
  const { VoiceCall } = require("../public/voice-call.js");
  const sent = [], noop = () => {};
  const post = (_, body, signal) => { sent.push(JSON.parse(JSON.stringify(body.history))); return new Promise((_, no) => signal.addEventListener("abort", () => no(new Error("abort")))); };
  const c = new VoiceCall({ ctx: { state: "running", currentTime: 0, close: async () => {} }, stream: { getTracks: () => [] }, session: {}, post, on: { mode: noop, message: noop, level: noop, latency: noop, fail: noop } });
  c.holdMs = c.holdNewMs = c.waitMs = c.resumeMs = 40;
  return { c, sent };
}
const wait = (n) => new Promise((r) => setTimeout(r, n));

// Loa giả có đồng hồ thật và máy chủ giả: script(n, send, signal) điều khiển lần gửi thứ n.
function fakeTalk(script) {
  const { VoiceCall } = require("../public/voice-call.js");
  const sent = [], said = [], modes = [], failed = [], lat = [], noop = () => {}, t0 = performance.now(), audio = Buffer.alloc(2400).toString("base64");
  const ctx = {
    state: "running", get currentTime() { return (performance.now() - t0) / 1000; }, close: async () => {},
    createBuffer: (_, n, rate) => ({ duration: n / rate, getChannelData: () => new Float32Array(n) }),
    createBufferSource() { let h; const s = { connect: noop, start(at) { h = setTimeout(() => s.onended && s.onended(), (at + s.buffer.duration) * 1000 - (performance.now() - t0)); }, stop() { clearTimeout(h); } }; return s; },
  };
  const post = async (_, body, signal) => {
    sent.push(structuredClone(body.history));
    return new Response(new ReadableStream({ start(ctl) {
      const send = (type, text) => { if (!signal.aborted) ctl.enqueue(Buffer.from(JSON.stringify({ type, text, rate: 24000, message: "hỏng", ...(type === "sentence" ? { audio, timing: { claude: 10, tts: 10 } } : {}) }) + "\n")); };
      signal.addEventListener("abort", () => ctl.error(new Error("abort")));
      script(sent.length, send);
    } }));
  };
  const c = new VoiceCall({ ctx, stream: { getTracks: () => [] }, session: {}, post, on: { mode: (m) => modes.push(m), message: (r, t) => r === "ai" && said.push(t), level: noop, latency: (d) => lat.push(d), fail: (m) => failed.push(m) } });
  c.holdMs = c.holdNewMs = 200; c.silentMs = 150; c.waitMs = 100;
  return { c, sent, said, modes, failed, lat };
}
const answer = (_, send) => { send("sentence", "Một."); send("sentence", "Hai."); send("done"); };

test("có thêm chữ khi AI đang nghĩ mà không chốt câu: giữ tiếng, yên lặng đủ lâu thì phát, không gửi lại", async () => {
  const { c, sent, said, modes, lat } = fakeTalk(answer);
  c.lastSpeech = performance.now();
  c._committed("Tôi đang học Toán.");
  c._partial("Toán."); // STT gửi lại chữ cuối của câu vừa chốt
  await wait(130);
  c._partial("Toán. Lý"); // chữ mới: tính lại từ đầu
  await wait(150);
  assert.deepEqual([said, c.mode], [[], "thinking"]);
  await wait(500);
  assert.deepEqual(said, ["Một.", "Hai."]);
  assert.equal(sent.length, 1);
  assert.equal(c.history.at(-1).text, "Một. Hai.");
  assert.deepEqual(modes, ["thinking", "speaking", "listening"]);
  assert.ok(lat[0].resend >= 250 && lat[0].other < 200, "thời gian giữ tiếng phải tính riêng"); assert.equal(lat[0].sends, 1);
  c.stop();
});

test("chữ thêm tới lúc loa đã hẹn giờ nhưng chưa kêu: vẫn giữ được tiếng và phát lại đủ câu", async () => {
  const { c, sent, said } = fakeTalk(answer);
  c._committed("Tôi đau đầu");
  await wait(40);
  assert.ok(c.sources.size > 0);
  c._partial("cái");
  assert.equal(c.sources.size, 0);
  await wait(140);
  assert.deepEqual(said, []);
  await wait(500);
  assert.deepEqual(said, ["Một.", "Hai."]);
  assert.deepEqual([sent.length, c.mode], [1, "listening"]);
  c.stop();
});

test("đang giữ tiếng mà có câu mới được chốt: bỏ câu trả lời cũ, trả lời gộp", async () => {
  const { c, sent, said } = fakeTalk((n, send) => { send("sentence", `Trả lời ${n}.`); send("done"); });
  c._committed("Tôi đau đầu");
  c._partial("và tay chân");
  await wait(100);
  c._committed("và tay chân ê ẩm");
  await wait(500);
  assert.deepEqual(said, ["Trả lời 2."]);
  assert.deepEqual(sent[1], [{ role: "user", text: "Tôi đau đầu và tay chân ê ẩm" }]);
  assert.equal(sent.length, 2);
  c.stop();
});

test("giữ tiếng lâu hơn khi có chữ mới, chữ lặp lại câu vừa chốt thì vẫn chờ ngắn", async () => {
  const run = async (extra) => {
    const { c, said } = fakeTalk(answer);
    c.holdMs = 100; c.holdNewMs = 400;
    c._committed("Có thể là thằng cháu của tôi.");
    c._partial(extra);
    await wait(280);
    const early = said.length;
    await wait(500);
    assert.deepEqual(said, ["Một.", "Hai."]);
    c.stop();
    return early > 0;
  };
  assert.equal(await run("Cháu."), true);
  assert.equal(await run("Con cò"), false);
});

test("STT chậm chốt câu: gộp chữ đang nghe rồi hỏi lại, không phát câu trả lời cũ; chốt sau đó thì không hỏi lặp", async () => {
  const start = async () => {
    const f = fakeTalk((n, send) => { send("sentence", `Trả lời ${n}.`); if (n < 2) return send("done"); setTimeout(() => { send("sentence", "Hết."); send("done"); }, 60); });
    f.c.holdNewMs = 80;
    f.c._committed("Câu chuyện.");
    f.c._partial("Về những loài vật.");
    await wait(110);
    return f;
  };
  const a = await start();
  assert.deepEqual(a.sent.map((h) => h[0].text), ["Câu chuyện.", "Câu chuyện. Về những loài vật."]);
  a.c._committed("Về những loài vật."); // chốt đúng chữ đã hỏi: không gửi lại
  await wait(400);
  assert.deepEqual([a.sent.length, a.said], [2, ["Trả lời 2.", "Hết."]]);
  a.c.stop();
  const b = await start();
  b.c._committed("Về những loài chim ở quê."); // chốt khác chữ tạm: thay chữ tạm, không lặp
  assert.equal(b.sent[2][0].text, "Câu chuyện. Về những loài chim ở quê.");
  b.c.stop();
  const d = await start();
  await wait(130); // AI đang nói
  assert.equal(d.c.mode, "speaking");
  d.c._partial("Về những loài vật. Dạ."); // chữ đã hỏi rồi: không ngắt lời AI
  assert.equal(d.c.mode, "speaking");
  d.c._partial("Về những loài vật nha, kể về con mèo"); // nói tiếp thật: vẫn ngắt được
  assert.equal(d.c.mode, "listening");
  d.c.stop();
});

test("gộp chữ chưa chốt: một chữ lẻ thì bỏ qua, tiếng ồn nói mãi thì chỉ gộp 2 lần rồi trả lời", async () => {
  const { c, sent, said } = fakeTalk(answer);
  c.holdMs = c.holdNewMs = 60;
  c._committed("Tôi đi chợ về.");
  c._partial("Đúng.");
  await wait(450);
  assert.deepEqual([sent.length, said.length], [1, 2]);
  c.stop();
  const b = fakeTalk((n, send) => setTimeout(() => answer(n, send), 40));
  b.c.holdMs = b.c.holdNewMs = 30;
  b.c._committed("Tôi đi chợ về.");
  for (const x of ["anh ơi", "anh ơi ăn cơm", "anh ơi ăn cơm chưa vậy", "anh ơi ăn cơm chưa vậy mở cửa ra"]) { b.c._partial(x); await wait(45); }
  await wait(300);
  assert.equal(b.sent.length, 3);
  assert.ok(b.said.length > 0);
  b.c.stop();
});

test("người dùng mới Ừm để nghĩ: chờ nói tiếp rồi trả lời gộp, không nói tiếp thì vẫn trả lời", async () => {
  const a = fakeTalk(answer);
  a.c.waitMs = 150; a.c.resumeMs = 300;
  a.c._committed("Ừm.");
  await wait(60);
  a.c._partial("Có thể"); // nói tiếp: chờ tới khi chốt câu
  await wait(200);
  assert.equal(a.sent.length, 0);
  a.c._committed("Có thể là thằng cháu của tôi.");
  assert.deepEqual(a.sent[0], [{ role: "user", text: "Ừm. Có thể là thằng cháu của tôi." }]);
  await wait(400);
  assert.equal(a.sent.length, 1);
  a.c.stop();
  const b = fakeCall();
  b.c._committed("Ừm.");
  assert.equal(b.sent.length, 0);
  await wait(100);
  assert.equal(b.sent.length, 1);
  b.c.stop();
  const d = fakeCall(); // kết thúc cuộc gọi lúc đang chờ
  d.c._committed("Ừm."); d.c.stop();
  await wait(100);
  assert.equal(d.sent.length, 0);
});

test("Claude đứng im: tự gửi lại đúng một lần, câu tới chậm sau đó vẫn được phát", async () => {
  const { c, sent, said } = fakeTalk((n, send) => { if (n === 2) setTimeout(() => answer(n, send), 250); });
  c._committed("Tôi đau đầu");
  await wait(800);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], sent[0]);
  assert.deepEqual(said, ["Một.", "Hai."]);
  c.stop();
});

test("Claude trả lời kịp thì không gửi lại; gửi lại vì chờ lâu rồi gặp lỗi thì vẫn được thử thêm một lần", async () => {
  const ok = fakeTalk(answer);
  ok.c._committed("Tôi đau đầu");
  await wait(400);
  assert.equal(ok.sent.length, 1);
  ok.c.stop();
  const bad = fakeTalk((n, send) => { if (n > 1) send("error"); });
  bad.c._committed("Tôi đau đầu");
  await wait(400);
  assert.equal(bad.sent.length, 3);
  assert.deepEqual(bad.failed, ["hỏng"]);
});

test("người dùng nói tiếp thật: chờ hết câu, trả lời gộp đúng một lần", async () => {
  const { c, sent } = fakeCall();
  c._committed("Tôi bị đau đầu");
  for (const s of ["và", "và tay", "và tay chân", "và tay chân ê ẩm"]) { c._partial(s); await wait(20); }
  assert.equal(sent.length, 1);
  c._committed("và tay chân ê ẩm");
  await wait(100);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], [{ role: "user", text: "Tôi bị đau đầu và tay chân ê ẩm" }]);
  c.stop();
});

test("tiếng đệm lẻ (Ừ, Dạ) khi AI đang nghĩ: không hủy câu trả lời, không hiện lên màn hình", () => {
  const { c, sent } = fakeCall(), shown = [];
  c.on.caption = (t) => shown.push(t);
  c._committed("Tôi bị đau đầu");
  for (const t of ["Ừ", "Dạ."]) { c._partial(t); c._committed(t); }
  assert.equal(c.mode, "thinking");
  assert.equal(sent.length, 1);
  assert.deepEqual(c.history, [{ role: "user", text: "Tôi bị đau đầu" }]);
  assert.deepEqual(shown, []);
  // Nói tiếp thật thì giữ tiếng lại để nghe, và hiện chữ lên.
  assert.equal(c.holdTimer, null);
  c._partial("ừ và tay chân nữa");
  assert.ok(c.holdTimer);
  assert.deepEqual(shown, ["ừ và tay chân nữa"]);
  c.stop();
});

test("báo số ký tự mỗi lượt: chờ nhận đủ câu trả lời, bị ngắt thì báo phần đã nhận, mỗi lượt báo một lần", () => {
  const { c } = fakeCall(), got = [];
  c.on.metric = (m) => got.push(m);
  c._committed("Tôi đau đầu.");
  const turn = { sentAt: 0, timing: null, done: false, firstChars: 9, replyChars: 9 };
  c._latency(turn);
  assert.equal(got.length, 0);
  turn.replyChars = 30;
  c.stop();
  assert.equal(got.length, 1);
  assert.deepEqual([got[0].heardChars, got[0].firstChars, got[0].replyChars], [12, 9, 30]);
});

test("kết thúc cuộc gọi: log có tổng kết thời gian trung bình", (t) => {
  const { c } = fakeCall(), out = [];
  t.mock.method(console, "log", (...a) => out.push(a.join(" ")));
  const d = { total: 3000, stt: 1500, resend: 0, claude: 900, tts: 300, other: 300 };
  c.stats.turns.push(d, { ...d, total: 5000, resend: 2000 }); c.stats.resent = 1;
  c.stop();
  const s = out.join("\n");
  assert.match(s, /2 lượt đo được, 0 lượt không đo được, 1 lượt phải gửi lại/);
  assert.match(s, /Trung bình 4\.00s = ElevenLabs nghe 1\.50 \+ chờ nghe thêm hoặc gửi lại 1\.00/);
  assert.match(s, /Nhanh nhất 3\.00s, chậm nhất 5\.00s/);
});

test("trả lời AI bằng một chữ (Dạ) vẫn được nhận, nhưng chỉ hiện khi đã chốt câu", () => {
  const { c, sent } = fakeCall(), shown = [], said = [];
  c.on.caption = (t) => shown.push(t); c.on.message = (r, t) => said.push(t);
  c.history.push({ role: "assistant", text: "Bác ăn cơm chưa ạ?" });
  c._partial("Dạ");
  assert.deepEqual(shown, []);
  c._committed("Dạ.");
  assert.deepEqual(said, ["Dạ."]);
  assert.equal(sent.length, 1);
  c.stop();
});

test("đo độ trễ: tính cả đoạn nói nhỏ, bỏ tiếng ồn sau câu, tách từng khâu, không giữ số cũ", (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const { c } = fakeCall(), got = [];
  c.on.latency = (d) => got.push(d); c.gateDb = -52;
  const mic = (at, db) => { now = at; c._mic({ pcm: new Int16Array([1]).buffer, db }); };
  mic(1000, -30); mic(2000, -49); // nói nhỏ dần ở cuối câu
  now = 2300; c._partial("tôi đau đầu");
  now = 3000; c._committed("Tôi đau đầu.");
  mic(3500, -40); // tiếng ồn khi đang chờ
  now = 4500; c._latency({ sentAt: 3000, timing: { claude: 900, tts: 300 } });
  assert.deepEqual(got[0], { total: 2500, stt: 1000, resend: 0, claude: 900, tts: 300, other: 300, sends: 1 });
  c._latency({ sentAt: 5000, timing: null });
  assert.equal(got[1], null);
  // Bị hủy rồi gửi lại: thời gian chờ đó không tính vào phần ElevenLabs.
  c.speechEnd = 2000; now = 7000; c._latency({ sentAt: 5500, timing: { claude: 900, tts: 300 } });
  assert.deepEqual([got[2].stt, got[2].resend, got[2].other], [1000, 2500, 300]);
  // Tiếng ồn kéo dài sau chữ cuối cùng không được coi là lời nói.
  mic(6000, -30); now = 6200; c._partial("đỡ rồi"); mic(7000, -45);
  now = 7100; c._committed("Đỡ rồi."); now = 8200; c._latency({ sentAt: 7100, timing: null });
  assert.equal(got[3].total, 2000);
  c.stop();
});

test("Haiku và Sonnet 5.5 không suy nghĩ trước, mỗi mô hình một cách tắt", async () => {
  for (const [brain, want] of [["fast", { type: "disabled" }], ["smart", { type: "between_tools" }]]) {
    await lines(await post("/api/voice-turn", { history: hello, brain }));
    assert.deepEqual(state.claude.at(-1).body.thinking, want);
  }
});

// Loa giả: đồng hồ do test điều khiển, mỗi câu dài 1 giây. tick() chạy tới thời điểm t (giây).
async function speakingCall(sentences) {
  const { c, sent } = fakeCall(), started = [];
  const ctx = c.ctx; let live = [];
  ctx.createBuffer = (_, n, rate) => ({ duration: n / rate, getChannelData: () => new Float32Array(n) });
  ctx.createBufferSource = () => { const s = { connect() {}, start(at) { s.at = at; live.push(s); started.push(s); }, stop() { live = live.filter((x) => x !== s); s.stopped = true; } }; return s; };
  const enc = (o) => new TextEncoder().encode(JSON.stringify(o) + "\n"), post = c.post;
  const audio = Buffer.alloc(2000, 1).toString("base64"); // 1000 mẫu, 1000 Hz
  let first = true;
  c.post = (p, body, signal) => {
    if (!first) return post(p, body, signal);
    first = false;
    return Promise.resolve(new Response(new ReadableStream({ start(k) { for (const text of sentences) k.enqueue(enc({ type: "sentence", text, rate: 1000, audio })); k.enqueue(enc({ type: "done" })); k.close(); } })));
  };
  const tick = async (t) => {
    ctx.currentTime = t;
    for (const s of [...live]) if (s.at + s.buffer.duration <= t) { live = live.filter((x) => x !== s); s.onended && s.onended(); }
    await wait(0);
  };
  c._committed("Chào cháu"); await wait(130); // câu đầu bắt đầu ở giây 0,1
  assert.equal(c.mode, "speaking");
  return { c, sent, tick, started, playing: () => live.length };
}
const TWO = ["Bác nhớ gọi một một năm ngay nhé.", "Bác đang ở nhà với ai ạ?"];

test("tiếng ồn làm AI dừng nhầm: tự nói tiếp từ đầu câu đang dở, không ghi lặp vào lịch sử", async () => {
  const { c, sent, tick, started, playing } = await speakingCall(TWO);
  await tick(0.5);
  c._partial("tiếng ti vi");
  assert.equal(playing(), 0); assert.equal(c.mode, "listening");
  await wait(70);
  assert.equal(c.mode, "speaking"); assert.equal(playing(), 2);
  assert.equal(started.length, 4);
  await wait(130); await tick(1.7); await wait(130); await tick(9);
  assert.equal(c.mode, "listening"); assert.equal(sent.length, 0); // không gửi thêm lượt nào
  assert.equal(c.history.length, 2); assert.equal(c.history[1].text.split("một một năm").length, 2);
  assert.equal(c.history[1].cut, undefined);
  c.stop();
});

test("STT chốt câu rỗng hoặc tiếng vọng sau khi dừng nhầm: nói tiếp ngay", async () => {
  for (const t of ["", TWO[0]]) {
    const { c, sent, tick, playing } = await speakingCall(TWO);
    await tick(0.5); c._partial("tiếng ti vi"); c._committed(t);
    assert.equal(c.mode, "speaking"); assert.equal(playing(), 2); assert.equal(sent.length, 0);
    c.stop();
  }
});

test("ồn liên tục: chỉ dừng nhầm 2 lần mỗi lượt, nhưng câu chốt thật vẫn ngắt được", async () => {
  const { c, sent, tick } = await speakingCall(TWO);
  await tick(0.5);
  for (const t of ["ti vi kêu", "ti vi kêu to"]) { c._partial(t); assert.equal(c.mode, "listening"); await wait(70); }
  c._partial("ti vi kêu to quá"); assert.equal(c.mode, "speaking");
  c._committed("Cháu ơi bác hỏi này"); assert.equal(sent.length, 1);
  c.stop();
});

test("ngắt lời thật: bỏ phần còn lại và ghi câu chưa nghe hết", async () => {
  const { c, sent, tick, playing } = await speakingCall(TWO);
  await tick(0.5);
  c._partial("khoan đã cháu"); c._committed("Khoan đã cháu.");
  assert.equal(playing(), 0); assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].slice(1), [{ role: "assistant", text: TWO[0], cut: TWO[0] }, { role: "user", text: "Khoan đã cháu." }]);
  await wait(70); assert.equal(sent.length, 1); assert.equal(c.mode, "thinking"); // không nói tiếp câu cũ
  c.stop();
});

test("câu gần như đã nói xong thì không coi là bị ngắt", async () => {
  const { c, sent, tick } = await speakingCall([TWO[0]]);
  await tick(0.9); c._committed("Bác gọi rồi cháu");
  assert.equal(sent[0][1].cut, undefined);
  c.stop();
});

test("một chữ Thôi, Cứu là dừng ngay; chữ AI vừa nói thì chờ chốt câu", async () => {
  for (const [t, mode] of [["Thôi", "listening"], ["Cứu!", "listening"], ["Bác", "speaking"]]) {
    const { c, tick } = await speakingCall(TWO);
    await tick(0.5); c._partial(t); assert.equal(c.mode, mode, t); c.stop();
  }
  const { isStop } = require("../public/voice-call.js");
  assert.ok(!isStop("thôi", "Thôi bác nghỉ nhé")); assert.ok(isStop("cứu", "Bác gọi cấp cứu ngay"));
});

test("lời hưởng ứng không ngắt lời AI", async () => {
  const { isNod } = require("../public/voice-call.js");
  for (const t of ["Dạ vâng ạ", "Ừ đúng rồi", "Ừ đúng rồi cháu ạ", "Thế à", "Ừ, phải rồi", "Yeah, that's right"]) assert.ok(isNod(t), t);
  for (const t of ["Không đúng", "Ừ nhưng mà", "Cháu ơi", "Thôi", "Ừ đau lắm", "Được rồi", "Ừ đúng", ""]) assert.ok(!isNod(t), t);
  assert.ok(isNod("ừ đúng", true)); assert.ok(!isNod("ừ đau", true));
  const { c, sent, tick, playing } = await speakingCall(TWO);
  await tick(0.5);
  for (const t of ["ừ", "ừ đúng", "ừ đúng rồi"]) c._partial(t);
  c._committed("Ừ đúng rồi.");
  assert.equal(c.mode, "speaking"); assert.equal(playing(), 2);
  await tick(1.2); await wait(1150); await tick(9);
  assert.equal(c.mode, "listening"); assert.equal(sent.length, 0); // hưởng ứng câu kể, không phải trả lời câu hỏi sau đó
  c.stop();
});

test("đáp ngắn trong lúc AI đang hỏi: AI hỏi xong rồi nhận làm câu trả lời", async () => {
  const { c, sent, tick } = await speakingCall(["Bác ăn cơm rồi phải không ạ?"]);
  await tick(0.5); c._committed("Dạ đúng rồi.");
  assert.equal(c.mode, "speaking"); assert.equal(sent.length, 0);
  await tick(2);
  assert.equal(sent.length, 1); assert.equal(sent[0].at(-1).text, "Dạ đúng rồi."); assert.equal(sent[0][1].cut, undefined);
  c.stop();
});

test("Claude được báo câu nào bị ngắt, ghi chú nằm ở lời người dùng", () => {
  const { toClaudeMessages } = require("../voice-pipeline.js");
  const h = [{ role: "user", text: "Chào" }, { role: "assistant", text: "A. B.", cut: "B." }, { role: "user", text: "Khoan" }, { role: "assistant", text: "Dạ" }, { role: "user", text: "Ừ" }];
  const m = toClaudeMessages(h, "vi");
  assert.equal(m[1].content, "A. B."); assert.match(m[2].content, /^\(Vừa ngắt lời .*"B\.".*\) Khoan$/); assert.equal(m[4].content, "Ừ");
  assert.match(toClaudeMessages(h, "en")[2].content, /^\(Interrupted/);
  assert.equal(toClaudeMessages([{ role: "assistant", text: "A", cut: { x: 1 } }, { role: "user", text: "B" }]).at(-1).content, "B");
});

test("kết thúc cuộc gọi khi đang giữ tiếng hay đang chờ Claude thì không gửi hay phát gì nữa", async () => {
  const { c, sent } = fakeCall();
  c.silentMs = 40;
  c._committed("Tôi bị đau đầu");
  c._partial("cái");
  c.stop();
  await wait(100);
  assert.equal(sent.length, 1);
});

test("lọc ồn: chặn tiếng nhỏ, giữ đầu và cuối câu của người nói gần", () => {
  const run = (noise, dbs) => {
    const { VoiceCall } = require("../public/voice-call.js");
    const sent = [];
    const c = new VoiceCall({ ctx: { state: "running" }, stream: {}, session: {}, post() {}, on: { level() {} }, noise });
    c.ws = { readyState: 1, send: (s) => sent.push(Buffer.from(JSON.parse(s).audio_base_64, "base64").readInt16LE(0)) };
    c.sttReady = true;
    dbs.forEach((db, i) => c._mic({ pcm: new Int16Array([i + 1]).buffer, db }));
    return sent;
  };
  const Q = -60, L = -30;
  // Khung 1–2 ồn nhỏ bị xoá; khung 3 (ngay trước khi nói) được giữ; sau câu nói giữ thêm một đoạn rồi mới đóng.
  assert.deepEqual(run("medium", [Q, Q, Q, L, Q, Q, Q, Q, Q, Q, Q, Q, Q]), [0, 0, 3, 4, 5, 6, 7, 8, 9, 0, 0, 0]);
  assert.deepEqual(run("medium", [-47, -47, -47]), [1, 2]);
  assert.deepEqual(run("strong", [-47, -47, -47]), [0, 0]);
  assert.deepEqual(run(undefined, [Q, Q]), [1, 2]);
});

test("lời dặn có giờ Việt Nam dù máy chủ chạy giờ quốc tế", () => {
  const { vietnamNow, buildSystemPrompt } = require("../prompts.js");
  assert.equal(vietnamNow(new Date("2026-12-24T00:07:00Z")), "7 giờ 5 phút sáng, thứ năm, ngày 24 tháng 12 năm 2026");
  assert.match(vietnamNow(new Date("2026-12-24T17:00:00Z")), /^12 giờ khuya, thứ sáu, ngày 25/);
  assert.match(buildSystemPrompt({ lang: "vi", personaName: "Mai", address: "bác", region: "nam" }), /Bây giờ ở Việt Nam là \d+ giờ/);
});

test("lời dặn kể chuyện: không soạn sẵn chuyện nào, hỏi thích gì trước; đủ lời ru và bài của đúng miền đứng đầu", () => {
  const { buildSystemPrompt } = require("../prompts.js");
  const p = (region) => buildSystemPrompt({ lang: "vi", personaName: "Mai", address: "bác", region });
  for (const x of ["Cây khế", "cây khế", "Cóc kiện trời", "Rùa và thỏ", "Lang Liêu"]) assert.ok(!p("trung").includes(x), x);
  for (const x of ["thích nghe chuyện về gì", "cháu tự chọn một chuyện", "Đi qua nhà bạn", "Ầu ơ, ví dầu", "Ru em em ngủ", "Con cò mà đi ăn đêm"]) assert.ok(p("trung").includes(x), x);
  assert.ok(p("trung").indexOf("Ru em em ngủ") < p("trung").indexOf("Ầu ơ, ví dầu"));
  assert.ok(p("nam").indexOf("Ầu ơ, ví dầu") < p("nam").indexOf("Ru em em ngủ"));
  assert.ok(!/undefined|\$\{/.test(p("bac") + p("trung")));
  assert.ok(new Set(Array.from({ length: 60 }, (_, i) => buildSystemPrompt({ lang: "vi", address: "bác", callId: "cuoc-" + i }).match(/thử đề tài "(.+?)"/)[1])).size > 3); // mỗi cuộc một đề tài
  assert.equal(buildSystemPrompt({ lang: "vi", address: "bác", callId: "x" }), buildSystemPrompt({ lang: "vi", address: "bác", callId: "x" })); // trong một cuộc thì giữ nguyên để dùng lại cache
});

test("lời dặn sửa từ phiên 9 và 10: ai kể cho ai, câu ca dao, gọi cháu, roi vọt, chữ lạ", () => {
  const { buildSystemPrompt } = require("../prompts.js");
  const p = buildSystemPrompt({ lang: "vi", personaName: "Mai", address: "chị", region: "trung" });
  for (const x of ["Phân biệt ai kể cho ai. Em vừa mời chị", "bay từ cửa phủ bay ra cánh đồng", "không tự thêm nội, ngoại", "dùng roi", "Nằm mì", "Có ghi chú bị ngắt lời"]) assert.ok(p.includes(x), x);
  assert.ok(!/undefined|\$\{/.test(p + buildSystemPrompt({ lang: "en", personaName: "Mai" })));
});

test("hiện chữ đang nghe ngay trên màn hình, bỏ qua tiếng vọng khi AI đang nói", () => {
  const { c } = fakeCall();
  const shown = [];
  c.on.caption = (t) => shown.push(t);
  c._partial("hôm nay");
  c._partial("hôm nay bác vui");
  c.history.push({ role: "assistant", text: "x" });
  c.said = "Bác ăn cơm chưa ạ"; c.mode = "speaking";
  c._partial("bác ăn cơm");
  assert.deepEqual(shown, ["hôm nay", "hôm nay bác vui"]);
  c.stop();
});

test("vừa nhận vừa phát: gửi từng mẩu ngay, không cắt đôi mẫu 16 bit, giữ thứ tự câu", async () => {
  state.ttsParts = [Buffer.alloc(4801, 1), Buffer.alloc(4801, 2), Buffer.alloc(10, 3)];
  const r = await post("/api/voice-turn", { history: hello });
  const reader = r.body.getReader(), t0 = Date.now(), first = Buffer.from((await reader.read()).value).toString();
  assert.match(first, /"type":"sentence"/);
  let all = first;
  for (let x; !(x = await reader.read()).done;) all += Buffer.from(x.value).toString();
  assert.ok(Date.now() - t0 >= 60, "mẩu đầu phải tới trước khi câu xong");
  const l = all.trim().split("\n").map((x) => JSON.parse(x));
  assert.equal(l.map((x) => x.type).join(" "), "sentence audio audio sentence audio audio done");
  const parts = l.slice(0, 3).map((x) => Buffer.from(x.audio, "base64"));
  assert.ok(parts.every((p) => p.length % 2 === 0));
  assert.deepEqual(Buffer.concat(parts), Buffer.concat(state.ttsParts));
});

test("TTS hỏng giữa câu: báo lỗi, không treo", async () => {
  state.ttsParts = [Buffer.alloc(4800), "HONG"];
  assert.equal((await lines(await post("/api/voice-turn", { history: hello }))).at(-1).type, "error");
});

test("trình duyệt phát các mẩu nối liền nhau, mỗi câu chỉ ghi chữ một lần", async () => {
  const { VoiceCall } = require("../public/voice-call.js");
  const started = [], said = [], noop = () => {};
  const ctx = {
    state: "running", currentTime: 0, close: async () => {},
    createBuffer: (_, n, rate) => ({ duration: n / rate, getChannelData: () => new Float32Array(n) }),
    createBufferSource: () => { const s = { connect: noop, start(at) { started.push([at, s.buffer.duration]); s.done = () => s.onended(); srcs.push(s); }, stop: noop }; return s; },
  };
  const srcs = [], audio = Buffer.alloc(4800).toString("base64");
  const body = [{ type: "sentence", text: "Một.", rate: 24000, audio }, { type: "audio", audio }, { type: "sentence", text: "Hai.", rate: 24000, audio }, { type: "done" }].map((x) => JSON.stringify(x)).join("\n") + "\n";
  const c = new VoiceCall({ ctx, stream: { getTracks: () => [] }, session: {}, post: async () => new Response(body), on: { mode: noop, message: (r, t) => said.push(t), level: noop, latency: noop, fail: noop } });
  await c._turn();
  await wait(450);
  assert.deepEqual(started.map(([a]) => +a.toFixed(2)), [0.1, 0.2, 0.38]);
  assert.deepEqual(said, ["Một.", "Hai."]);
  assert.equal(c.history[0].text, "Một. Hai.");
  assert.equal(c.mode, "speaking");
  srcs.forEach((s) => s.done());
  assert.equal(c.mode, "listening");
});

test("lời dặn: mặc định xưng cháu gọi bác, và đổi theo cách người nói tự xưng", () => {
  const { buildSystemPrompt } = require("../prompts.js");
  const p = buildSystemPrompt({ lang: "vi", personaName: "Mai", address: "bác", region: "bac" });
  assert.match(p, /Mặc định: xưng "cháu", gọi người đối diện là "bác"/);
  assert.match(p, /họ xưng "anh" thì gọi là "anh"/);
  assert.doesNotMatch(p, /Giữ cách xưng hô này suốt|Luôn gọi đúng là/); // không được mâu thuẫn với việc đổi xưng hô
  assert.doesNotMatch(p, /undefined/);
});

test('nghe nhầm "cô" thành "tôi" sau khi AI mời nghe kể chuyện: sửa lại trước khi gửi cho Claude', () => {
  const { toClaudeMessages } = require("../voice-pipeline.js");
  const heard = (ai, user, lang = "vi") => toClaudeMessages([{ role: "agent", text: ai }, { role: "user", text: user }], lang).at(-1).content;
  const say = "À, tôi có thể kể một câu chuyện bầy cừu và con sói.";
  for (const ai of ["Dạ, bác có muốn nghe cháu kể chuyện không ạ?", "Để cháu kể chuyện cho bác nghe nhé?", "Dạ, bác thích nghe chuyện về gì ạ?"])
    assert.equal(heard(ai, say), "À, cháu có thể kể cho tôi nghe một câu chuyện bầy cừu và con sói.", ai);
  assert.equal(heard("Bác có muốn nghe cháu kể chuyện không ạ?", "Tôi có thể kể chuyện vui."), "Cháu có thể kể cho tôi nghe chuyện vui.");
  assert.equal(heard("Anh có muốn nghe em kể chuyện không ạ?", "Tôi có thể kể chuyện vui."), "Em có thể kể cho tôi nghe chuyện vui.");
  // Người dùng muốn tự kể thật: giữ nguyên
  for (const ai of ["Bác kể cháu nghe chuyện hồi nhỏ ở quê nhé.", "Bác có chuyện gì vui kể cho cháu nghe không ạ?", "Hôm nay bác thấy trong người thế nào ạ?"])
    assert.equal(heard(ai, say), say, ai);
  assert.equal(heard("Bác có muốn nghe cháu kể chuyện không ạ?", "Để tôi kể cho cô nghe."), "Để tôi kể cho cô nghe.");
});

test("người nói tự xưng anh, chị: nhắc xưng em, chỉ gắn vào đúng tin đó, không nhắc khi là người khác", () => {
  const { toClaudeMessages } = require("../voice-pipeline.js");
  const list = [{ role: "user", text: "Anh muốn nghe thơ." }, { role: "agent", text: "Dạ, anh nghe nhé." }, { role: "user", text: "Thanh long ngon." }];
  assert.deepEqual(toClaudeMessages(list, "vi").map((m) => m.content), ['Anh muốn nghe thơ. (Gọi "anh", xưng "em".)', "Dạ, anh nghe nhé.", "Thanh long ngon."]);
  assert.equal(toClaudeMessages(list, "en")[0].content, "Anh muốn nghe thơ.");
  const noted = (text) => / \(Gọi /.test(toClaudeMessages([{ role: "user", text }], "vi")[0].content);
  for (const x of ["Ờ, anh muốn, anh muốn nghe một cái tin tức", "Chị đau ngực quá.", "Thế kể cho anh một cái chuyện"]) assert.ok(noted(x), x);
  for (const x of ["Anh nhà tôi mới đi câu về.", "Anh Ba mới qua chơi.", "Chị ấy khỏe rồi.", "Mấy anh em ngồi chơi.", "Nhớ anh hai quá.", "Tôi gọi cho anh rồi.", "Kể chuyện hai anh em đi."]) assert.ok(!noted(x), x);
});

test("lời dặn sửa từ phiên 12: xin chuyện mới thì bỏ chuyện cũ, kể đủ, đổi xưng hô cả hai chữ", () => {
  const { buildSystemPrompt } = require("../prompts.js");
  const p = buildSystemPrompt({ lang: "vi", personaName: "Mai", address: "bác", region: "trung" });
  for (const x of ["bỏ hẳn chuyện cũ", "Chuyện vui cũng phải có đoạn kết", "Đổi thì đổi cả hai chữ cùng lúc"]) assert.ok(p.includes(x), x);
});
