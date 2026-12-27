import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import handler from "./api/index.js";
createServer((req, res) => {
  if (req.url === "/") {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(readFileSync("public/index.html"));
  } else if (req.url === "/rules.js") {
    res.setHeader("Content-Type", "text/javascript");
    res.end(readFileSync("public/rules.js"));
  } else handler(req, res);
}).listen(process.env.PORT || 3000);
