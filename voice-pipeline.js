// Bản CHỈ CÓ GIỌNG (/voice): ElevenLabs chỉ lo nghe (STT) và đọc (TTS), Claude (Anthropic) là bộ não.
//   Micro → STT (trình duyệt nối thẳng ElevenLabs bằng mã dùng một lần) → /api/voice-turn → Claude → TTS từng câu → loa
// API key của ElevenLabs và Anthropic chỉ nằm ở máy chủ.

const { Agent, fetch: netFetch } = require("undici");
const { buildSystemPrompt, firstMessage } = require("./prompts");

// Giữ kết nối mở giữa các lượt nói. Mặc định Node đóng sau 4 giây, nên lượt nào cũng phải kết nối lại; mạng rớt đúng gói đó là chậm thêm 1–2 giây.
const dispatcher = new Agent({ keepAliveTimeout: 60_000, connect: { timeout: 10_000 } });
const keepFetch = (url, init) => netFetch(url, { ...init, dispatcher });

const EL_API = process.env.ELEVEN_API_URL || "https://api.elevenlabs.io";

const LLMS = {
  fast: process.env.CLAUDE_MODEL_FAST || "claude-haiku-5-5",
  smart: process.env.CLAUDE_MODEL_SMART || "claude-sonnet-5-5",
};

// Giọng ElevenLabs (ID trong Voice Library). Có thể thay bằng biến môi trường.
const VOICES = {
  bac: process.env.ELEVEN_VOICE_BAC || "hmFd9o2cAm591QXCRbgD", // Hiền Anh
  trung: process.env.ELEVEN_VOICE_TRUNG || "QocxxnxEa0x8mrL2d4VT", // Thien An (Zara) – Đà Nẵng
  nam: process.env.ELEVEN_VOICE_NAM || "WFDoCi084FlAxSbpBEfC", // Saigon Lily
  en: process.env.ELEVEN_VOICE_EN || "EXAVITQu4vr4xnSDxMaL", // Sarah (giọng mặc định của ElevenLabs)
};

// Flash v2.5 (eleven_flash_v2_5) tạo giọng nhanh hơn nhưng hay đọc sai dấu tiếng Việt ("ê ẩm" thành "ê ấm"), có câu còn đọc lặp hơn 10 giây.
const TTS_MODEL = process.env.ELEVEN_TTS_MODEL || "eleven_flash_v2_5";
// PCM 16 bit, một kênh: trình duyệt phát được từng mẩu nhỏ, không phải chờ đủ cả câu như mp3.
const TTS_RATE = 24000;
const AUDIO_BLOCK = TTS_RATE * 2 / 10; // gửi mỗi mẩu ít nhất 100 ms
const STT_MODEL = process.env.ELEVEN_STT_MODEL || "scribe_v3_live";
const MAX_SECONDS = Number(process.env.VOICE_MAX_SECONDS || 600);
const MAX_HISTORY = 60; // số lượt gần nhất gửi cho Claude
const MAX_TURN_CHARS = 2000;

const elevenKey = () => (process.env.ELEVENLABS_API_KEY || process.env.ELEVEN_API_KEY || "").trim();
const claudeKey = () => (process.env.ANTHROPIC_API_KEY || "").trim();

class ServiceError extends Error {
  constructor(service, status, detail, code = "") {
    super(`${service} ${status}: ${detail}`);
    Object.assign(this, { service, status, detail, code });
  }
}

