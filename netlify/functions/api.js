// Điểm vào cho Netlify: các yêu cầu /api/... được chuyển tới đây (xem netlify.toml).
// Giữ đuôi .js, đừng đổi sang .mjs: với .mjs Netlify không đóng gói undici và @anthropic-ai/sdk, mọi /api/... sẽ báo 502.
// Dùng dạng Request/Response để gửi dần từng câu trả lời (streaming) cho trang /voice.
import server from "../../server.js";

export default async function handler(request) {
  const u = new URL(request.url);
  const req = {
    method: request.method,
    url: u.pathname.replace(/^\/\.netlify\/functions\/api/, "/api") + u.search,
    headers: Object.fromEntries(request.headers),
  };
  if (request.method === "POST") req.body = await request.text();

  return new Promise((resolve, reject) => {
    const onClose = [];
    let ctrl, ended = false;
    const closed = () => { if (!ended) { ended = true; onClose.forEach((f) => f()); } };
    const body = new ReadableStream({ start(c) { ctrl = c; }, cancel: closed });
    request.signal?.addEventListener("abort", closed);
    const enc = new TextEncoder();
    const res = {
      headersSent: false,
      on(name, f) { if (name === "close") onClose.push(f); },
      writeHead(status, headers) { res.headersSent = true; resolve(new Response(body, { status, headers })); },
      write(data) { if (!ended) ctrl.enqueue(typeof data === "string" ? enc.encode(data) : data); },
      end(data) { if (ended) return; if (data) res.write(data); ended = true; ctrl.close(); },
    };
    Promise.resolve(server.handleRequest(req, res, { serveFiles: false })).catch(reject);
  });
}
