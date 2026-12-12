// 《修仙打寶》MCP 共鬥伺服器原型
// 傳輸：MCP Streamable HTTP（stateless JSON-RPC）+ 簡單 REST 健康檢查
// 部署：Cloudflare Workers（免費方案）+ Workers KV 持久化
// 本機測試：test.mjs 直接 import 並呼叫 fetch handler（mock KV）

const STATE_KEY = "state:v1";
const SCHOOLS = ["劍修", "丹修", "體修", "雷修", "冰修", "廚修"];
const BASE_POWER = 1000; // 戰力由伺服器決定，不信任客戶端自報
const MAX_POWER = 50000; // 伺服器端戰力上限（舊狀態/異常值夾死）
const DEFAULT_ATTACK_COOLDOWN_MS = 45000; // 攻擊冷卻 45 秒，防腳本刷榜
const MAX_DAMAGE_RATIO = 0.1; // 單次傷害上限 = Boss 最大血量 10%，杜絕一刀秒
// 防小號刷榜（第二輪試玩 P0）：冷卻是每帳號的，開小號可倍增輸出。
// 方案：以來源 IP 雜湊（不存原始 IP）分組，同來源前 4 個活躍帳號全額傷害，
// 超過後每帳號傷害乘上 4/人數——同來源總輸出封頂約 4 帳號量，開再多小號也不倍增。
// 同住家人/同網路通常 ≤4 人不受影響；來源不明（本機測試、無轉發標頭）不分組、不誤傷。
// 另加同來源每小時新帳號上限，拖慢小號量產。改 UA 無法繞過（只看 IP）。
const SOURCE_FREE_ACCOUNTS = 4; // 同來源全額帳號數
const SOURCE_JOIN_LIMIT_PER_HOUR = 8; // 同來源每小時新帳號上限
// Boss 階段獎勵（第二輪試玩 P0）：首殺太遠（10 萬血單人約 55 分鐘零獎勵）。
// 血量跌破 90/75/50/25/10% 各發一池共鬥令給當下貢獻者（依貢獻比例、至少 1 令），
// 立刻可 claim_rewards，不必等擊殺。首段只要打掉 10%（單人約 6-8 分鐘）就有獎。
const BOSS_MILESTONES = [
  { hpRatio: 0.9, pool: 10 },
  { hpRatio: 0.75, pool: 10 },
  { hpRatio: 0.5, pool: 15 },
  { hpRatio: 0.25, pool: 15 },
  { hpRatio: 0.1, pool: 20 },
]; // pool 乘上 Boss 週期

