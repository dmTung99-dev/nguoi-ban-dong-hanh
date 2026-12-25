// Người Bạn Đồng Hành – server nhỏ giữ API key của Anam và cấp session token cho trình duyệt.
// Không cần cài thư viện: chỉ cần Node.js 18 trở lên. Chạy:  node server.js

const http = require("http");
const fs = require("fs");
const path = require("path");
const { buildSystemPrompt } = require("./prompts");

// ---------- Đọc file .env (không cần thư viện dotenv) ----------
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i === -1) continue;
    const key = line.slice(0, i).trim();
    let val = line.slice(i + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadEnv(path.join(__dirname, ".env"));
// Phải nạp sau loadEnv vì file này đọc biến môi trường ngay khi được nạp.
const voice = require("./voice-pipeline");

const PORT = Number(process.env.PORT || 3000);
const ANAM_API_URL = process.env.ANAM_API_URL || "https://api.anam.ai";

// Giá trị mặc định lấy từ tài liệu Anam (avatar "Liv", mô hình GPT OSS 120B).
const DEFAULTS = {
  avatarId: "071b0286-4cce-4808-bee2-e642f1062de3",
  avatarModel: "cara-4.1-express",
  voiceEn: "de23e340-1416-4dd8-977d-065a7ca11697",
  llmId: "a7cf662c-2ace-4de1-a21e-ef0fbf144bb7",
};

function config() {
  return {
    apiKey: (process.env.ANAM_API_KEY || "").trim(),
    avatarId: process.env.AVATAR_ID || DEFAULTS.avatarId,
    // Nếu tự chọn avatar mà không ghi AVATAR_MODEL thì để Anam dùng phiên bản mặc định của avatar đó.
    avatarName: (process.env.AVATAR_NAME || "").trim(),
    avatarModel: process.env.AVATAR_MODEL || (process.env.AVATAR_ID || process.env.AVATAR_NAME ? undefined : DEFAULTS.avatarModel),
    llmId: process.env.LLM_ID || DEFAULTS.llmId,
    personaName: process.env.PERSONA_NAME || "Mai",
    voices: {
      vi: (process.env.VOICE_ID_VI || "").trim(),
      en: (process.env.VOICE_ID_EN || "").trim(),
    },
  };
}

// ---------- Tiện ích ----------
function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

function readBody(req, limit = 10_000) {
  // Trên Vercel, body đã được đọc sẵn vào req.body.
  if ("body" in req) {
    const b = req.body;
    return Promise.resolve(typeof b === "string" ? b : JSON.stringify(b ?? {}));
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("Body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// Chỉ cho phép các giá trị ngắn, an toàn đưa vào prompt.
function clean(text, max) {
  return String(text || "")
    .replace(/[\u0000-\u001f<>{}\[\]`]/g, "")
    .trim()
    .slice(0, max);
}

const ADDRESS_TERMS = ["bác", "ông", "bà", "cô", "chú", "anh", "chị"];

// ---------- Mã truy cập: chỉ ai có đường dẫn chứa ?code=... mới dùng được ----------
const crypto = require("crypto");
function accessOk(req) {
  const expected = (process.env.ACCESS_CODE || "").trim();
  if (!expected) return true; // không đặt mã thì ai cũng dùng được
  const given = String(req.headers["x-access-code"] || "");
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- Giới hạn số phiên mỗi giờ (bảo vệ số phút của gói Anam) ----------
const MAX_SESSIONS_PER_HOUR = Number(process.env.MAX_SESSIONS_PER_HOUR || 20);
const recent = []; // thời điểm các phiên đã tạo
function overLimit() {
  const cutoff = Date.now() - 3600_000;
  while (recent.length && recent[0] < cutoff) recent.shift();
  return recent.length >= MAX_SESSIONS_PER_HOUR;
}

// ---------- Tự chọn giọng nếu chưa đặt ID ----------
// VOICE_GENDER=FEMALE (mặc định) hoặc MALE, nên đặt cho hợp với avatar.
function voiceGender() {
  return (process.env.VOICE_GENDER || process.env.VOICE_GENDER_VI || "FEMALE").trim().toUpperCase();
}

// Lấy toàn bộ danh sách giọng trong tài khoản Anam (gồm cả giọng bạn tự thêm), lưu tạm 10 phút.
let voiceList = { at: 0, data: null, key: "" };
async function listVoices(apiKey) {
  if (voiceList.data && voiceList.key === apiKey && Date.now() - voiceList.at < 10 * 60_000) return voiceList.data;
  const all = [];
  try {
    for (let page = 1; page <= 30; page++) {
      const r = await fetch(`${ANAM_API_URL}/v1/voices?page=${page}&perPage=100`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (!r.ok) {
        console.error(`[Anam] Không lấy được danh sách giọng: HTTP ${r.status}`);
        break;
      }
      const { data = [], meta = {} } = await r.json();
      all.push(...data);
      if (!meta.next || page >= (meta.lastPage || 1)) break;
    }
  } catch (e) {
    console.error("[Anam] Không lấy được danh sách giọng:", e.message);
  }
  if (all.length) voiceList = { at: Date.now(), data: all, key: apiKey };
  return all;
}

async function autoVoice(apiKey, countries, gender) {
  const found = (await listVoices(apiKey)).filter((v) => countries.includes(String(v.country || "").toUpperCase()));
  const pick = found.find((v) => String(v.gender).toUpperCase() === gender) || found[0];
  if (pick) console.log(`[Anam] Tự chọn giọng ${countries.join("/")}: ${pick.displayName} (${pick.id})`);
  return pick ? pick.id : "";
}

// ---------- Giọng tiếng Việt theo vùng miền ----------
// Ưu tiên biến VOICE_ID_VI_BAC / _TRUNG / _NAM. Nếu chưa đặt, tự tìm trong tài khoản Anam
// giọng đã nhập từ ElevenLabs (theo ID ElevenLabs hoặc theo tên giọng).
const REGIONS = {
  // Thứ tự ưu tiên: giọng đứng trước được chọn nếu tài khoản có nhiều giọng cùng miền.
  bac: { env: "VOICE_ID_VI_BAC", eleven: ["hmFd9o2cAm591QXCRbgD", "558B1EcdabtcSdleer40"], names: ["hien anh", "thao"] },
  trung: { env: "VOICE_ID_VI_TRUNG", eleven: ["QocxxnxEa0x8mrL2d4VT", "deC6NEXcbavaVWbzjgzb"], names: ["zara", "phuong"] },
  nam: { env: "VOICE_ID_VI_NAM", eleven: ["WFDoCi084FlAxSbpBEfC", "Na15FlRRkMEDtEW4nVVP"], names: ["saigon lily", "lily", "thanh ngoc"] },
};

const plain = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/gi, "d").toLowerCase();

const regionCache = {};
async function regionVoice(apiKey, region) {
  const r = REGIONS[region];
  if (!r) return "";
  const fromEnv = (process.env[r.env] || "").trim();
  if (fromEnv) return fromEnv;
  const hit = regionCache[region];
  if (hit && hit.key === apiKey && Date.now() - hit.at < 10 * 60_000) return hit.id;

  const voices = await listVoices(apiKey);
  let pick = null;
  for (const id of r.eleven) {
    pick = voices.find((v) => JSON.stringify(v).includes(id));
    if (pick) break;
  }
  if (!pick) {
    for (const n of r.names) {
      pick = voices.find((v) => plain(v.displayName || v.name).includes(n) && String(v.country || "").toUpperCase() !== "US");
      if (pick) break;
    }
  }
  if (pick) {
    regionCache[region] = { id: pick.id, at: Date.now(), key: apiKey };
    console.log(`[Anam] Giọng miền ${region}: ${pick.displayName || pick.name} (${pick.id})`);
    return pick.id;
  }
  console.error(`[Anam] Chưa tìm thấy giọng miền ${region}. Hãy đặt ${r.env} trên Netlify.`);
  return "";
}

async function resolveVoice(cfg, lang, region) {
  if (lang === "vi" && region) {
    const id = await regionVoice(cfg.apiKey, region);
    if (id) return id;
  }
  if (cfg.voices[lang]) return cfg.voices[lang];
  const gender = voiceGender();
  if (lang === "vi") return autoVoice(cfg.apiKey, ["VN"], gender);
  if (gender === "FEMALE") return DEFAULTS.voiceEn; // giọng nữ mẫu của Anam
  return (await autoVoice(cfg.apiKey, ["US", "GB"], gender)) || DEFAULTS.voiceEn;
}

// ---------- Chọn avatar theo tên (AVATAR_NAME), ví dụ: Layla, Bella, Kevin ----------
const avatarCache = {};
async function resolveAvatarByName(apiKey, name) {
  const key = name.toLowerCase();
  const hit = avatarCache[key];
  if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.id;
  try {
    const url = new URL(`${ANAM_API_URL}/v1/avatars`);
    url.searchParams.set("search", name);
    url.searchParams.set("perPage", "50");
    const r = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` } });
    if (r.ok) {
      const { data = [] } = await r.json();
      const pick = data.find((a) => String(a.displayName || "").toLowerCase() === key) || data[0];
      if (pick) {
        avatarCache[key] = { id: pick.id, at: Date.now() };
        console.log(`[Anam] Dùng avatar ${pick.displayName}${pick.variantName ? " (" + pick.variantName + ")" : ""}: ${pick.id}`);
        return pick.id;
      }
    }
  } catch (e) {
    console.error("[Anam] Không tìm được avatar:", e.message);
  }
  return "";
}

// ---------- API ----------
async function handleSessionToken(req, res) {
  const cfg = config();
  if (!accessOk(req)) {
    return sendJson(res, 403, {
      error: "bad_code",
      message: "Đường dẫn chưa đúng. Hãy nhờ người thân gửi lại đường dẫn đầy đủ.",
    });
  }
  if (overLimit()) {
    return sendJson(res, 429, {
      error: "too_many",
      message: "Vừa rồi đã trò chuyện nhiều lần. Hãy nghỉ một lát rồi quay lại sau nhé.",
    });
  }
  if (!cfg.apiKey) {
    return sendJson(res, 500, {
      error: "missing_api_key",
      message: "Chưa có ANAM_API_KEY. Hãy mở file .env và dán API key của Anam vào.",
    });
  }

  let body = {};
  try {
    body = JSON.parse((await readBody(req)) || "{}");
  } catch {
    return sendJson(res, 400, { error: "bad_request", message: "Dữ liệu gửi lên không hợp lệ." });
  }

  const lang = body.lang === "en" ? "en" : "vi";
  // Hỏi Anam còn chỗ trống không (gói Free giới hạn số phiên chạy cùng lúc).
  try {
    const c = await fetch(`${ANAM_API_URL}/v1/sessions/concurrency`, {
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
    });
    if (c.status === 401 || c.status === 403) {
      console.error(`[Anam] API key bị từ chối (${c.status}) khi kiểm tra chỗ trống`);
      return sendJson(res, 502, {
        error: "bad_api_key",
        message:
          lang === "vi"
            ? "API key của Anam không đúng hoặc đã bị xóa. Người quản lý cần tạo key mới trong Anam Lab rồi cập nhật ANAM_API_KEY."
            : "The Anam API key is invalid or was deleted. Please create a new key in Anam Lab and update ANAM_API_KEY.",
      });
    }
    if (c.ok) {
      const st = await c.json();
      if (st && st.canStartSession === false) {
        const wait = Number(st.estimatedWaitSeconds) > 0 ? Math.ceil(st.estimatedWaitSeconds / 60) : 2;
        return sendJson(res, 429, {
          error: "busy",
          message:
            lang === "vi"
              ? `Đang có một cuộc trò chuyện khác chưa kết thúc (có thể trên máy khác hoặc tab khác). Hãy chờ khoảng ${wait} phút rồi thử lại.`
              : `Another conversation is still running. Please wait about ${wait} minute(s) and try again.`,
        });
      }
    }
  } catch { /* không kiểm tra được thì vẫn thử tạo phiên */ }

  const region = REGIONS[body.region] ? body.region : "";
  const voiceId = await resolveVoice(cfg, lang, region);
  if (!voiceId) {
    return sendJson(res, 500, {
      error: "missing_voice",
      message:
        lang === "vi"
          ? "Không tìm thấy giọng tiếng Việt trong tài khoản Anam. Hãy chọn hoặc tạo một giọng Việt trong Anam Lab rồi đặt VOICE_ID_VI."
          : "Missing English voice. Set VOICE_ID_EN in the .env file.",
    });
  }

  const userName = clean(body.name, 40);
  const address = ADDRESS_TERMS.includes(body.address) ? body.address : "bác";

  const personaConfig = {
    name: cfg.personaName,
    avatarId: (!process.env.AVATAR_ID && cfg.avatarName && (await resolveAvatarByName(cfg.apiKey, cfg.avatarName))) || cfg.avatarId,
    ...(cfg.avatarModel ? { avatarModel: cfg.avatarModel } : {}),
    voiceId,
    llmId: cfg.llmId,
    languageCode: lang,
    voiceDetectionOptions: {
      // Lọc ồn và làm rõ giọng phía Anam (mặc định 0.8). "Mạnh" dùng mức cao nhất.
      speechEnhancementLevel: body.noise === "strong" ? 1 : 0.9,
      // Chờ người lớn tuổi nói xong hẳn rồi mới đáp (mặc định 0.5, thấp hơn = kiên nhẫn hơn).
      endOfSpeechSensitivity: Number(process.env.END_OF_SPEECH_SENSITIVITY || 0.4),
    },
    systemPrompt: buildSystemPrompt({ lang, personaName: cfg.personaName, userName, address, region }),
  };

  try {
    const r = await fetch(`${ANAM_API_URL}/v1/auth/session-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({ personaConfig }),
    });
    const text = await r.text();
    let data = {};
    try { data = JSON.parse(text); } catch { /* không phải JSON */ }

    if (!r.ok || !data.sessionToken) {
      console.error(`[Anam] Lỗi ${r.status}:`, text.slice(0, 500));
      let message = "Không kết nối được với Anam. Vui lòng thử lại sau.";
      if (r.status === 401 || r.status === 403) message = "API key của Anam không đúng hoặc đã hết hạn.";
      if (r.status === 402 || r.status === 429) message = "Đã hết số phút miễn phí hoặc đang dùng quá nhiều. Hãy thử lại sau.";
      return sendJson(res, 502, { error: "anam_error", status: r.status, message });
    }
    recent.push(Date.now());
    return sendJson(res, 200, { sessionToken: data.sessionToken });
  } catch (err) {
    console.error("[Anam] Không gọi được API:", err.message);
    return sendJson(res, 502, { error: "network", message: "Máy chủ không kết nối được Internet tới Anam." });
  }
}

// ---------- Bản chỉ có giọng (ElevenLabs nghe và đọc, Claude trả lời) ----------
const MAX_TURNS_PER_HOUR = Number(process.env.MAX_TURNS_PER_HOUR || 600);
const recentTurns = [];
function overTurnLimit() {
  const cutoff = Date.now() - 3600_000;
  while (recentTurns.length && recentTurns[0] < cutoff) recentTurns.shift();
  if (recentTurns.length >= MAX_TURNS_PER_HOUR) return true;
  recentTurns.push(Date.now());
  return false;
}

// Kiểm tra chung cho các API giọng nói. Trả về null nếu đã gửi lỗi cho trình duyệt.
async function voiceRequest(req, res) {
  const fail = (status, error, message) => { sendJson(res, status, { error, message }); return null; };
  if (!accessOk(req)) return fail(403, "bad_code", "Đường dẫn chưa đúng. Hãy nhờ người thân gửi lại đường dẫn đầy đủ.");
  if (!voice.elevenKey()) return fail(500, "missing_api_key", "Chưa có ELEVENLABS_API_KEY.");
  if (!voice.claudeKey()) return fail(500, "missing_api_key", "Chưa có ANTHROPIC_API_KEY.");
  let body;
  try {
    body = JSON.parse((await readBody(req, 300_000)) || "{}") || {};
  } catch {
    return fail(400, "bad_request", "Dữ liệu gửi lên không hợp lệ.");
  }
  return {
    lang: body.lang === "en" ? "en" : "vi",
    personaName: config().personaName,
    userName: clean(body.name, 40),
    address: ADDRESS_TERMS.includes(body.address) ? body.address : "bác",
    region: REGIONS[body.region] ? body.region : "bac",
    brain: body.brain === "smart" ? "smart" : "fast",
    history: body.history,
    resume: body.resume === true,
    callId: /^[\w-]{1,30}$/.test(body.callId) ? body.callId : "",
    turn: Number.isInteger(body.turn) && body.turn > 0 && body.turn < 10000 ? body.turn : 0,
    metric: body.metric,
  };
}

// Mở cuộc trò chuyện (hoặc nối lại phần nghe khi rớt mạng: resume).
async function handleVoiceSession(req, res) {
  const v = await voiceRequest(req, res);
  if (!v) return;
  if (v.resume ? overTurnLimit() : overLimit()) {
    return sendJson(res, 429, { error: "too_many", message: "Vừa rồi đã trò chuyện nhiều lần. Hãy nghỉ một lát rồi quay lại sau nhé." });
  }
  if (!v.resume) voice.warmClaude(); // không cần chờ
  try {
    const [sttUrl, picked] = await Promise.all([voice.sttUrl(v.lang), voice.resolveVoice(v.lang, v.region)]);
    if (!v.resume) recent.push(Date.now());
    console.log(v.resume ? "[Voice] Nối lại STT cho cuộc đang gọi" : `[Voice] Mở cuộc mới: ${v.lang}, miền ${v.region}, ${voice.LLMS[v.brain]}, đọc bằng ${voice.TTS_MODEL}`);
    return sendJson(res, 200, { sttUrl, callId: callId(), llm: voice.LLMS[v.brain], voiceFallback: picked.fallback, maxSeconds: voice.MAX_SECONDS });
  } catch (err) {
    console.error("[ElevenLabs]", err.message);
    return sendJson(res, 502, { error: "voice_error", message: voice.friendlyError(err, v.lang) });
  }
}

// ---------- Thời gian từng lượt, để làm báo cáo ----------
// Ghi vào file CSV (chỉ khi chạy trên máy mình, xem cuối file). Không ghi nội dung trò chuyện. Thời gian tính bằng mili giây.
const two = (n) => String(n).padStart(2, "0");
const day = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
const callId = (d = new Date()) => `${day(d).replace(/-/g, "")}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}-${crypto.randomBytes(2).toString("hex")}`;
const TURN_HEADER = "Ngày,Giờ AI bắt đầu nói,Cuộc gọi,Lượt,Miền,Mô hình,Tổng (ms),ElevenLabs nghe và chốt câu (ms),ElevenLabs đọc (ms),Tổng ElevenLabs (ms),Claude (ms),Chờ gửi lại (ms),Mạng và đệm (ms),Số lần gửi,Mô hình đọc,Ký tự người dùng nói,Ký tự AI câu đầu,Ký tự AI trả lời\n";
async function handleVoiceMetric(req, res) {
  const v = await voiceRequest(req, res);
  if (!v) return;
  if (!v.callId || !v.turn) return sendJson(res, 400, { error: "bad_request" });
  const m = v.metric && typeof v.metric === "object" ? v.metric : null; // null: lượt này không đo được
  const num = (x) => (m && Number.isFinite(x) && x >= 0 && x < 600_000 ? Math.round(x) : "");
  const [total, stt, resend, claude, tts, other, sends, heard, first, reply, ago] = ["total", "stt", "resend", "claude", "tts", "other", "sends", "heardChars", "firstChars", "replyChars", "ago"].map((k) => num(m && m[k]));
  const eleven = stt === "" || tts === "" ? "" : stt + tts;
  console.log(`[Cuộc ${v.callId}] Lượt ${v.turn}: ` + (total === "" ? "không đo được" : `${total}ms = ElevenLabs ${eleven} (nghe ${stt}, đọc ${tts}) + Claude ${claude} + mạng và đệm ${other}${sends > 1 || resend >= 50 ? ` + chờ nghe thêm hoặc gửi lại ${resend} (gửi ${sends} lần)` : ""}`) + (heard === "" ? "" : `. Ký tự: nghe ${heard}, trả lời ${reply} (câu đầu ${first})`));
  const file = process.env.TURN_REPORT_FILE;
  if (file) {
    const d = new Date(Date.now() - (ago || 0)), time = d.toTimeString().slice(0, 8);
    const row = [day(d), time, v.callId, v.turn, v.lang === "en" ? "en" : v.region, voice.LLMS[v.brain], total, stt, tts, eleven, claude, resend, other, sends, voice.TTS_MODEL, heard, first, reply].join(",") + "\n";
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // BOM ở đầu file để Excel đọc đúng tiếng Việt.
      fs.appendFileSync(file, (fs.existsSync(file) ? "" : "\ufeff" + TURN_HEADER) + row);
    } catch (e) { console.warn("[Báo cáo] Không ghi được file:", e.message); }
  }
  sendJson(res, 200, { ok: true });
}

// Trang /voice gọi khi vừa mở hoặc khi đổi miền, để giọng sẵn sàng trước lúc bấm nút trò chuyện.
async function handleVoiceWarm(req, res) {
  const v = await voiceRequest(req, res);
  if (!v) return;
  await voice.warmVoice(v.lang, v.region);
  sendJson(res, 200, { ok: true });
}

// Một lượt nói: trả về từng dòng JSON (NDJSON), mỗi dòng là một câu kèm âm thanh.
async function handleVoiceTurn(req, res) {
  const v = await voiceRequest(req, res);
  if (!v) return;
  if (overTurnLimit()) return sendJson(res, 429, { error: "too_many", message: "Vừa rồi đã trò chuyện nhiều. Hãy nghỉ một lát rồi quay lại sau nhé." });
  const gone = new AbortController();
  res.on("close", () => gone.abort()); // người dùng ngắt lời: dừng Claude và TTS để khỏi tốn tiền
  res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" });
  await voice.runTurn({ ...v, signal: gone.signal, emit: (o) => { if (!gone.signal.aborted) res.write(JSON.stringify(o) + "\n"); } });
  res.end();
}

function handleConfig(req, res) {
  const cfg = config();
  sendJson(res, 200, {
    accessOk: accessOk(req),
    hasApiKey: Boolean(cfg.apiKey),
    hasVoiceKey: Boolean(voice.elevenKey()),
    hasClaudeKey: Boolean(voice.claudeKey()),
    personaName: cfg.personaName,
    languages: { vi: true, en: true }, // giọng được tự chọn nếu chưa đặt ID
  });
}

// ---------- Phục vụ file tĩnh ----------
const PUBLIC_DIR = path.join(__dirname, "public");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};

function serveStatic(req, res) {
  const urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const rel = urlPath === "/" ? "index.html" : urlPath === "/voice" ? "voice.html" : urlPath.replace(/^\/+/, "");
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Không tìm thấy");
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
    res.end(data);
  });
}

// ---------- Khởi động ----------
// Xử lý mọi yêu cầu. Dùng chung cho server Node (máy tính, Render) và Vercel (api/index.js).
async function handleRequest(req, res, { serveFiles = true } = {}) {
  const url = new URL(req.url, "http://x");
  let pathname = url.pathname;
  const route = url.searchParams.get("route"); // Vercel chuyển /api/xxx thành /api?route=xxx
  if (route) pathname = "/api/" + route;
  try {
    if (pathname === "/api/session-token" && req.method === "POST") return await handleSessionToken(req, res);
    if (pathname === "/api/voice-session" && req.method === "POST") return await handleVoiceSession(req, res);
    if (pathname === "/api/voice-warm" && req.method === "POST") return await handleVoiceWarm(req, res);
    if (pathname === "/api/voice-metric" && req.method === "POST") return await handleVoiceMetric(req, res);
    if (pathname === "/api/voice-turn" && req.method === "POST") return await handleVoiceTurn(req, res);
    if (pathname === "/api/voice-diag" && req.method === "GET") {
      if (!accessOk(req) && url.searchParams.get("code") !== process.env.ACCESS_CODE) return sendJson(res, 403, { error: "bad_code" });
      if (overTurnLimit()) return sendJson(res, 429, { error: "too_many" });
      return sendJson(res, 200, { node: process.version, ...(await voice.diagnose()) });
    }
    if (pathname === "/api/config" && req.method === "GET") return handleConfig(req, res);
    if (pathname === "/healthz" || pathname === "/api/healthz") { res.writeHead(200); return res.end("ok"); }
    if (serveFiles && req.method === "GET") return serveStatic(req, res);
    res.writeHead(404);
    res.end();
  } catch (err) {
    console.error(err);
    if (res.headersSent) return res.end();
    sendJson(res, 500, { error: "server", message: "Có lỗi trên máy chủ." });
  }
}

module.exports = { handleRequest };

if (require.main === module) {
  // Chỉ ghi nội dung trò chuyện khi chạy trên máy mình, không ghi trên Render, Netlify hay Vercel.
  voice.logging.text = !process.env.RENDER;
  if (!process.env.RENDER) process.env.TURN_REPORT_FILE ||= path.join(__dirname, "docs", "bao-cao", "thoi-gian-tung-luot.csv");
  http.createServer((req, res) => handleRequest(req, res)).listen(PORT, () => {
    const cfg = config();
    console.log(`\n  Người Bạn Đồng Hành đang chạy tại:  http://localhost:${PORT}\n`);
    if (!cfg.apiKey) console.log("  ⚠  Chưa có ANAM_API_KEY trong file .env");
    if (!voice.claudeKey()) console.log("  ⚠  Chưa có ANTHROPIC_API_KEY trong file .env (cần cho trang /voice)");
    if (!voice.elevenKey()) console.log("  ⚠  Chưa có ELEVENLABS_API_KEY trong file .env (cần cho trang /voice)");
    if (!cfg.voices.vi) console.log("  ℹ  Chưa đặt VOICE_ID_VI – sẽ tự chọn một giọng tiếng Việt của Anam");
    console.log("");
    // Từ đây mỗi dòng log có giờ ở đầu. Netlify và Vercel tự ghi giờ nên không cần.
    for (const level of ["log", "warn", "error"]) {
      const write = console[level].bind(console);
      console[level] = (...a) => {
        const d = new Date();
        write(`${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, "0")}`, ...a);
      };
    }
  });
}
