// Điểm vào cho Vercel: mọi yêu cầu /api/... đều chạy qua đây.
const { handleRequest } = require("../server");

module.exports = (req, res) => handleRequest(req, res, { serveFiles: false });
