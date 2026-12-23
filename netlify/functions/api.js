// Điểm vào cho Netlify: các yêu cầu /api/... được chuyển tới đây (xem netlify.toml).
const { handleRequest } = require("../../server.js");

exports.handler = async (event) => {
  const u = new URL(event.rawUrl || "http://x" + event.path);
  let pathname = u.pathname.replace(/^\/\.netlify\/functions\/api/, "/api");
  const qs = event.rawQuery ? "?" + event.rawQuery : u.search || "";

  const req = { method: event.httpMethod, url: pathname + qs, headers: event.headers || {} };
  if (event.httpMethod === "POST") {
    req.body = event.isBase64Encoded ? Buffer.from(event.body || "", "base64").toString("utf8") : event.body || "";
  }

  return new Promise((resolve) => {
    let statusCode = 200;
    let headers = {};
    const res = {
      writeHead(s, h) { statusCode = s; headers = h || {}; },
      end(data) { resolve({ statusCode, headers, body: data ? String(data) : "" }); },
    };
    handleRequest(req, res, { serveFiles: false });
  });
};