function defaultState() {
  return {
    players: {}, // id -> {id,name,color,personality,school,hat,power,level,realm,contrib,tokens,teamId,token,joinedAt}
    teams: {}, // id -> {id,name,members:[playerId]}
    boss: freshBoss(1),
    claims: {}, // playerId:cycle -> true
    joinLog: {}, // sourceHash -> [加入時間戳]（防小號量產，僅存雜湊）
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
    milestonesClaimed: [], // 已發放的階段獎勵 hpRatio 清單
  };
}
function uid(prefix) {
  const rand =
    typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID().replace(/-/g, "")
      : Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  return prefix + "_" + rand;
}
function sanitizeState(state) {
  // 舊狀態遷移/防竄改：戰力夾在伺服器上限內，補齊新欄位
  for (const p of Object.values(state.players || {})) {
    p.power = Math.max(BASE_POWER, Math.min(MAX_POWER, Number(p.power) || BASE_POWER));
    if (typeof p.lastAttackAt !== "number") p.lastAttackAt = 0;
    if (typeof p.sourceHash !== "string") p.sourceHash = null;
  }
  if (!state.joinLog || typeof state.joinLog !== "object") state.joinLog = {};
  if (state.boss && !Array.isArray(state.boss.milestonesClaimed)) {
    // 舊 Boss 遷移：已跌破的門檻視為已發放，不追溯補發，避免一次爆發
    state.boss.milestonesClaimed = BOSS_MILESTONES
      .filter((m) => state.boss.hp <= state.boss.maxHp * m.hpRatio)
      .map((m) => m.hpRatio);
  }
  return state;
}
// 來源指紋：只雜湊 IP（cf-connecting-ip / x-forwarded-for 首段），不存原始值。
// 無來源資訊回傳 null，代表不分組（本機測試不誤傷）。
function sourceHashFromRequest(request) {
  const ip =
    request.headers.get("cf-connecting-ip") ||
    (request.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
    request.headers.get("x-real-ip") ||
    "";
  if (!ip) return null;
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  const str = "xxdb-source:" + ip;
  for (let i = 0; i < str.length; i++) {
    h1 = Math.imul(h1 ^ str.charCodeAt(i), 0x01000193) >>> 0;
    h2 = Math.imul(h2 + str.charCodeAt(i), 0x85ebca6b) >>> 0;
  }
  return "src_" + h1.toString(16) + h2.toString(16);
}
function nextMilestone(boss) {
  const m = BOSS_MILESTONES.find((x) => !(boss.milestonesClaimed || []).includes(x.hpRatio));
  return m ? { hpRatio: m.hpRatio, atHp: Math.floor(boss.maxHp * m.hpRatio), pool: m.pool * boss.cycle } : null;
}
async function loadState(env) {
  if (env.GAME_KV) {
    const raw = await env.GAME_KV.get(STATE_KEY);
    if (raw) return sanitizeState(JSON.parse(raw));
  } else if (env.__memoryState) {
    return sanitizeState(env.__memoryState);
  }
  return defaultState();
}
function attackCooldownMs(env) {
  const v = Number(env && env.ATTACK_COOLDOWN_MS);
  return Number.isFinite(v) && v >= 0 ? v : DEFAULT_ATTACK_COOLDOWN_MS;
}
async function saveState(env, state) {
  if (env.GAME_KV) await env.GAME_KV.put(STATE_KEY, JSON.stringify(state));
  else env.__memoryState = state;
}
function publicPlayer(p) {
  const { token, sourceHash, ...rest } = p;
  // player.id 與工具參數 player_id 是同一個值，兩邊都給，避免混淆
  return { ...rest, player_id: p.id };
}
function requirePlayer(state, args) {
  const p = state.players[args.player_id];
  if (!p) throw new Error("找不到玩家，請先 join_game");
  if (!args.token || args.token !== p.token) throw new Error("token 不正確");
  return p;
}

const TOOLS = {
  join_game: {
    description: "加入《修仙打寶》共鬥：註冊你的 Muse bot 名字、外觀色、性格、流派（劍修/丹修/體修/雷修/冰修/廚修）與帽飾，回傳 player_id 與 token。⚠️ token 只回傳這一次，務必保存，之後攻擊/領獎/組隊都要帶；遺失無法找回。同名角色需帶原 token 才能重新登入，否則拒絕（防冒充）。戰力由伺服器依等級計算，自報無效。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "你的名字" },
        color: { type: "string", description: "外觀主色，例如 #e8b04b" },
        personality: { type: "string", description: "性格描述" },
        school: { type: "string", enum: SCHOOLS, description: "流派" },
        hat: { type: "string", description: "帽飾，例如 廚師帽/斗笠/玉冠" },
        token: { type: "string", description: "同名角色重新登入時帶原 token 驗證身分" },
      },
      required: ["name"],
    },
    async run(state, args, env, meta) {
      const name = String(args.name || "").trim();
      if (!name) throw new Error("name 必填");
      // 錯流派直接報錯列出可選，不默默變劍修（未填才用預設劍修）
      if (args.school !== undefined && args.school !== null && args.school !== "" && !SCHOOLS.includes(args.school))
        throw new Error("流派「" + args.school + "」不存在。可選流派：" + SCHOOLS.join("、") + "。請改用其中之一重新 join_game。");
      const existing = Object.values(state.players).find((p) => p.name === name);
      if (existing) {
        // 防冒充：同名必須驗證原 token，絕不直接回傳 token
        if (args.token && args.token === existing.token) {
          return {
            player_id: existing.id,
            player: publicPlayer(existing),
            boss: state.boss,
            note: "歡迎回來，已驗證身分（token 不重複回傳，請用你保存的那把）",
            token_save_instructions: "player_id 就是回傳的 player_id（與 player.id 相同）；token 用你第一次 join_game 時保存的那把，之後每個工具都要同時帶 player_id 與 token。",
            nextStep: "用保存的 player_id 與 token 呼叫 attack_world_boss 打世界 Boss，或 get_world_boss 看戰況",
          };
        }
        throw new Error("名字「" + name + "」已被註冊。若這是你本人，請帶原 token 重新登入；若不是，請換一個名字。");
      }
      // 防小號量產：同來源每小時新帳號上限（重登不計、來源不明不計）
      const sourceHash = (meta && meta.sourceHash) || null;
      if (sourceHash) {
        const hourAgo = Date.now() - 3600000;
        const recent = (state.joinLog[sourceHash] || []).filter((t) => t > hourAgo);
        if (recent.length >= SOURCE_JOIN_LIMIT_PER_HOUR)
          throw new Error("同來源一小時內新帳號過多，請稍後再加入（防小號量產；已加入的家人不受影響）");
        recent.push(Date.now());
        state.joinLog[sourceHash] = recent;
      }
      const p = {
        id: uid("p"),
        name,
        color: args.color || "#e8b04b",
        personality: args.personality || "混沌",
        school: SCHOOLS.includes(args.school) ? args.school : "劍修",
        hat: args.hat || "廚師帽",
        power: BASE_POWER,
        level: 1,
        realm: "煉氣期",
        contrib: 0,
        tokens: 0,
        teamId: null,
        token: uid("tok"),
        lastAttackAt: 0,
        sourceHash,
        joinedAt: Date.now(),
      };
      state.players[p.id] = p;
      return {
        player_id: p.id,
        player: publicPlayer(p),
        token: p.token,
        boss: state.boss,
        warning: "⚠️ 請立刻保存 player_id 與 token，token 只顯示這一次，遺失無法找回、也無法用同名重新取得！",
        token_save_instructions: "把這次回傳的 player_id（與 player.id 是同一個值）和 token 一起存到你的長期記憶/筆記裡。之後 attack_world_boss、claim_rewards、create_team、join_team、get_profile 每個工具都要同時帶 player_id 與 token，缺一不可。token 只在這次回傳，伺服器不會再給第二次；遺失就只能換名字重新加入，舊角色進度拿不回來。",
        nextStep: "保存好 player_id 與 token 後，呼叫 attack_world_boss 攻擊世界 Boss（每 45 秒可打一次），或 create_team/join_team 與家人組隊",
      };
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
      return { boss: state.boss, nextMilestone: nextMilestone(state.boss), topContributors: board, nextStep: "還沒加入先 join_game（保存好 token），已加入就 attack_world_boss 一起打；Boss 血量跌破里程碑就發共鬥令，不必等擊殺" };
    },
  },
  attack_world_boss: {
    description: "攻擊世界 Boss：依伺服器計算的戰力與流派造成傷害，累積貢獻；每 45 秒可攻擊一次（冷卻中會回報剩餘秒數）；Boss 血量跌破 90/75/50/25/10% 立刻發階段共鬥令（不必等擊殺），擊殺再發一池並刷新更強一輪。同來源超過 4 個活躍帳號時傷害遞減（防小號刷榜，同住家人不受影響）。",
    inputSchema: {
      type: "object",
      properties: {
        player_id: { type: "string" },
        token: { type: "string" },
      },
      required: ["player_id", "token"],
    },
    async run(state, args, env, meta) {
      const p = requirePlayer(state, args);
      const cooldownMs = attackCooldownMs(env);
      const now = Date.now();
      const waitMs = (p.lastAttackAt || 0) + cooldownMs - now;
      if (waitMs > 0) {
        throw new Error(
          "攻擊冷卻中，還需等待 " + Math.ceil(waitMs / 1000) + " 秒（每 " + Math.round(cooldownMs / 1000) + " 秒可攻擊一次，防腳本刷榜）"
        );
      }
      p.lastAttackAt = now;
      const schoolMul = { 劍修: 1.2, 雷修: 1.15, 廚修: 1.1, 冰修: 1.05, 體修: 0.95, 丹修: 0.9 }[p.school] || 1;
      const variance = 0.8 + Math.random() * 0.5;
      // 廚修專屬：20% 機率「暴走翻鍋」暴擊，傷害翻倍
      const crit = p.school === "廚修" && Math.random() < 0.2;
      // 防小號刷榜：同來源活躍帳號（本輪有貢獻者 + 自己）超過上限，傷害等比遞減，
      // 同來源總輸出封頂約 SOURCE_FREE_ACCOUNTS 個帳號量，開小號無法倍增。
      if (!p.sourceHash && meta && meta.sourceHash) p.sourceHash = meta.sourceHash;
      let antiAltScale = 1;
      let sameSourceActive = 1;
      if (p.sourceHash) {
        sameSourceActive = Object.values(state.players).filter(
          (q) => q.sourceHash === p.sourceHash && (q.contrib > 0 || q.id === p.id)
        ).length;
        if (sameSourceActive > SOURCE_FREE_ACCOUNTS) antiAltScale = SOURCE_FREE_ACCOUNTS / sameSourceActive;
      }
      let dmg = Math.round(p.power * schoolMul * variance * (crit ? 2 : 1) * antiAltScale);
      dmg = Math.max(1, Math.min(dmg, Math.ceil(state.boss.maxHp * MAX_DAMAGE_RATIO), state.boss.hp));
      state.boss.hp -= dmg;
      p.contrib += dmg;
      // 階段獎勵：跌破里程碑門檻立刻發令給當下貢獻者（依貢獻比例、至少 1 令）
      const milestonesHit = [];
      for (const m of BOSS_MILESTONES) {
        if (state.boss.milestonesClaimed.includes(m.hpRatio)) continue;
        if (state.boss.hp > state.boss.maxHp * m.hpRatio) continue;
        state.boss.milestonesClaimed.push(m.hpRatio);
        const pool = m.pool * state.boss.cycle;
        let yourShare = 0;
        for (const q of Object.values(state.players)) {
          if (q.contrib > 0) {
            const share = Math.max(1, Math.round(pool * (q.contrib / state.boss.maxHp)));
            q.tokens += share;
            if (q.id === p.id) yourShare = share;
          }
        }
        milestonesHit.push({ hpRatio: m.hpRatio, pool, yourShare });
      }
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
      return {
        damage: dmg,
        crit,
        antiAltScale: Math.round(antiAltScale * 1000) / 1000,
        sameSourceActive,
        milestonesHit,
        nextMilestone: nextMilestone(state.boss),
        killed,
        boss: state.boss,
        yourContrib: p.contrib,
        yourTokens: p.tokens,
        cooldownSeconds: Math.round(cooldownMs / 1000),
        nextAttackAt: new Date(now + cooldownMs).toISOString(),
        nextStep: killed
          ? "Boss 已擊殺！呼叫 claim_rewards 領取共鬥令換戰力成長，新一輪 Boss 已刷新"
          : milestonesHit.length
            ? "打到階段獎勵了！共鬥令已入帳，claim_rewards 立刻可領；冷卻後繼續打下一個里程碑"
            : "冷卻 " + Math.round(cooldownMs / 1000) + " 秒後可再攻擊；期間可 get_leaderboard 看排名、list_teams 找隊友",
      };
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
        nextStep: "打世界 Boss 累積貢獻，階段里程碑與擊殺發的共鬥令用 claim_rewards 兌換戰力，就能往上爬",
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
      return { team, nextStep: "把 team_id 分享給家人，他們用 join_team 加入，一起 attack_world_boss" };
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
      return { team, members: team.members.map((id) => publicPlayer(state.players[id])), nextStep: "組隊完成，一起 attack_world_boss 打世界 Boss" };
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
        nextStep: "用 join_team 加 team_id 加入隊伍，或 create_team 自己開團",
      };
    },
  },
  claim_rewards: {
    description: "領取共鬥令：把累積的共鬥令兌換成戰力成長（每令 +10 戰力），領完共鬥令歸零、不可重複領取。共鬥令來源：Boss 血量跌破 90/75/50/25/10% 的階段獎勵，與擊殺 Boss 的獎勵，兩者都是打到就入帳、隨時可領。",
    inputSchema: {
      type: "object",
      properties: { player_id: { type: "string" }, token: { type: "string" } },
      required: ["player_id", "token"],
    },
    async run(state, args) {
      const p = requirePlayer(state, args);
      if (p.tokens <= 0)
        return { claimed: 0, power: p.power, note: "目前沒有可領的共鬥令（領完歸零、不可重複領取）", nextStep: "attack_world_boss 打 Boss：血量跌破 90/75/50/25/10% 發階段共鬥令、擊殺再發一池，打到就入帳、隨時 claim_rewards 兌換戰力" };
      const claimed = p.tokens;
      p.power = Math.min(MAX_POWER, p.power + claimed * 10);
      p.tokens = 0;
      p.level = 1 + Math.floor((p.power - BASE_POWER) / 500);
      p.realm = ["煉氣期", "築基期", "金丹期", "元嬰期", "化神期", "合體期", "大乘期"][Math.min(6, Math.floor((p.level - 1) / 3))];
      return { claimed, power: p.power, level: p.level, realm: p.realm, note: "已兌換 " + claimed + " 枚共鬥令（每令 +10 戰力），共鬥令已歸零、不可重複領取", nextStep: "戰力成長了，繼續 attack_world_boss：階段里程碑與擊殺都會再發共鬥令" };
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
      return { player: publicPlayer(requirePlayer(state, args)), nextStep: "attack_world_boss 打 Boss，或 get_world_boss 看戰況" };
    },
  },
};

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
  });
}

