// Bản demo CHỈ CÓ GIỌNG (không avatar) dùng ElevenLabs Agents.
// Máy chủ tự tạo và cập nhật một agent trong tài khoản ElevenLabs, nên chỉ cần đặt ELEVENLABS_API_KEY.
// Mỗi cuộc trò chuyện được "ghi đè" giọng theo miền, lời dặn, câu chào và bộ não (Claude Haiku / Sonnet).

const { buildSystemPrompt, firstMessage } = require("./prompts");

const EL_API = process.env.ELEVEN_API_URL || "https://api.elevenlabs.io";
const AGENT_NAME = process.env.ELEVEN_AGENT_NAME || "Nguoi Ban Dong Hanh - Voice demo";

// Bộ não: Claude chạy trên ElevenLabs. "fast" là mặc định, giống voice mode của Claude dùng bản nhanh nhất.
const LLMS = {
  fast: process.env.ELEVEN_LLM_FAST || "claude-haiku-5-5",
  smart: process.env.ELEVEN_LLM_SMART || "claude-sonnet-5-5",
};

// Giọng ElevenLabs (ID trong Voice Library). Có thể thay bằng biến môi trường.
const VOICES = {
  bac: process.env.ELEVEN_VOICE_BAC || "hmFd9o2cAm591QXCRbgD", // Hiền Anh
  trung: process.env.ELEVEN_VOICE_TRUNG || "QocxxnxEa0x8mrL2d4VT", // Thien An (Zara) – Đà Nẵng
  nam: process.env.ELEVEN_VOICE_NAM || "WFDoCi084FlAxSbpBEfC", // Saigon Lily
  en: process.env.ELEVEN_VOICE_EN || "EXAVITQu4vr4xnSDxMaL", // Sarah (giọng mặc định của ElevenLabs)
};

const TTS_MODEL = process.env.ELEVEN_TTS_MODEL || "eleven_v4_turbo";
// Các bước lùi khi ElevenLabs từ chối mở cuộc gọi (thường do giới hạn của gói):
// 1 = giọng mặc định của ElevenLabs, 2 = thêm LLM phổ thông, 3 = thêm mô hình giọng Flash v2.5.
const SAFE_LLM = process.env.ELEVEN_LLM_SAFE || "gpt-4o-mini";
const SAFE_TTS = process.env.ELEVEN_TTS_SAFE || "eleven_flash_v2_5";
const MAX_SECONDS = Number(process.env.VOICE_MAX_SECONDS || 600);

function apiKey() {
  return process.env.ELEVENLABS_API_KEY || process.env.ELEVEN_API_KEY || "";
}

class ElevenError extends Error {
  constructor(status, detail) {
    super(`ElevenLabs ${status}: ${detail}`);
    this.status = status;
    this.detail = detail;
  }
}

