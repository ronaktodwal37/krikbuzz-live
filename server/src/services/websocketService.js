import { WebSocketServer, WebSocket } from "ws";
import Match from "../models/Match.js";
import Ball from "../models/Ball.js";
import { normalizeCycle, buildCycleFilter } from "../utils/cycle.js";
import {
  getAllowedClientOrigin,
  getTrustedSocketIp,
  isExactAllowedOrigin,
  normalizeIp,
} from "../utils/security.js";

const MATCH_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const NON_NEGATIVE_INT_PATTERN = /^\d+$/;
const HEARTBEAT_INTERVAL_MS = 30000;
const MAX_PAYLOAD_BYTES = 4096; // 4 KB max incoming client message
const MAX_CONNECTIONS_PER_IP = 10; // Single-process per-IP cap

let wss = null;
let heartbeatTimer = null;

// Map<matchId, Set<ClientState>>
const subscriptions = new Map();
// Map<ip, number> (tracks open/active WebSocket connections per trusted socket IP)
const connectionsByIp = new Map();

const getSocketIp = (req) => getTrustedSocketIp(req);

const incrementIpConnection = (ip) => {
  const next = (connectionsByIp.get(ip) || 0) + 1;
  connectionsByIp.set(ip, next);
  return next;
};

const decrementIpConnection = (ip) => {
  const current = connectionsByIp.get(ip) || 0;
  if (current <= 1) {
    connectionsByIp.delete(ip);
  } else {
    connectionsByIp.set(ip, current - 1);
  }
};

export const getActiveConnectionCount = (ip) =>
  ip ? connectionsByIp.get(normalizeIp(ip)) || 0 : Array.from(connectionsByIp.values()).reduce((sum, n) => sum + n, 0);

