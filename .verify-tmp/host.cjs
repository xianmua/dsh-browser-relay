// 静态托管 .verify-tmp 下测试页（9918），面板与数据走真实 relay 9916；POST /report 落盘验证报告
const http = require("http");
const fs = require("fs");
const path = require("path");
http
  .createServer((req, res) => {
    if (req.method === "POST" && req.url === "/report") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try {
          fs.appendFileSync(path.join(__dirname, "report.jsonl"), body + "\n");
          res.writeHead(200).end("ok");
        } catch (e) {
          res.writeHead(500).end(String(e));
        }
      });
      return;
    }
    const name = req.url === "/" ? "e2e.html" : req.url.slice(1).split("?")[0];
    const file = path.join(__dirname, path.basename(name));
    const ctype = name.endsWith(".js") ? "application/javascript; charset=utf-8" : "text/html; charset=utf-8";
    try {
      const html = fs.readFileSync(file);
      res.writeHead(200, { "content-type": ctype });
      res.end(html);
    } catch {
      res.writeHead(404);
      res.end("not found");
    }
  })
  .listen(9918, "127.0.0.1", () => console.log("e2e host on 9918"));
