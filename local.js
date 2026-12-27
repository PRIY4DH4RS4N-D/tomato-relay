import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import handler from "./api/index.js";
createServer((req, res) => {
  if (req.url === "/") {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(readFileSync("public/index.html"));
  } else handler(req, res);
}).listen(process.env.PORT || 3000);