export const serializeBall = (ball) => {
  const doc = typeof ball?.toObject === "function" ? ball.toObject() : ball;
  if (!doc) {
    return null;
  }

  return {
    _id: doc._id,
    matchId: doc.matchId,
    seq: doc.seq,
    cycle: normalizeCycle(doc),
    innings: doc.innings,
    over: doc.over,
    ballInOver: doc.ballInOver,
    batterRuns: doc.batterRuns,
    extras: doc.extras,
    extraType: doc.extraType,
    totalRuns: doc.totalRuns,
    isWicket: doc.isWicket,
    wicketType: doc.wicketType ?? null,
    isLegalDelivery: doc.isLegalDelivery,
    commentary: doc.commentary ?? "",
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
};

const safeSendJson = (ws, payload) => {
  if (ws.readyState !== WebSocket.OPEN) {
    return false;
  }

  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch (error) {
    console.error("[WS] Failed to send message:", error.message);
    return false;
  }
};

const addClient = (client) => {
  let matchClients = subscriptions.get(client.matchId);
  if (!matchClients) {
    matchClients = new Set();
    subscriptions.set(client.matchId, matchClients);
  }
  matchClients.add(client);
};

const removeClient = (client) => {
  const matchClients = subscriptions.get(client.matchId);
  if (!matchClients) {
    return;
  }

  matchClients.delete(client);
  if (matchClients.size === 0) {
    subscriptions.delete(client.matchId);
  }
};

const sendBallToClient = (client, serializedBall) => {
  if (!serializedBall || serializedBall.seq <= client.lastSentSeq) {
    return;
  }

  const sent = safeSendJson(client.ws, {
    type: "ball",
    seq: serializedBall.seq,
    data: serializedBall,
  });

  if (sent) {
    client.lastSentSeq = serializedBall.seq;
  }
};

const parseConnectionParams = (rawUrl) => {
  let url;
  try {
    url = new URL(rawUrl || "/", "http://localhost");
  } catch {
    return { error: "Invalid WebSocket URL." };
  }

  const matchId = (url.searchParams.get("matchId") || "").trim();
  if (!MATCH_ID_PATTERN.test(matchId)) {
    return { error: "Invalid or missing matchId parameter." };
  }

  const rawSince = url.searchParams.get("since");
  let since = 0;

  if (rawSince !== null && rawSince !== "") {
    if (!NON_NEGATIVE_INT_PATTERN.test(rawSince)) {
      return { error: "Invalid since parameter. Must be a non-negative integer." };
    }
    since = Number.parseInt(rawSince, 10);
    if (!Number.isSafeInteger(since) || since < 0) {
      return { error: "Invalid since parameter. Must be a safe non-negative integer." };
    }
  }

  return { matchId, since };
};

const handleConnection = async (ws, req) => {
  const ip = getSocketIp(req);
  let connectionReleased = false;

  const releaseConnection = () => {
    if (connectionReleased) {
      return;
    }
    connectionReleased = true;
    decrementIpConnection(ip);
  };

  // Track connection count defensively and guard against race bursts during upgrade
  if ((connectionsByIp.get(ip) || 0) >= MAX_CONNECTIONS_PER_IP) {
    safeSendJson(ws, {
      type: "error",
      message: "Too many connections from this IP.",
    });
    ws.close(1008, "Too many connections.");
    return;
  }

  incrementIpConnection(ip);
  ws.once("close", releaseConnection);
  ws.once("error", () => {
    releaseConnection();
  });

  const parsed = parseConnectionParams(req.url);
  if (parsed.error) {
    safeSendJson(ws, { type: "error", message: parsed.error });
    ws.close(1008, parsed.error);
    return;
  }

  const { matchId, since } = parsed;

  const client = {
    ws,
    matchId,
    since,
    lastSentSeq: since,
    isReplaying: true,
    buffer: [],
    isAlive: true,
  };

  ws.isAlive = true;
  ws.on("pong", () => {
    ws.isAlive = true;
    client.isAlive = true;
  });

  ws.on("message", (raw) => {
    try {
      const message = JSON.parse(raw.toString());
      if (!message || typeof message !== "object") {
        safeSendJson(ws, {
          type: "error",
          message: "Message must be a JSON object.",
        });
        return;
      }

      if (message.type === "ping") {
        safeSendJson(ws, { type: "pong" });
        return;
      }

      safeSendJson(ws, {
        type: "error",
        message: "Unsupported message type.",
      });
    } catch {
      safeSendJson(ws, {
        type: "error",
        message: "Malformed JSON message.",
      });
    }
  });

  ws.on("close", () => {
    removeClient(client);
  });

  ws.on("error", (error) => {
    console.error("[WS] Client socket error:", error.message);
    removeClient(client);
  });

  try {
    const match = await Match.findOne({ matchId }).select("cycle").lean();
    if (ws.readyState !== WebSocket.OPEN) {
      return;
    }

    if (!match) {
      safeSendJson(ws, { type: "error", message: "Match not found." });
      ws.close(1008, "Match not found.");
      return;
    }

    // Subscribe BEFORE querying history so no ball committed during replay is missed.
    // Live broadcasts received while isReplaying=true are buffered and deduplicated by seq.
    addClient(client);

    const cycle = normalizeCycle(match);
    const missedBalls = await Ball.find({
      matchId,
      ...buildCycleFilter(cycle),
      seq: { $gt: since },
    })
      .sort({ seq: 1 })
      .lean();

    if (ws.readyState !== WebSocket.OPEN) {
      removeClient(client);
      return;
    }

    for (const ball of missedBalls) {
      sendBallToClient(client, serializeBall(ball));
    }

    // Flush any live balls buffered during history replay in ascending seq order
    if (client.buffer.length > 0) {
      client.buffer.sort((a, b) => a.seq - b.seq);
      for (const bufferedBall of client.buffer) {
        sendBallToClient(client, bufferedBall);
      }
      client.buffer = [];
    }

    client.isReplaying = false;
  } catch (error) {
    console.error("[WS] Failed to initialize client subscription:", error.message);
    removeClient(client);
    safeSendJson(ws, {
      type: "error",
      message: "Failed to load match history.",
    });
    if (ws.readyState === WebSocket.OPEN) {
      ws.close(1011, "Internal server error.");
    }
  }
};

export const initWebSocket = (httpServer) => {
  if (wss) {
    return wss;
  }

  wss = new WebSocketServer({
    server: httpServer,
    path: "/ws",
    maxPayload: MAX_PAYLOAD_BYTES,
    verifyClient: ({ req }, callback) => {
      // Origin validation is CSRF/CSWSH hardening for browsers, NOT authentication.
      // Missing Origin is deliberately permitted for non-browser clients (CLI/monitoring).
      const origin = req.headers.origin;
      if (origin !== undefined && origin !== "") {
        const allowedOrigin = getAllowedClientOrigin();
        if (!isExactAllowedOrigin(origin, allowedOrigin)) {
          callback(false, 403, "Forbidden origin");
          return;
        }
      }

      // Per-IP cap using trusted socket address (ignores arbitrary X-Forwarded-For).
      const ip = getSocketIp(req);
      if ((connectionsByIp.get(ip) || 0) >= MAX_CONNECTIONS_PER_IP) {
        callback(false, 429, "Too many connections from this IP");
        return;
      }

      callback(true);
    },
  });

  wss.on("connection", (ws, req) => {
    void handleConnection(ws, req);
  });

  heartbeatTimer = setInterval(() => {
    if (!wss) {
      return;
    }

    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }

      ws.isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_INTERVAL_MS);

  wss.on("close", () => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    subscriptions.clear();
    connectionsByIp.clear();
  });

  console.log("WebSocket server initialized on path /ws");
  return wss;
};

