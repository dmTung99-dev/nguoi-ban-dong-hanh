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
function agentBody(personaName) {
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
      tts: { model_id: TTS_MODEL, voice_id: VOICES.bac },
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
          tts: { voice_id: true },
        },
      },
    },
  };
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
    const body = agentBody(personaName);
    const list = await el(`/v1/convai/agents?page_size=50&search=${encodeURIComponent(AGENT_NAME)}`);
    const found = (list.agents || []).find((a) => a.name === AGENT_NAME);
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
async function startVoiceSession({ personaName, lang, userName, address, region, brain }) {
  const id = await ensureAgent(personaName);
  const { token } = await el(`/v1/convai/conversation/token?agent_id=${encodeURIComponent(id)}`);
  if (!token) throw new ElevenError(502, "Không nhận được conversation token");
  const voiceId = lang === "en" ? VOICES.en : VOICES[region] || VOICES.bac;
  const llm = LLMS[brain] || LLMS.fast;
  console.log(`[ElevenLabs] Phiên mới: ${lang}/${region || "-"} giọng ${voiceId}, ${llm}`);
  return {
    token,
    llm,
    voiceId,
    maxSeconds: MAX_SECONDS,
    overrides: {
      agent: {
        language: lang,
        firstMessage: firstMessage({ lang, personaName, userName, address }),
        prompt: { prompt: buildSystemPrompt({ lang, personaName, userName, address, region }), llm },
      },
      tts: { voiceId },
    },
  };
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
  if (s === 402 || d.includes("quota") || d.includes("credits") || d.includes("limit"))
    return vi ? "Tài khoản ElevenLabs đã hết lượt dùng hoặc đang quá giới hạn. Hãy thử lại sau." : "ElevenLabs quota or limit reached.";
  return vi ? "Không kết nối được với ElevenLabs. Vui lòng thử lại sau." : "Could not connect to ElevenLabs. Please try again.";
}

module.exports = { apiKey, startVoiceSession, friendlyVoiceError, LLMS, VOICES };