async function el(path, { method = "GET", body } = {}) {
  const r = await fetch(EL_API + path, {
    method,
    headers: { "xi-api-key": apiKey(), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data = {};
  try { data = JSON.parse(text); } catch { /* không phải JSON */ }
  if (!r.ok) {
    const d = data && data.detail;
    const detail = typeof d === "string" ? d : (d && (d.message || d.status)) || text.slice(0, 300);
    throw new ElevenError(r.status, detail);
  }
  return data;
}

// Cấu hình chung của agent. Phần riêng từng cuộc gọi đi qua "overrides".
function agentBody(personaName, baseVoiceId) {
  return {
    name: AGENT_NAME,
    tags: ["nguoi-ban-dong-hanh"],
    conversation_config: {
      agent: {
        language: "vi",
        first_message: firstMessage({ lang: "vi", personaName, address: "bác" }),
        prompt: {
          prompt: buildSystemPrompt({ lang: "vi", personaName, address: "bác", region: "bac" }),
          llm: LLMS.fast,
          temperature: 0.6,
        },
      },
      tts: { model_id: TTS_MODEL, ...(baseVoiceId ? { voice_id: baseVoiceId } : {}) },
      turn: { turn_eagerness: "normal" },
      conversation: {
        max_duration_seconds: MAX_SECONDS,
        client_events: ["audio", "interruption", "user_transcript", "agent_response", "agent_response_correction", "vad_score"],
      },
    },
    platform_settings: {
      overrides: {
        conversation_config_override: {
          agent: { first_message: true, language: true, prompt: { prompt: true, llm: true } },
          tts: { voice_id: true, model_id: true },
        },
      },
    },
  };
}

// ---------- Giọng có trong tài khoản ----------
let voiceCache = { at: 0, list: null };
async function accountVoices() {
  if (voiceCache.list && Date.now() - voiceCache.at < 5 * 60_000) return voiceCache.list;
  try {
    const d = await el("/v1/voices");
    voiceCache = { at: Date.now(), list: d.voices || [] };
    return voiceCache.list;
  } catch (e) {
    console.warn("[ElevenLabs] Không đọc được danh sách giọng (API key cần quyền Voices: Read):", e.message);
    return null;
  }
}

// Giọng thay thế: ưu tiên giọng tiếng Việt có trong tài khoản, rồi giọng nữ mặc định của ElevenLabs.
function pickFallback(list, lang) {
  const text = (v) => (v.name + " " + JSON.stringify(v.labels || {}) + " " + (v.description || "")).toLowerCase();
  const female = (v) => /female|nữ/.test(JSON.stringify(v.labels || {}).toLowerCase());
  const vi = list.filter((v) => /vietnam|tiếng việt|"vi"|language":"vi/.test(text(v)));
  if (lang === "vi" && vi.length) return vi.find(female) || vi[0];
  return list.find((v) => v.category === "premade" && female(v)) || list.find((v) => v.category === "premade") || list[0] || null;
}

async function resolveVoice(lang, region) {
  const wanted = lang === "en" ? VOICES.en : VOICES[region] || VOICES.bac;
  const list = await accountVoices();
  if (!list) return { voiceId: wanted, fallback: false };
  const hit = list.find((v) => v.voice_id === wanted);
  if (hit) return { voiceId: wanted, voiceName: hit.name, fallback: false };
  const fb = pickFallback(list, lang);
  console.warn(`[ElevenLabs] Giọng ${wanted} chưa có trong tài khoản (cần bấm "Add" trong Voice Library). Tạm dùng: ${fb ? fb.name + " (" + fb.voice_id + ")" : "giọng mặc định của agent"}`);
  return { voiceId: fb ? fb.voice_id : "", voiceName: fb ? fb.name : "", fallback: true, wanted };
}

let agentId = "";
let agentPromise = null;

// Tìm agent theo tên (hoặc ELEVEN_AGENT_ID), không có thì tạo. Mỗi lần máy chủ khởi động thì cập nhật cấu hình một lần.
async function ensureAgent(personaName) {
  if (agentId) return agentId;
  if (agentPromise) return agentPromise;
  agentPromise = (async () => {
    const fixed = process.env.ELEVEN_AGENT_ID;
    if (fixed) return (agentId = fixed); // agent do bạn tự dựng: giữ nguyên cấu hình của bạn
    const list = await accountVoices();
    const base = (list && (list.find((v) => v.voice_id === VOICES.bac) || pickFallback(list, "vi"))) || null;
    const body = agentBody(personaName, base && base.voice_id);
    const agents = await el(`/v1/convai/agents?page_size=50&search=${encodeURIComponent(AGENT_NAME)}`);
    const found = (agents.agents || []).find((a) => a.name === AGENT_NAME);
    if (found) {
      await el(`/v1/convai/agents/${found.agent_id}`, { method: "PATCH", body });
      console.log(`[ElevenLabs] Dùng agent có sẵn ${found.agent_id}`);
      return (agentId = found.agent_id);
    }
    const created = await el("/v1/convai/agents/create", { method: "POST", body });
    console.log(`[ElevenLabs] Đã tạo agent ${created.agent_id}`);
    return (agentId = created.agent_id);
  })();
  try {
    return await agentPromise;
  } finally {
    agentPromise = null;
  }
}

// Tạo mã cho một cuộc trò chuyện WebRTC và phần ghi đè gửi kèm.
async function startVoiceSession({ personaName, lang, userName, address, region, brain, attempt = 0 }) {
  const id = await ensureAgent(personaName);
  const { token } = await el(`/v1/convai/conversation/token?agent_id=${encodeURIComponent(id)}`);
  if (!token) throw new ElevenError(502, "Không nhận được conversation token");
  let voice = await resolveVoice(lang, region);
  if (attempt >= 1) {
    const list = (await accountVoices()) || [];
    const fem = (v) => /female/.test(JSON.stringify(v.labels || {}).toLowerCase());
    const pre = list.find((v) => v.category === "premade" && fem(v)) || list.find((v) => v.category === "premade");
    if (pre) voice = { voiceId: pre.voice_id, voiceName: pre.name, fallback: true };
  }
  const voiceId = voice.voiceId;
  const llm = attempt >= 2 ? SAFE_LLM : LLMS[brain] || LLMS.fast;
  const ttsModel = attempt >= 3 ? SAFE_TTS : "";
  console.log(`[ElevenLabs] Phiên mới (cách ${attempt}): ${lang}/${region || "-"} giọng ${voice.voiceName || ""} (${voiceId || "mặc định"}), ${llm}${ttsModel ? ", " + ttsModel : ""}`);
  return {
    token,
    llm,
    voiceId,
    voiceName: voice.voiceName || "",
    voiceFallback: voice.fallback,
    attempt,
    ttsModel: ttsModel || TTS_MODEL,
    maxSeconds: MAX_SECONDS,
    overrides: {
      agent: {
        language: lang,
        firstMessage: firstMessage({ lang, personaName, userName, address }),
        prompt: { prompt: buildSystemPrompt({ lang, personaName, userName, address, region }), llm },
      },
      ...(voiceId || ttsModel ? { tts: { ...(voiceId ? { voiceId } : {}), ...(ttsModel ? { modelId: ttsModel } : {}) } } : {}),
    },
  };
}

// Ghi lại vì sao cuộc trò chuyện kết thúc (lấy thêm chi tiết từ ElevenLabs nếu có mã cuộc gọi).
async function reportEnd(info) {
  const safe = (v, n = 300) => String(v == null ? "" : v).slice(0, n);
  console.log(`[ElevenLabs] Kết thúc (cách ${Number(info.attempt) || 0}) sau ${Number(info.elapsed) || 0}s: reason=${safe(info.reason, 40)} code=${safe(info.closeCode, 10)} closeReason=${safe(info.closeReason)} message=${safe(info.message)} errors=${safe(info.errors, 600)}`);
  const id = /^[A-Za-z0-9_-]{6,80}$/.test(info.conversationId || "") ? info.conversationId : "";
  if (!id) return;
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    try {
      const c = await el(`/v1/convai/conversations/${id}`);
      const m = c.metadata || {};
      const pick = {
        status: c.status,
        termination_reason: m.termination_reason,
        error: m.error,
        warnings: m.warnings,
        duration: m.call_duration_secs,
        feedback: m.feedback && m.feedback.overall_score,
        turns: (c.transcript || []).length,
        first: (c.transcript || []).slice(0, 2).map((t) => `${t.role}: ${String(t.message || "").slice(0, 80)}`),
      };
      console.log(`[ElevenLabs] Chi tiết cuộc gọi ${id}: ${JSON.stringify(pick).slice(0, 1500)}`);
      if (c.status !== "in-progress" && c.status !== "processing") return;
    } catch (e) {
      console.warn(`[ElevenLabs] Không đọc được chi tiết cuộc gọi ${id}:`, e.message);
      return;
    }
  }
}

// ---------- Kiểm tra từ phía máy chủ ----------
// Mở thử một cuộc gọi qua WebSocket với từng kiểu cấu hình, xem ElevenLabs nhận hay từ chối.
// v=0..3: giống các bước lùi của trang web; v=4: không ghi đè gì; v=5: chỉ ghi đè lời dặn.
async function diagnose(personaName, v) {
  if (typeof WebSocket === "undefined") return { ok: false, note: "Máy chủ không có WebSocket (cần Node 22+)" };
  const id = await ensureAgent(personaName);
  const { signed_url } = await el(`/v1/convai/conversation/get-signed-url?agent_id=${encodeURIComponent(id)}`);
  const sess = await startVoiceSession({ personaName, lang: "vi", region: "bac", brain: "fast", attempt: Math.min(v, 3) });
  const o = sess.overrides;
  let cfg = {
    agent: { prompt: { prompt: o.agent.prompt.prompt, llm: o.agent.prompt.llm }, first_message: o.agent.firstMessage, language: o.agent.language },
    ...(o.tts ? { tts: { ...(o.tts.voiceId ? { voice_id: o.tts.voiceId } : {}), ...(o.tts.modelId ? { model_id: o.tts.modelId } : {}) } } : {}),
  };
  if (v === 4) cfg = null;
  if (v === 5) cfg = { agent: { prompt: { prompt: o.agent.prompt.prompt } } };
  return await new Promise((resolve) => {
    const events = [];
    let done = false;
    const finish = (r) => { if (done) return; done = true; try { ws.close(); } catch {} resolve({ ...r, events: events.slice(0, 6), config: cfg && { llm: cfg.agent?.prompt?.llm, tts: cfg.tts } }); };
    const ws = new WebSocket(signed_url);
    const timer = setTimeout(() => finish({ ok: false, note: "Hết 7 giây không có phản hồi" }), 7000);
    ws.onopen = () => ws.send(JSON.stringify({ type: "conversation_initiation_client_data", ...(cfg ? { conversation_config_override: cfg } : {}) }));
    ws.onmessage = (m) => {
      let d = {}; try { d = JSON.parse(m.data); } catch {}
      events.push(d.type + (d.type === "error" || d.type === "client_error" ? ": " + JSON.stringify(d).slice(0, 300) : ""));
      if (d.type === "agent_response" || d.type === "audio") { clearTimeout(timer); finish({ ok: true }); }
    };
    ws.onclose = (e) => { clearTimeout(timer); finish({ ok: false, closeCode: e.code, closeReason: String(e.reason || "").slice(0, 300) }); };
    ws.onerror = () => {};
  });
}

// Thử một agent tạm với cấu hình tối giản (llm / tts / lang / voice tuỳ chọn), rồi xoá.
function wsProbe(signed_url, cfg) {
  return new Promise((resolve) => {
    const events = [];
    let done = false;
    const ws = new WebSocket(signed_url);
    const finish = (r) => { if (done) return; done = true; try { ws.close(); } catch {} resolve({ ...r, events: events.slice(0, 5) }); };
    const timer = setTimeout(() => finish({ ok: false, note: "Hết 7 giây không có phản hồi" }), 7000);
    ws.onopen = () => ws.send(JSON.stringify({ type: "conversation_initiation_client_data", ...(cfg ? { conversation_config_override: cfg } : {}) }));
    ws.onmessage = (m) => {
      let d = {}; try { d = JSON.parse(m.data); } catch {}
      events.push(d.type);
      if (d.type === "conversation_initiation_metadata" || d.type === "agent_response" || d.type === "audio") { clearTimeout(timer); finish({ ok: true }); }
    };
    ws.onclose = (e) => { clearTimeout(timer); finish({ ok: false, closeCode: e.code, closeReason: String(e.reason || "").slice(0, 300) }); };
    ws.onerror = () => {};
  });
}
async function probeAgent({ llm, tts, lang, voice }) {
  const agent = { first_message: "Hello", language: lang || "en", prompt: { prompt: "You are a friendly test assistant.", ...(llm ? { llm } : {}) } };
  const body = {
    name: "NBDH diag " + Date.now(),
    conversation_config: { agent, ...(tts || voice ? { tts: { ...(tts ? { model_id: tts } : {}), ...(voice ? { voice_id: voice } : {}) } } : {}) },
  };
  let created;
  try {
    created = await el("/v1/convai/agents/create", { method: "POST", body });
  } catch (e) {
    return { ok: false, stage: "create", error: e.message, body: body.conversation_config };
  }
  try {
    const { signed_url } = await el(`/v1/convai/conversation/get-signed-url?agent_id=${created.agent_id}`);
    const r = await wsProbe(signed_url, null);
    return { ...r, stage: "connect", body: body.conversation_config };
  } finally {
    el(`/v1/convai/agents/${created.agent_id}`, { method: "DELETE" }).catch(() => {});
  }
}
async function agentInfo(personaName) {
  const id = await ensureAgent(personaName);
  const a = await el(`/v1/convai/agents/${id}`);
  const c = a.conversation_config || {};
  return { agent_id: id, language: c.agent && c.agent.language, llm: c.agent && c.agent.prompt && c.agent.prompt.llm, tts: c.tts, asr: c.asr, turn: c.turn, conversation: c.conversation, platform_overrides: a.platform_settings && a.platform_settings.overrides, call_limits: a.platform_settings && a.platform_settings.call_limits };
}

// Đổi lỗi kỹ thuật thành câu dễ hiểu.
function friendlyVoiceError(err, lang) {
  const vi = lang !== "en";
  const s = err && err.status;
  const d = String((err && err.detail) || "").toLowerCase();
  if (s === 401 || d.includes("invalid api key") || d.includes("invalid_api_key"))
    return vi ? "API key của ElevenLabs không đúng. Người quản lý cần cập nhật ELEVENLABS_API_KEY." : "The ElevenLabs API key is invalid.";
  if (d.includes("permission") || d.includes("missing_permissions"))
    return vi
      ? "API key của ElevenLabs chưa được cấp quyền dùng Agents. Hãy tạo key mới và bật quyền ElevenAgents (Write)."
      : "The ElevenLabs API key lacks Agents permission.";
  if (d.includes("voice") && d.includes("not found"))
    return vi ? "Giọng nói chưa có trong tài khoản ElevenLabs. Hãy thêm giọng từ Voice Library rồi thử lại." : "That voice is not in the ElevenLabs account.";
  if (s === 402 || d.includes("quota") || d.includes("credits") || d.includes("limit"))
    return vi ? "Tài khoản ElevenLabs đã hết lượt dùng hoặc đang quá giới hạn. Hãy thử lại sau." : "ElevenLabs quota or limit reached.";
  return vi ? "Không kết nối được với ElevenLabs. Vui lòng thử lại sau." : "Could not connect to ElevenLabs. Please try again.";
}

module.exports = { apiKey, startVoiceSession, reportEnd, diagnose, probeAgent, agentInfo, friendlyVoiceError, LLMS, VOICES };
