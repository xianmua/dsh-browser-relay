// 静态托管 e2e 测试页（9918），面板与数据都走真实 relay 9916
const http = require("http");
const fs = require("fs");
const path = require("path");
http
  .createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(fs.readFileSync(path.join(__dirname, "e2e.html")));
  })
  .listen(9918, "127.0.0.1", () => console.log("e2e host on 9918"));