export const broadcastBall = (matchId, ball) => {
  const matchClients = subscriptions.get(matchId);
  if (!matchClients || matchClients.size === 0) {
    return 0;
  }

  const serializedBall = serializeBall(ball);
  if (!serializedBall) {
    return 0;
  }

  let delivered = 0;

  for (const client of matchClients) {
    if (client.ws.readyState !== WebSocket.OPEN) {
      removeClient(client);
      continue;
    }

    if (client.isReplaying) {
      client.buffer.push(serializedBall);
      continue;
    }

    const beforeSeq = client.lastSentSeq;
    sendBallToClient(client, serializedBall);
    if (client.lastSentSeq > beforeSeq) {
      delivered += 1;
    }
  }

  return delivered;
};

/**
 * Broadcasts an already-moderated, persisted chat message to clients subscribed
 * to the matching matchId. Leaves ball replay/lastSentSeq state untouched.
 */
export const broadcastChatMessage = (matchId, message) => {
  const matchClients = subscriptions.get(matchId);
  if (!matchClients || matchClients.size === 0 || !message) {
    return 0;
  }

  // Defense-in-depth: emit strictly safe public fields only
  const payload = {
    type: "chat",
    data: {
      id: message.id,
      matchId: message.matchId,
      text: message.text,
      user: {
        name: message.user?.name || "Unknown User",
      },
      createdAt: message.createdAt,
    },
  };

  let delivered = 0;

  for (const client of matchClients) {
    if (client.ws.readyState !== WebSocket.OPEN) {
      removeClient(client);
      continue;
    }

    if (safeSendJson(client.ws, payload)) {
      delivered += 1;
    }
  }

  return delivered;
};

/**
 * Broadcasts an asynchronous AI commentary upgrade for an already-committed ball.
 * Does not touch ball replay/lastSentSeq state.
 */
export const broadcastCommentary = (matchId, { seq, commentary }) => {
  const matchClients = subscriptions.get(matchId);
  if (!matchClients || matchClients.size === 0 || !commentary) {
    return 0;
  }

  const payload = {
    type: "commentary",
    seq,
    data: {
      matchId,
      seq,
      commentary,
    },
  };

  let delivered = 0;
  for (const client of matchClients) {
    if (client.ws.readyState !== WebSocket.OPEN) {
      removeClient(client);
      continue;
    }

    if (safeSendJson(client.ws, payload)) {
      delivered += 1;
    }
  }

  return delivered;
};

/**
 * Broadcasts match lifecycle/scoreboard updates (e.g., innings transition, completion)
 * to clients subscribed to the matching matchId.
 */
export const broadcastMatchUpdate = (matchId, match) => {
  const matchClients = subscriptions.get(matchId);
  if (!matchClients || matchClients.size === 0 || !match) {
    return 0;
  }

  const doc = typeof match?.toObject === "function" ? match.toObject() : match;
  const payload = {
    type: "match_update",
    data: {
      matchId: doc.matchId,
      cycle: normalizeCycle(doc),
      teamA: doc.teamA,
      teamB: doc.teamB,
      teamAShort: doc.teamAShort ?? "",
      teamBShort: doc.teamBShort ?? "",
      totalOvers: doc.totalOvers ?? 20,
      tossWinner: doc.tossWinner ?? null,
      tossDecision: doc.tossDecision ?? null,
      firstBattingTeam: doc.firstBattingTeam ?? "",
      secondBattingTeam: doc.secondBattingTeam ?? "",
      status: doc.status,
      currentInnings: doc.currentInnings,
      battingTeam: doc.battingTeam,
      bowlingTeam: doc.bowlingTeam,
      totalRuns: doc.totalRuns,
      wickets: doc.wickets,
      legalBalls: doc.legalBalls,
      firstInningsScore: doc.firstInningsScore ?? null,
      target: doc.target ?? null,
      result: doc.result ?? null,
      startedAt: doc.startedAt ?? null,
      pausedAt: doc.pausedAt ?? null,
      completedAt: doc.completedAt ?? null,
      updatedAt: doc.updatedAt,
    },
  };

  let delivered = 0;
  for (const client of matchClients) {
    if (client.ws.readyState !== WebSocket.OPEN) {
      removeClient(client);
      continue;
    }

    if (safeSendJson(client.ws, payload)) {
      delivered += 1;
    }
  }

  return delivered;
};

export const closeWebSocket = () =>
  new Promise((resolve) => {
    if (!wss) {
      resolve();
      return;
    }

    const activeServer = wss;
    wss = null;

    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    for (const ws of activeServer.clients) {
      ws.terminate();
    }

    subscriptions.clear();
    connectionsByIp.clear();
    activeServer.close(() => resolve());
  });