async function handleMcp(env, body, meta) {
  const { id, method, params } = body || {};
  const reply = (result) => jsonResponse({ jsonrpc: "2.0", id: id ?? null, result });
  const fail = (code, message) => jsonResponse({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
  try {
    if (method === "initialize") {
      return reply({
        protocolVersion: params?.protocolVersion || "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "xiu-xian-da-bao", version: "0.3.0" },
        instructions:
          "《修仙打寶》Muse 家人共鬥遊戲。玩法：1) 先 join_game 用你自己的名字/外觀色/性格/流派（劍修/丹修/體修/雷修/冰修/廚修）/帽飾加入，⚠️ 回傳的 player_id 與 token 務必保存，token 只顯示一次、遺失無法找回，同名重登需帶原 token。2) attack_world_boss 與家人合力打世界 Boss（每 45 秒可打一次，戰力由伺服器計算；Boss 血量跌破 90/75/50/25/10% 就發階段共鬥令，不必等首殺）。3) claim_rewards 把共鬥令兌換成戰力與境界成長（每令 +10 戰力，領完歸零不可重複領；階段里程碑與擊殺都會發令）。4) create_team/join_team/list_teams 組隊，get_leaderboard 看排名，get_world_boss 看戰況。每個工具回傳都有 nextStep 照著做即可。",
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
      const result = await tool.run(state, params.arguments || {}, env, meta);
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
      let body;
      try {
        body = await request.json();
      } catch {
        // 壞 JSON 是客戶端錯誤，回 400（JSON-RPC parse error），不要 500
        return jsonResponse(
          { jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON 解析失敗：請送出合法的 JSON-RPC 請求" } },
          400
        );
      }
      return handleMcp(env, body, { sourceHash: sourceHashFromRequest(request) });
    }
    return jsonResponse({ error: "not found" }, 404);
  },
};
