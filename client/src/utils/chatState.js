export const MAX_CHAT_HISTORY = 50;

const compareMessages = (a, b) => {
  const timeA = a?.createdAt ? new Date(a.createdAt).getTime() : 0;
  const timeB = b?.createdAt ? new Date(b.createdAt).getTime() : 0;

  if (timeA !== timeB) {
    return timeA - timeB;
  }

  return String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
};

const sanitizeChatMessage = (msg) => {
  if (!msg || typeof msg !== "object" || !msg.id) {
    return null;
  }

  return {
    id: String(msg.id),
    matchId: msg.matchId,
    text: typeof msg.text === "string" ? msg.text : "",
    user: {
      name: msg.user?.name || "Unknown User",
    },
    createdAt: msg.createdAt,
  };
};

/**
 * Merges a single chat message with deduplication by `id`, sorted chronologically
 * and capped at the latest 50 messages.
 */
export const mergeChatMessage = (existingMessages, incomingMessage) => {
  const clean = sanitizeChatMessage(incomingMessage);
  if (!clean) {
    return existingMessages;
  }

  if (existingMessages.some((msg) => msg.id === clean.id)) {
    return existingMessages;
  }

  const next = [...existingMessages, clean].sort(compareMessages);
  if (next.length > MAX_CHAT_HISTORY) {
    return next.slice(next.length - MAX_CHAT_HISTORY);
  }
  return next;
};

/**
 * Merges a batch of chat messages (e.g. REST history + live WS overlap),
 * deduplicated by `id`, sorted chronologically, capped at latest 50.
 */
export const mergeChatMessages = (existingMessages, incomingMessages) => {
  if (!Array.isArray(incomingMessages) || incomingMessages.length === 0) {
    return existingMessages;
  }

  const byId = new Map();

  for (const msg of existingMessages) {
    const clean = sanitizeChatMessage(msg);
    if (clean) byId.set(clean.id, clean);
  }

  for (const msg of incomingMessages) {
    const clean = sanitizeChatMessage(msg);
    if (clean) byId.set(clean.id, clean);
  }

  const merged = Array.from(byId.values()).sort(compareMessages);
  if (merged.length > MAX_CHAT_HISTORY) {
    return merged.slice(merged.length - MAX_CHAT_HISTORY);
  }
  return merged;
};
