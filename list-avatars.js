// Liệt kê avatar (gương mặt) của Anam để chọn.
// Cách dùng:
//   node list-avatars.js            -> 100 avatar đầu tiên
//   node list-avatars.js từ-khóa    -> tìm theo tên hoặc mô tả, ví dụ: node list-avatars.js asian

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

(async () => {
  const url = new URL(`${API}/v1/avatars`);
  url.searchParams.set("perPage", 100);
  url.searchParams.set("renderStyle", "realistic");
  if (process.argv[2]) url.searchParams.set("search", process.argv[2]);

  const r = await fetch(url, { headers: { Authorization: `Bearer ${API_KEY}` } });
  if (!r.ok) throw new Error(`Anam trả lỗi ${r.status}: ${await r.text()}`);
  const { data = [] } = await r.json();

  if (!data.length) return console.log("Không tìm thấy avatar nào.");
  for (const a of data) {
    console.log(`\n${a.id}  ${a.displayName}${a.variantName ? " (" + a.variantName + ")" : ""}`);
    if (a.description) console.log(`    ${a.description.slice(0, 110)}`);
    const models = Array.isArray(a.availableVersions) ? a.availableVersions.join(", ") : "";
    if (models) console.log(`    AVATAR_MODEL dùng được: ${models}${a.activeVersion ? "  (mặc định: " + a.activeVersion + ")" : ""}`);
    if (a.imageUrl) console.log(`    Ảnh: ${a.imageUrl}`);
  }
  console.log("\nChép ID vào file .env:  AVATAR_ID=...  (và AVATAR_MODEL nếu cần)\n");
})().catch((e) => { console.error(e.message); process.exit(1); });
