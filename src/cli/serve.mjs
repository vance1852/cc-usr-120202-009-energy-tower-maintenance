#!/usr/bin/env node
// 启动 HTTP 服务（默认端口 3000，可用 PORT 覆盖）。
import process from "node:process";
import { startServer } from "../api/server.mjs";

const port = Number(process.env.PORT ?? process.argv[2] ?? 3000);
startServer(port).catch((error) => {
  console.error("服务启动失败：", error);
  process.exit(1);
});