// ---------- ElevenLabs ----------
async function eleven(path, { body, method = body ? "POST" : "GET", signal } = {}) {
  const timeout = AbortSignal.timeout(20_000);
  const r = await keepFetch(EL_API + path, {
    method,
    headers: { "xi-api-key": elevenKey(), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (r.ok) return r;
  const text = await r.text();
  let d;
  try { d = JSON.parse(text).detail; } catch { /* không phải JSON */ }
  throw new ServiceError("ElevenLabs", r.status, typeof d === "string" ? d : (d && d.message) || text.slice(0, 300), (d && d.status) || "");
}

let voiceCache = { at: 0, list: null };
async function accountVoices() {
  if (voiceCache.at && Date.now() - voiceCache.at < 5 * 60_000) return voiceCache.list;
  try {
    const d = await (await eleven("/v1/voices")).json();
    voiceCache = { at: Date.now(), list: d.voices || [] };
    return voiceCache.list;
  } catch (e) {
    console.warn("[ElevenLabs] Không đọc được danh sách giọng (API key cần quyền Voices: Read):", e.message);
    voiceCache = { at: Date.now(), list: null }; // nhớ cả khi lỗi, để không hỏi lại ở mỗi lượt nói
    return null;
  }
}

async function resolveVoice(lang, region) {
  const wanted = lang === "en" ? VOICES.en : VOICES[region] || VOICES.bac;
  const list = await accountVoices();
  if (!list || !list.length || list.some((v) => v.voice_id === wanted)) return { voiceId: wanted, fallback: false };
  const labels = (v) => JSON.stringify(v.labels || {}).toLowerCase();
  const vi = lang === "vi" ? list.find((v) => /vietnam|tiếng việt|"language":"vi/.test(`${v.name} ${v.description || ""} ${labels(v)}`.toLowerCase())) : null;
  const pick = vi || list.find((v) => v.category === "premade" && /female/.test(labels(v))) || list[0];
  console.warn(`[ElevenLabs] Giọng ${wanted} chưa có trong tài khoản, tạm dùng ${pick.name} (${pick.voice_id})`);
  return { voiceId: pick.voice_id, fallback: true };
}

// Đọc một câu, trả dần từng mẩu âm thanh ngay khi ElevenLabs tạo ra.
async function* speakStream(voiceId, text, { lang, previousText, signal } = {}) {
  const r = await eleven(`/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=pcm_${TTS_RATE}`, {
    signal,
    body: { text, model_id: TTS_MODEL, language_code: lang, ...(previousText ? { previous_text: previousText } : {}) },
  });
  let rest = Buffer.alloc(0);
  for await (const chunk of r.body) {
    rest = Buffer.concat([rest, chunk]);
    if (rest.length < AUDIO_BLOCK) continue;
    const even = rest.length & ~1; // không cắt đôi một mẫu 16 bit
    yield rest.subarray(0, even);
    rest = rest.subarray(even);
  }
  if (rest.length) yield rest;
}
async function speak(voiceId, text, opts) {
  const parts = [];
  for await (const p of speakStream(voiceId, text, opts)) parts.push(p);
  return Buffer.concat(parts);
}

// Lần đầu dùng một giọng, ElevenLabs có thể mất hơn 10 giây; các lần sau dưới 1 giây.
// Đọc thử một tiếng thật ngắn trước khi người dùng bắt đầu gọi. Mỗi giọng tối đa 5 phút một lần.
const warmed = new Map();
function warmVoice(lang, region) {
  const key = lang === "en" ? "en" : region, hit = warmed.get(key);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.job;
  const t = Date.now();
  const job = (async () => {
    try {
      const { voiceId } = await resolveVoice(lang, region);
      await speak(voiceId, lang === "en" ? "Hi." : "Dạ.", { lang });
      console.log(`[Voice] Làm nóng giọng ${key}: ${Date.now() - t}ms`);
    } catch (e) {
      warmed.delete(key);
      console.warn(`[Voice] Không làm nóng được giọng ${key}:`, e.message);
    }
  })();
  warmed.set(key, { at: t, job });
  return job;
}

// Địa chỉ WebSocket STT kèm mã dùng một lần (không lộ API key).
async function sttUrl(lang) {
  const { token } = await (await eleven("/v1/single-use-token/realtime_scribe", { method: "POST" })).json();
  if (!token) throw new ServiceError("ElevenLabs", 502, "Không nhận được mã STT");
  const q = new URLSearchParams({
    model_id: STT_MODEL, token, audio_format: "pcm_16000", language_code: lang,
    commit_strategy: STT_MODEL === "scribe_v3_live" ? "turn_prediction" : "vad",
  });
  return `${EL_API.replace(/^http/, "ws")}/v1/speech-to-text/realtime?${q}`;
}

// ---------- Claude ----------
let client = null;
function anthropic() {
  if (client) return client;
  let Anthropic;
  try { Anthropic = require("@anthropic-ai/sdk"); } catch { throw new ServiceError("Anthropic", 500, "Chưa cài thư viện, hãy chạy: npm install", "no_sdk"); }
  return (client = new Anthropic({ apiKey: claudeKey(), timeout: 30_000, maxRetries: 1, fetch: keepFetch }));
}
// Mở sẵn kết nối tới Claude (yêu cầu xem thông tin mô hình, không tính tiền). Lỗi thì bỏ qua, lượt nói sẽ tự báo.
async function warmClaude() {
  if (!claudeKey()) return;
  try { await anthropic().models.retrieve(LLMS.fast, {}, { timeout: 5000, maxRetries: 0 }); } catch { /* bỏ qua */ }
}

// Sonnet 5.5 trở lên: nếu bộ lọc an toàn từ chối nhầm thì API tự chuyển sang mô hình khác. Haiku không có tính năng này.
const canFallback = (model) => /^claude-(sonnet-5-[56]|opus-5(-[56])?|fable-5-[12])$/.test(model);

// Haiku 5.5 và Sonnet 5.5 mặc định tự suy nghĩ trước ở một số lượt, làm chữ đầu tiên tới chậm thêm 1–3 giây. Trò chuyện ngắn thì không cần.
// Mỗi mô hình có cách tắt riêng, gửi nhầm là bị API từ chối. Mô hình khác (như Sonnet 5.6) không tắt được nên không gửi gì.
const THINKING_OFF = { "claude-haiku-5-5": { type: "disabled" }, "claude-sonnet-5-5": { type: "between_tools" } };

function openClaude({ model, system, messages, signal }) {
  const body = {
    model, system, messages,
    max_tokens: 4000,
    output_config: { effort: "low" }, // nói chuyện thường ngày: ưu tiên trả lời nhanh
    cache_control: { type: "ephemeral" },
    ...(THINKING_OFF[model] ? { thinking: THINKING_OFF[model] } : {}),
  };
  return canFallback(model)
    ? anthropic().beta.messages.stream({ ...body, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" }, { signal })
    : anthropic().messages.stream(body, { signal });
}

// STT hay nghe "cô" thành "tôi". AI vừa mời nghe kể chuyện mà lời đáp là "Tôi có thể kể chuyện…" thì thật ra là "Cô có thể kể chuyện…".
// Sửa ngay ở đây vì Haiku đọc lời dặn rồi vẫn nhờ ngược người dùng kể. AI vừa nhờ người dùng kể thì giữ nguyên.
const OFFERS_STORY = /nghe (cháu|em) kể|nghe (kể )?chuyện|(cháu|em) kể.* nghe/iu;
const ASKS_USER_STORY = /kể (cho )?(cháu|em) nghe|(bác|ông|bà|cô|chú|anh|chị) kể/iu;
// Thay bằng "cháu … kể cho tôi nghe" chứ không phải "cô", kẻo Claude tưởng người dùng tự xưng "cô" rồi đổi cách gọi.
const fixMisheard = (text, before) => {
  if (!OFFERS_STORY.test(before) || ASKS_USER_STORY.test(before)) return text;
  const self = /(^|[^\p{L}])em (kể|nghe)/iu.test(before) ? "em" : "cháu";
  return text.replace(/(^|[^\p{L}])(t)ôi có thể kể(?! cho)/giu, (_, lead, t) => `${lead}${t === "T" ? self[0].toUpperCase() + self.slice(1) : self} có thể kể cho tôi nghe`);
};

// Haiku hay đổi được nửa chừng: gọi "anh" mà vẫn xưng "cháu". Nhắc thật ngắn ngay cạnh lời người nói tự xưng "anh", "chị" thì nó mới đổi đủ.
// Chỉ nhắc khi khá chắc là tự xưng: không phải "anh nhà", "chị ấy", "anh Ba", "các anh", và trong câu không có "tôi", "bác", "ông", "bà"… Không chắc thì thôi, đã có lời dặn lo.
// Ghi chú gắn cố định vào đúng tin đó, nên các lượt sau vẫn dùng lại được cache.
const OTHER_SELF = /(?<!\p{L})(tôi|tui|mình|bác|ông|bà|cô|chú)(?!\p{L})/iu;
const SELF_ELDER = /(?<!\p{L})(?<!(?:các|mấy|hai|ba|những|người|cái|ông|thằng|con|với|của|nhờ|gặp|nhớ|thương) )([Aa]nh|[Cc]hị)(?= \p{Ll})(?! (?:nhà|ấy|em|kia|đó|hàng|họ|gái|trai|cả|hai|ba|tư|năm|sáu|bảy|tám|chín|út|bạn|chồng|vợ|dâu|rể|ta|chàng|hùng)(?!\p{L}))/u;
const elderNote = (text) => {
  const m = !OTHER_SELF.test(text) && text.match(SELF_ELDER);
  return m ? ` (Gọi "${m[1].toLowerCase()}", xưng "em".)` : "";
};

// Lịch sử từ trình duyệt → messages của Claude. Tin đầu tiên phải là của người dùng, mà AI lại là bên chào trước.
// Tin của AI có `cut` (câu đang nói thì bị ngắt): ghi chú vào đầu lời người dùng ngay sau đó, để AI không bắt chước mà đọc ghi chú thành tiếng.
function toClaudeMessages(history, lang) {
  let cut = "", said = ""; // said: lời AI ngay trước đó
  const hear = (m) => {
    const text = m.text.trim(), before = said;
    said = m.role === "user" ? "" : text;
    return m.role === "user" && lang !== "en" ? fixMisheard(text, before) : text;
  };
  const note = (m, text) => {
    const before = cut;
    cut = m.role !== "user" && typeof m.cut === "string" ? m.cut.replace(/["()\s]+/g, " ").trim().slice(0, 300) : "";
    if (m.role !== "user" || !before) return text;
    return (lang === "en" ? `(Interrupted you while you were saying: "${before}". They may not have heard all of it.) ` : `(Vừa ngắt lời khi bạn đang nói câu: "${before}". Có thể chưa nghe hết câu đó.) `) + text;
  };
  const list = (Array.isArray(history) ? history : [])
    .filter((m) => m && typeof m.text === "string" && m.text.trim())
    .slice(-MAX_HISTORY)
    .map((m) => ({ role: m.role === "user" ? "user" : "assistant", content: note(m, hear(m).slice(0, MAX_TURN_CHARS)) + (m.role === "user" && lang !== "en" ? elderNote(m.text) : "") }));
  if (list.length && list[0].role === "assistant") list.unshift({ role: "user", content: "(Bắt đầu cuộc trò chuyện)" });
  return list;
}

// ---------- Cắt câu để đọc ngay ----------
// Gom chữ đang chảy về, trả ra từng câu trọn vẹn. Câu quá ngắn ("Dạ.") được gộp với câu sau.
function sentenceSplitter(minChars = 12) {
  let buf = "";
  return {
    push(chunk) {
      buf += chunk;
      const out = [];
      const re = /[.!?…]+["”’)]*\s+|\n+/g;
      let start = 0, m;
      while ((m = re.exec(buf))) {
        const s = buf.slice(start, re.lastIndex).trim();
        if (s.length < minChars) continue;
        out.push(s);
        start = re.lastIndex;
      }
      buf = buf.slice(start);
      return out;
    },
    flush() { const s = buf.trim(); buf = ""; return s ? [s] : []; },
  };
}
// Bỏ ký hiệu mà TTS có thể đọc thành tiếng.
const speakable = (s) => s.replace(/[*_#`~]/g, "").replace(/\s+/g, " ").trim();

// Ghi lời của người dùng và AI vào log. Mặc định tắt vì đây là chuyện riêng tư (sức khỏe, gia đình).
const logging = { text: false };

// ---------- Một lượt trả lời ----------
// Câu đầu tiên kèm timing {claude, tts}: số ms chờ Claude viết xong câu đầu và chờ TTS ra tiếng đầu.
// emit nhận lần lượt: {type:"sentence", text, rate, audio(base64 PCM)}, các mẩu tiếp theo của câu đó {type:"audio", audio}… rồi {type:"done"} hoặc {type:"error", message}.
async function runTurn({ lang, region, brain, personaName, userName, address, history, callId, turn, signal, emit }, deps = {}) {
  const say = deps.speak || speakStream;
  const open = deps.openClaude || openClaude;
  const voiceOf = deps.resolveVoice || resolveVoice;
  const stop = new AbortController(); // dừng cả Claude lẫn TTS khi có lỗi hoặc người dùng ngắt lời
  const sig = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  const who = { lang, personaName, userName, address };

  // Log chẩn đoán. Nội dung trò chuyện chỉ được ghi khi logging.text bật (xem server.js).
  const t0 = Date.now(), tag = `[Voice ${Math.random().toString(36).slice(2, 6)}]`;
  const log = (m) => console.log(`${tag} +${Date.now() - t0}ms ${m}`);

  if (callId) log(`Cuộc ${callId}, lượt gửi #${turn}`); // #số trùng với "Lượt #" trong log trình duyệt
  const jobs = [];
  let order = Promise.resolve(), failed = null, spoken = "";
  const add = (raw) => {
    const text = speakable(raw);
    if (!/[\p{L}\p{N}]/u.test(text)) return;
    const previousText = spoken.slice(-200);
    spoken += (spoken ? " " : "") + text;
    // Chuẩn bị trước tối đa 2 câu cùng lúc (gói nhỏ của ElevenLabs giới hạn số yêu cầu song song).
    const gate = jobs.length >= 2 ? jobs[jobs.length - 2] : null;
    const n = jobs.length + 1, readyMs = Date.now() - t0;
    const queue = []; // các mẩu đã nhận, chờ tới lượt câu này được gửi
    let wake = () => {}, ended = false;
    const job = (async () => {
      if (gate) await gate;
      sig.throwIfAborted();
      const { voiceId } = await voice, t = Date.now();
      let first = 0, bytes = 0;
      for await (const part of say(voiceId, text, { lang, previousText, signal: sig })) {
        first = first || Date.now() - t; bytes += part.length;
        queue.push(part); wake();
      }
      log(`TTS câu ${n}: ${text.length} ký tự, tiếng đầu sau ${first}ms, xong sau ${Date.now() - t}ms, dài ${(bytes / 2 / TTS_RATE).toFixed(1)} giây`);
    })().finally(() => { ended = true; wake(); });
    jobs.push(job);
    job.catch(() => {});
    order = order.then(async () => {
      let begun = false;
      while (true) {
        while (queue.length && !sig.aborted) {
          const audio = queue.shift().toString("base64");
          emit(begun ? { type: "audio", audio } : { type: "sentence", text, rate: TTS_RATE, audio, ...(n === 1 ? { timing: { claude: readyMs, tts: Date.now() - t0 - readyMs } } : {}) });
          begun = true;
        }
        if (ended || sig.aborted) break;
        await new Promise((r) => { wake = r; });
      }
      await job; // báo lỗi nếu TTS hỏng giữa chừng
      if (sig.aborted) return;
      if (logging.text) log(`AI câu ${n}: "${text}"`);
    }).catch((e) => { if (!failed) { failed = e; stop.abort(); } });
  };

  const voice = Promise.resolve(voiceOf(lang, region));
  voice.catch(() => {});
  try {
    const messages = toClaudeMessages(history, lang);
    log(messages.length ? `Bắt đầu: ${LLMS[brain] || LLMS.fast}, ${messages.length} tin, câu cuối (${messages.at(-1).role}) ${messages.at(-1).content.length} ký tự` : "Bắt đầu: lời chào");
    if (logging.text && messages.length) log(`NGƯỜI DÙNG: "${messages.at(-1).content}"`);
    if (!messages.length) {
      add(firstMessage(who));
    } else {
      const split = sentenceSplitter();
      const stream = open({ model: LLMS[brain] || LLMS.fast, system: buildSystemPrompt({ ...who, region, callId }), messages, signal: sig });
      let first = true;
      for await (const ev of stream) {
        if (ev.type === "content_block_start" && ev.content_block.type === "thinking") log("Claude đang suy nghĩ trước khi trả lời (lượt này sẽ chậm hơn)");
        if (ev.type !== "content_block_delta" || ev.delta.type !== "text_delta") continue;
        if (first) { first = false; log("Claude bắt đầu trả lời"); }
        split.push(ev.delta.text).forEach(add);
      }
      const final = await stream.finalMessage();
      log(`Claude xong (stop_reason=${final.stop_reason})`);
      split.flush().forEach(add);
      if (!jobs.length) {
        console.warn(`[Claude] Không có lời đáp (stop_reason=${final.stop_reason})`);
        const self = address === "anh" || address === "chị" ? "em" : "cháu";
        add(lang === "en" ? "I'm sorry, I can't help with that one. Shall we talk about something else?" : `Dạ, chuyện này ${self} chưa giúp được ạ. Mình nói sang chuyện khác nhé?`);
      }
    }
    await order;
    if (failed) throw failed;
    emit({ type: "done" });
    log(`Hoàn tất, ${jobs.length} câu`);
  } catch (e) {
    const err = failed || e;
    stop.abort();
    if (signal && signal.aborted) { // người dùng đã ngắt lời hoặc rời trang
      log("Trình duyệt đã hủy lượt này (ngắt lời hoặc rời trang)");
      if (!deps.openClaude) warmClaude(); // hủy giữa chừng làm đứt kết nối: mở lại sẵn cho lượt sau
      return;
    }
    console.error(`${tag} +${Date.now() - t0}ms LỖI:`, err.message);
    emit({ type: "error", message: friendlyError(err, lang) });
  }
}

// ---------- Lỗi dễ hiểu ----------
function friendlyError(err, lang) {
  const vi = lang !== "en";
  const s = err.status, d = `${err.code || ""} ${err.detail || err.message || ""}`.toLowerCase();
  if (err.service === "ElevenLabs") {
    if (d.includes("unusual_activity") || d.includes("unusual activity"))
      return vi ? "ElevenLabs đã khoá gói miễn phí của tài khoản này. Người quản lý cần nâng gói hoặc liên hệ hỗ trợ ElevenLabs." : "ElevenLabs has disabled the free tier on this account. It needs a paid plan or ElevenLabs support.";
    if (d.includes("missing_permissions") || d.includes("missing the permission"))
      return vi ? "API key của ElevenLabs thiếu quyền. Hãy bật quyền Text to Speech và Speech to Text cho key." : "The ElevenLabs API key lacks Text to Speech or Speech to Text permission.";
    if (s === 402 || d.includes("quota") || d.includes("paid_plan"))
      return vi ? "Tài khoản ElevenLabs đã hết lượt dùng hoặc cần gói trả phí cho giọng này." : "ElevenLabs quota reached, or this voice needs a paid plan.";
    if (s === 401) return vi ? "API key của ElevenLabs không đúng (ELEVENLABS_API_KEY)." : "The ElevenLabs API key is invalid.";
    if (s === 429) return vi ? "ElevenLabs đang bận. Vui lòng thử lại sau ít phút." : "ElevenLabs is busy. Please try again shortly.";
  } else if (err.code === "no_sdk") {
    return err.detail;
  } else {
    if (s === 401 || s === 403) return vi ? "API key của Anthropic không đúng hoặc chưa có quyền (ANTHROPIC_API_KEY)." : "The Anthropic API key is invalid or lacks access.";
    if (s === 429 || s === 529) return vi ? "Claude đang bận hoặc đã chạm giới hạn. Vui lòng thử lại sau ít phút." : "Claude is busy or rate limited. Please try again shortly.";
    if (d.includes("credit balance")) return vi ? "Tài khoản Anthropic đã hết tiền. Người quản lý cần nạp thêm." : "The Anthropic account is out of credit.";
  }
  return vi ? "Không kết nối được với dịch vụ giọng nói. Vui lòng thử lại sau." : "Could not reach the voice service. Please try again.";
}

// ---------- Kiểm tra từng phần (/api/voice-diag) ----------
async function diagnose() {
  const check = async (fn) => {
    const t = Date.now();
    try { return { ok: true, ...(await fn()), ms: Date.now() - t }; }
    catch (e) { return { ok: false, error: friendlyError(e, "vi"), detail: String(e.message).slice(0, 300) }; }
  };
  const missing = (name) => ({ ok: false, error: `Chưa có ${name}` });
  const [claude, tts, stt] = await Promise.all([
    claudeKey() ? check(async () => {
      const m = await openClaude({ model: LLMS.fast, system: "Trả lời thật ngắn.", messages: [{ role: "user", content: "Chào bạn" }] }).finalMessage();
      return { model: m.model };
    }) : missing("ANTHROPIC_API_KEY"),
    elevenKey() ? check(async () => {
      const { voiceId } = await resolveVoice("vi", "bac");
      return { model: TTS_MODEL, voiceId, bytes: (await speak(voiceId, "Dạ chào bác.", { lang: "vi" })).length };
    }) : missing("ELEVENLABS_API_KEY"),
    elevenKey() ? check(async () => { await probeStt(await sttUrl("vi")); return { model: STT_MODEL }; }) : missing("ELEVENLABS_API_KEY"),
  ]);
  return { ok: claude.ok && tts.ok && stt.ok, claude, tts, stt };
}
// Mở thử phiên STT và gửi 1 giây im lặng, vì nhận được mã chưa chắc đã dùng được.
function probeStt(url) {
  if (typeof WebSocket === "undefined") return Promise.reject(new ServiceError("ElevenLabs", 500, "Máy chủ cần Node 22+ để thử STT"));
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let timer = setTimeout(() => finish(new ServiceError("ElevenLabs", 504, "STT không phản hồi")), 8000);
    const finish = (err) => { clearTimeout(timer); try { ws.close(); } catch {} err ? reject(err) : resolve(); };
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.error) return finish(new ServiceError("ElevenLabs", d.message_type === "quota_exceeded" ? 402 : 400, d.error, d.message_type));
      if (d.message_type !== "session_started") return;
      ws.send(JSON.stringify({ message_type: "input_audio_chunk", audio_base_64: Buffer.alloc(32000).toString("base64"), commit: false, sample_rate: 16000 }));
      clearTimeout(timer);
      timer = setTimeout(() => finish(), 1500); // không bị từ chối trong 1,5 giây là được
    };
    ws.onclose = (e) => finish(new ServiceError("ElevenLabs", 400, `STT đóng kết nối (${e.code}) ${e.reason || ""}`.trim(), e.reason));
    ws.onerror = () => {};
  });
}

module.exports = { elevenKey, claudeKey, sttUrl, resolveVoice, warmVoice, warmClaude, logging, runTurn, diagnose, friendlyError, sentenceSplitter, toClaudeMessages, LLMS, TTS_MODEL, MAX_SECONDS };
