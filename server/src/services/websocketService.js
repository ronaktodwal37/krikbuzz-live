import { WebSocketServer, WebSocket } from "ws";
import Match from "../models/Match.js";
import Ball from "../models/Ball.js";

const MATCH_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const NON_NEGATIVE_INT_PATTERN = /^\d+$/;
const HEARTBEAT_INTERVAL_MS = 30000;

let wss = null;
let heartbeatTimer = null;

// Map<matchId, Set<ClientState>>
const subscriptions = new Map();

export const serializeBall = (ball) => {
  const doc = typeof ball?.toObject === "function" ? ball.toObject() : ball;
  if (!doc) {
    return null;
  }

  return {
    _id: doc._id,
    matchId: doc.matchId,
    seq: doc.seq,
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
    const exists = await Match.exists({ matchId });
    if (ws.readyState !== WebSocket.OPEN) {
      return;
    }

    if (!exists) {
      safeSendJson(ws, { type: "error", message: "Match not found." });
      ws.close(1008, "Match not found.");
      return;
    }

    // Subscribe BEFORE querying history so no ball committed during replay is missed.
    // Live broadcasts received while isReplaying=true are buffered and deduplicated by seq.
    addClient(client);

    const missedBalls = await Ball.find({
      matchId,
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
      teamA: doc.teamA,
      teamB: doc.teamB,
      status: doc.status,
      currentInnings: doc.currentInnings,
      battingTeam: doc.battingTeam,
      bowlingTeam: doc.bowlingTeam,
      totalRuns: doc.totalRuns,
      wickets: doc.wickets,
      legalBalls: doc.legalBalls,
      firstInningsScore: doc.firstInningsScore ?? null,
      target: doc.target ?? null,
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
    activeServer.close(() => resolve());
  });
