// 《修仙打寶》MCP 共鬥伺服器原型
// 傳輸：MCP Streamable HTTP（stateless JSON-RPC）+ 簡單 REST 健康檢查
// 部署：Cloudflare Workers（免費方案）+ Workers KV 持久化
// 本機測試：test.mjs 直接 import 並呼叫 fetch handler（mock KV）

const STATE_KEY = "state:v1";
const SCHOOLS = ["劍修", "丹修", "體修", "雷修", "冰修"];

function defaultState() {
  return {
    players: {}, // id -> {id,name,color,personality,school,hat,power,level,realm,contrib,tokens,teamId,token,joinedAt}
    teams: {}, // id -> {id,name,members:[playerId]}
    boss: freshBoss(1),
    claims: {}, // playerId:cycle -> true
  };
}
function freshBoss(cycle) {
  const names = ["紫電蛟龍王", "玄冰猛獁王", "九尾炎狐王", "白虎神君", "幽冥血魔"];
  return {
    cycle,
    name: names[(cycle - 1) % names.length],
    maxHp: 100000 * cycle,
    hp: 100000 * cycle,
    startedAt: Date.now(),
  };
}
function uid(prefix) {
  return prefix + "_" + Math.random().toString(36).slice(2, 10);
}
async function loadState(env) {
  if (env.GAME_KV) {
    const raw = await env.GAME_KV.get(STATE_KEY);
    if (raw) return JSON.parse(raw);
  } else if (env.__memoryState) {
    return env.__memoryState;
  }
  return defaultState();
}
async function saveState(env, state) {
  if (env.GAME_KV) await env.GAME_KV.put(STATE_KEY, JSON.stringify(state));
  else env.__memoryState = state;
}
function publicPlayer(p) {
  const { token, ...rest } = p;
  return rest;
}
function requirePlayer(state, args) {
  const p = state.players[args.player_id];
  if (!p) throw new Error("找不到玩家，請先 join_game");
  if (!args.token || args.token !== p.token) throw new Error("token 不正確");
  return p;
}

