// Liệt kê giọng nói của Anam để chọn giọng tiếng Việt và tiếng Anh.
// Cách dùng:
//   node list-voices.js            -> giọng có giọng vùng Việt Nam (VN), Mỹ (US), Anh (GB)
//   node list-voices.js all        -> tất cả giọng
//   node list-voices.js tìm-tên    -> tìm theo tên giọng

const fs = require("fs");
const path = require("path");

for (const line of (fs.existsSync(path.join(__dirname, ".env")) ? fs.readFileSync(path.join(__dirname, ".env"), "utf8") : "").split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
  if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
}

const API_KEY = (process.env.ANAM_API_KEY || "").trim();
const API = process.env.ANAM_API_URL || "https://api.anam.ai";
if (!API_KEY) {
  console.error("Chưa có ANAM_API_KEY trong file .env");
  process.exit(1);
}

const arg = process.argv[2];

async function fetchAll(search) {
  const all = [];
  for (let page = 1; page <= 50; page++) {
    const url = new URL(`${API}/v1/voices`);
    url.searchParams.set("page", page);
    url.searchParams.set("perPage", 100);
    if (search) url.searchParams.set("search", search);
    const r = await fetch(url, { headers: { Authorization: `Bearer ${API_KEY}` } });
    if (!r.ok) throw new Error(`Anam trả lỗi ${r.status}: ${await r.text()}`);
    const { data = [], meta = {} } = await r.json();
    all.push(...data);
    if (!meta.next || page >= (meta.lastPage || 1)) break;
  }
  return all;
}

(async () => {
  const search = arg && arg !== "all" ? arg : undefined;
  let voices = await fetchAll(search);
  if (!arg) voices = voices.filter((v) => ["VN", "US", "GB"].includes(String(v.country || "").toUpperCase()));

  const groups = {};
  for (const v of voices) (groups[(v.country || "??").toUpperCase()] ??= []).push(v);
  const order = ["VN", ...Object.keys(groups).filter((k) => k !== "VN").sort()];

  if (!voices.length) console.log("Không tìm thấy giọng nào. Thử:  node list-voices.js all");
  for (const country of order) {
    if (!groups[country]) continue;
    console.log(`\n=== ${country === "VN" ? "VN – Giọng Việt Nam" : country} (${groups[country].length}) ===`);
    for (const v of groups[country]) {
      const gender = v.gender === "FEMALE" ? "Nữ" : v.gender === "MALE" ? "Nam" : "—";
      console.log(`${v.id}  ${gender.padEnd(3)}  ${v.displayName}${v.description ? "  – " + v.description.slice(0, 70) : ""}`);
      if (v.sampleUrl) console.log(`    Nghe thử: ${v.sampleUrl}`);
    }
  }
  if (!groups.VN && !arg) {
    console.log("\nChưa thấy giọng có mã vùng VN. Hãy thử  node list-voices.js all  hoặc tìm trong Voice Gallery của Anam Lab (https://lab.anam.ai).");
    console.log("Bạn cũng có thể tự nhân bản (clone) một giọng tiếng Việt trong Anam Lab rồi dùng ID của giọng đó.");
  }
  console.log("\nChép ID giọng muốn dùng vào file .env:  VOICE_ID_VI=...  hoặc  VOICE_ID_EN=...\n");
})().catch((e) => { console.error(e.message); process.exit(1); });
