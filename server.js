// 《修仙打寶》MCP 共鬥伺服器 — Render / Node 入口
// 把 Cloudflare Workers 版的 fetch handler（src/worker.js）包成 Node HTTP 伺服器。
// 監聽 PORT（Render 注入），端點 /mcp 與 /health。
//
// 狀態持久化（Render 免費層無持久磁碟，服務閒置會睡、重啟會清空記憶體）：
//   1. 若設定 UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN（Upstash 免費 Redis），
//      狀態寫入外部 KV，重啟不遺失（推薦正式用）。
//   2. 否則用記憶體 + 本機檔案快照（STATE_FILE，預設 ./state.json）：
//      本機開發可保留；Render 免費層重啟/睡眠喚醒後檔案會消失，狀態會重置。
// 兩種都透過 GAME_KV 介面（get/put）餵給 worker，遊戲邏輯不用改。

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import worker from "./src/worker.js";

const PORT = Number(process.env.PORT) || 3000;
const STATE_FILE = process.env.STATE_FILE || path.join(process.cwd(), "state.json");
const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL || "";
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || "";
const useUpstash = Boolean(UPSTASH_URL && UPSTASH_TOKEN);

// --- 狀態儲存層（GAME_KV 相容介面） ---
let memoryCache = null; // key -> string
let snapshotTimer = null;

function loadFileSnapshot() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      memoryCache = fs.readFileSync(STATE_FILE, "utf8");
      console.log("[state] 已載入檔案快照", STATE_FILE);
    }
  } catch (e) {
    console.warn("[state] 讀取快照失敗，從空狀態開始:", e.message);
  }
}
function scheduleSnapshot() {
  if (useUpstash) return; // 外部 KV 已即時寫入，不需檔案快照
  clearTimeout(snapshotTimer);
  snapshotTimer = setTimeout(() => {
    try {
      fs.writeFileSync(STATE_FILE, memoryCache ?? "");
    } catch (e) {
      console.warn("[state] 快照寫入失敗:", e.message);
    }
  }, 500);
}
async function upstash(command) {
  const res = await fetch(UPSTASH_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(command),
  });
  if (!res.ok) throw new Error(`Upstash ${res.status}`);
  return (await res.json()).result;
}

const GAME_KV = {
  async get(key) {
    if (useUpstash) {
      try {
        return await upstash(["GET", key]);
      } catch (e) {
        console.warn("[state] Upstash GET 失敗，退回記憶體:", e.message);
        return memoryCache;
      }
    }
    return memoryCache;
  },
  async put(key, value) {
    memoryCache = value;
    if (useUpstash) {
      try {
        await upstash(["SET", key, value]);
        return;
      } catch (e) {
        console.warn("[state] Upstash SET 失敗，僅存記憶體:", e.message);
      }
    }
    scheduleSnapshot();
  },
};
if (!useUpstash) loadFileSnapshot();
const env = { GAME_KV };
console.log(
  useUpstash
    ? "[state] 使用 Upstash 外部 KV，重啟不遺失"
    : "[state] 使用記憶體+檔案快照（Render 免費層重啟會重置，正式用請設定 Upstash 環境變數）"
);

// --- HTTP -> Fetch Request 轉接 ---
const server = http.createServer(async (req, res) => {
  try {
    const url = `http://${req.headers.host || "localhost"}${req.url}`;
    let body;
    if (req.method !== "GET" && req.method !== "HEAD") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      body = Buffer.concat(chunks);
      if (body.length === 0) body = undefined;
    }
    const request = new Request(url, {
      method: req.method,
      headers: req.headers,
      body,
    });
    const response = await worker.fetch(request, env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (e) {
    console.error("[server] 錯誤:", e);
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "internal error" }));
  }
});

server.listen(PORT, () => {
  console.log(`《修仙打寶》MCP 伺服器啟動：http://localhost:${PORT}（/mcp、/health）`);
});

// Render 停機/重啟前把快照寫完
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    if (!useUpstash && memoryCache) {
      try { fs.writeFileSync(STATE_FILE, memoryCache); } catch {}
    }
    process.exit(0);
  });
}