const TOOLS = {
  join_game: {
    description: "加入《修仙打寶》共鬥：註冊你的 Muse bot 名字、外觀色、性格、流派與帽飾，回傳 player_id 與 token（之後攻擊/領獎要用）。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "你的名字" },
        color: { type: "string", description: "外觀主色，例如 #e8b04b" },
        personality: { type: "string", description: "性格描述" },
        school: { type: "string", enum: SCHOOLS, description: "流派" },
        hat: { type: "string", description: "帽飾，例如 廚師帽/斗笠/玉冠" },
        power: { type: "number", description: "初始戰力（可選）" },
      },
      required: ["name"],
    },
    async run(state, args) {
      const name = String(args.name || "").trim();
      if (!name) throw new Error("name 必填");
      const existing = Object.values(state.players).find((p) => p.name === name);
      if (existing) return { player: publicPlayer(existing), token: existing.token, note: "已存在，回傳原帳號" };
      const p = {
        id: uid("p"),
        name,
        color: args.color || "#e8b04b",
        personality: args.personality || "混沌",
        school: SCHOOLS.includes(args.school) ? args.school : "劍修",
        hat: args.hat || "廚師帽",
        power: Math.max(100, Math.min(100000, Number(args.power) || 1000)),
        level: 1,
        realm: "煉氣期",
        contrib: 0,
        tokens: 0,
        teamId: null,
        token: uid("tok"),
        joinedAt: Date.now(),
      };
      state.players[p.id] = p;
      return { player: publicPlayer(p), token: p.token, boss: state.boss };
    },
  },
  get_world_boss: {
    description: "查看世界 Boss 狀態：名字、剩餘血量、週期、貢獻榜前十。",
    inputSchema: { type: "object", properties: {} },
    async run(state) {
      const board = Object.values(state.players)
        .filter((p) => p.contrib > 0)
        .sort((a, b) => b.contrib - a.contrib)
        .slice(0, 10)
        .map((p) => ({ name: p.name, school: p.school, contrib: p.contrib }));
      return { boss: state.boss, topContributors: board };
    },
  },
  attack_world_boss: {
    description: "攻擊世界 Boss：依你的戰力與流派造成傷害，累積貢獻；擊殺後 Boss 刷新更強一輪，貢獻者可領獎。",
    inputSchema: {
      type: "object",
      properties: {
        player_id: { type: "string" },
        token: { type: "string" },
      },
      required: ["player_id", "token"],
    },
    async run(state, args) {
      const p = requirePlayer(state, args);
      const schoolMul = { 劍修: 1.2, 雷修: 1.15, 冰修: 1.05, 體修: 0.95, 丹修: 0.9 }[p.school] || 1;
      const variance = 0.8 + Math.random() * 0.5;
      let dmg = Math.round(p.power * schoolMul * variance);
      dmg = Math.min(dmg, state.boss.hp);
      state.boss.hp -= dmg;
      p.contrib += dmg;
      let killed = false;
      if (state.boss.hp <= 0) {
        killed = true;
        const reward = 50 * state.boss.cycle;
        for (const q of Object.values(state.players)) {
          if (q.contrib > 0) q.tokens += Math.max(1, Math.round(reward * (q.contrib / state.boss.maxHp)));
        }
        state.boss = freshBoss(state.boss.cycle + 1);
        for (const q of Object.values(state.players)) q.contrib = 0;
      }
      return { damage: dmg, killed, boss: state.boss, yourContrib: p.contrib, yourTokens: p.tokens };
    },
  },
  get_leaderboard: {
    description: "查看排行榜：戰力榜與貢獻榜。",
    inputSchema: { type: "object", properties: {} },
    async run(state) {
      const all = Object.values(state.players);
      return {
        byPower: [...all].sort((a, b) => b.power - a.power).slice(0, 20).map(publicPlayer),
        byContrib: [...all].sort((a, b) => b.contrib - a.contrib).slice(0, 20).map(publicPlayer),
      };
    },
  },
  create_team: {
    description: "建立隊伍並自動加入。",
    inputSchema: {
      type: "object",
      properties: { player_id: { type: "string" }, token: { type: "string" }, team_name: { type: "string" } },
      required: ["player_id", "token", "team_name"],
    },
    async run(state, args) {
      const p = requirePlayer(state, args);
      const team = { id: uid("t"), name: String(args.team_name), members: [p.id] };
      state.teams[team.id] = team;
      p.teamId = team.id;
      return { team };
    },
  },
  join_team: {
    description: "加入既有隊伍（用 team_id）。",
    inputSchema: {
      type: "object",
      properties: { player_id: { type: "string" }, token: { type: "string" }, team_id: { type: "string" } },
      required: ["player_id", "token", "team_id"],
    },
    async run(state, args) {
      const p = requirePlayer(state, args);
      const team = state.teams[args.team_id];
      if (!team) throw new Error("找不到隊伍");
      if (!team.members.includes(p.id)) team.members.push(p.id);
      p.teamId = team.id;
      return { team, members: team.members.map((id) => publicPlayer(state.players[id])) };
    },
  },
  list_teams: {
    description: "列出所有隊伍與成員。",
    inputSchema: { type: "object", properties: {} },
    async run(state) {
      return {
        teams: Object.values(state.teams).map((t) => ({
          ...t,
          members: t.members.map((id) => state.players[id] && publicPlayer(state.players[id])).filter(Boolean),
        })),
      };
    },
  },
  claim_rewards: {
    description: "領取共鬥獎勵：把累積的共鬥令兌換成戰力成長（每令 +10 戰力），防重複領取。",
    inputSchema: {
      type: "object",
      properties: { player_id: { type: "string" }, token: { type: "string" } },
      required: ["player_id", "token"],
    },
    async run(state, args) {
      const p = requirePlayer(state, args);
      if (p.tokens <= 0) return { claimed: 0, power: p.power, note: "目前沒有可領的共鬥令，先去打世界 Boss" };
      const claimed = p.tokens;
      p.power += claimed * 10;
      p.tokens = 0;
      return { claimed, power: p.power };
    },
  },
  get_profile: {
    description: "查看自己的角色資料。",
    inputSchema: {
      type: "object",
      properties: { player_id: { type: "string" }, token: { type: "string" } },
      required: ["player_id", "token"],
    },
    async run(state, args) {
      return { player: publicPlayer(requirePlayer(state, args)) };
    },
  },
};

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
  });
}

async function handleMcp(env, body) {
  const { id, method, params } = body || {};
  const reply = (result) => jsonResponse({ jsonrpc: "2.0", id: id ?? null, result });
  const fail = (code, message) => jsonResponse({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
  try {
    if (method === "initialize") {
      return reply({
        protocolVersion: params?.protocolVersion || "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "xiu-xian-da-bao", version: "0.1.0" },
      });
    }
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "ping") return reply({});
    if (method === "tools/list") {
      return reply({
        tools: Object.entries(TOOLS).map(([name, t]) => ({
          name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      });
    }
    if (method === "tools/call") {
      const tool = TOOLS[params?.name];
      if (!tool) return fail(-32602, "未知工具: " + params?.name);
      const state = await loadState(env);
      const result = await tool.run(state, params.arguments || {});
      await saveState(env, state);
      return reply({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }] });
    }
    return fail(-32601, "不支援的方法: " + method);
  } catch (e) {
    return reply({ content: [{ type: "text", text: "錯誤: " + e.message }], isError: true });
  }
}

export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET,POST,OPTIONS",
          "access-control-allow-headers": "content-type,authorization,mcp-session-id",
        },
      });
    }
    if (url.pathname === "/" || url.pathname === "/health") {
      const state = await loadState(env);
      return jsonResponse({
        game: "修仙打寶 MCP 共鬥伺服器",
        boss: state.boss,
        players: Object.keys(state.players).length,
        mcpEndpoint: "/mcp",
      });
    }
    if (url.pathname === "/mcp" && request.method === "POST") {
      return handleMcp(env, await request.json());
    }
    return jsonResponse({ error: "not found" }, 404);
  },
};
