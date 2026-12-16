import { promises as fs } from 'fs';
import path from 'path';

const MAX_ACTIVE_TURNS = 16; // 8 user/assistant pairs kept verbatim per chat
const MAX_TURN_CHARS = 1200;
const MAX_SUMMARY_CHARS = 1400;
const MAX_CHATS = 500;

function trimText(text, maxChars) {
  const s = String(text || '').trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, maxChars - 3)}...`;
}

/**
 * Stores bounded, session-isolated conversation memory so AI providers never lose
 * chat context across turns or when falling back from one provider/model to another.
 */
export class AiConversationMemory {
  constructor({ memoryFile = '' } = {}) {
    this.memoryFile = memoryFile;
    this.loaded = false;
    this.conversations = new Map();
    this.writeQueue = Promise.resolve();
  }

  makeKey(sessionId, jid) {
    return `${sessionId || 'admin'}::${jid}`;
  }

  async ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.memoryFile) return;
    try {
      const raw = await fs.readFile(this.memoryFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const [key, val] of Object.entries(parsed)) {
          if (val && typeof val === 'object' && Array.isArray(val.turns)) {
            this.conversations.set(key, {
              summary: String(val.summary || ''),
              turns: val.turns.slice(-MAX_ACTIVE_TURNS),
              updatedAt: Number(val.updatedAt || Date.now())
            });
          }
        }
      }
    } catch {
      // Missing or invalid file starts with fresh memory cleanly.
    }
  }

  persist() {
    if (!this.memoryFile) return Promise.resolve();
    const snapshot = Object.fromEntries(this.conversations.entries());
    const run = this.writeQueue.then(async () => {
      await fs.mkdir(path.dirname(this.memoryFile), { recursive: true });
      const tmpPath = `${this.memoryFile}.${process.pid}.tmp`;
      await fs.writeFile(tmpPath, JSON.stringify(snapshot), { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmpPath, this.memoryFile);
    });
    this.writeQueue = run.catch(() => {});
    return run;
  }

  async getContext(sessionId, jid) {
    await this.ensureLoaded();
    const rec = this.conversations.get(this.makeKey(sessionId, jid));
    if (!rec) return { summary: '', history: [] };
    return {
      summary: rec.summary || '',
      history: rec.turns.map((t) => ({ role: t.role, content: t.content }))
    };
  }

  async recordExchange(sessionId, jid, userText, assistantText, meta = {}) {
    await this.ensureLoaded();
    const key = this.makeKey(sessionId, jid);
    if (!this.conversations.has(key) && this.conversations.size >= MAX_CHATS) {
      const oldestKey = this.conversations.keys().next().value;
      this.conversations.delete(oldestKey);
    }

    const entry = this.conversations.get(key) || { summary: '', turns: [], updatedAt: 0 };
    entry.turns.push(
      {
        role: 'user',
        content: trimText(userText, MAX_TURN_CHARS),
        timestamp: Date.now()
      },
      {
        role: 'assistant',
        content: trimText(assistantText, MAX_TURN_CHARS),
        provider: meta.provider || null,
        model: meta.model || null,
        timestamp: Date.now()
      }
    );

    // Roll excess older turns into a compact running context summary so facts are retained.
    while (entry.turns.length > MAX_ACTIVE_TURNS) {
      const evictedUser = entry.turns.shift();
      const evictedBot = entry.turns[0]?.role === 'assistant' ? entry.turns.shift() : null;
      const snippet = evictedBot
        ? `User: ${trimText(evictedUser.content, 120)} | Bot: ${trimText(evictedBot.content, 140)}`
        : `User: ${trimText(evictedUser.content, 140)}`;
      const combined = entry.summary ? `${entry.summary}\n- ${snippet}` : `- ${snippet}`;
      entry.summary =
        combined.length > MAX_SUMMARY_CHARS
          ? `...${combined.slice(combined.length - MAX_SUMMARY_CHARS + 3)}`
          : combined;
    }

    entry.updatedAt = Date.now();
    // Re-insert so Map iteration order behaves as LRU.
    this.conversations.delete(key);
    this.conversations.set(key, entry);
    await this.persist();
  }

  async clearChat(sessionId, jid) {
    await this.ensureLoaded();
    const removed = this.conversations.delete(this.makeKey(sessionId, jid));
    if (removed) await this.persist();
    return removed;
  }

  async clearSession(sessionId) {
    await this.ensureLoaded();
    const prefix = `${sessionId}::`;
    let changed = false;
    for (const key of Array.from(this.conversations.keys())) {
      if (key.startsWith(prefix)) {
        this.conversations.delete(key);
        changed = true;
      }
    }
    if (changed) await this.persist();
  }
}
