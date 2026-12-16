import { promises as fs } from 'fs';
import path from 'path';

const MAX_GROUPS = 200;
const MAX_CONTACTS_PER_GROUP = 200;
const MAX_NAME_LEN = 60;
const MAX_NOTE_LEN = 200;

function sanitizeText(raw, maxLen) {
  return String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function normalizeJidUser(jid) {
  const s = String(jid || '').trim();
  if (!s) return '';
  return s.split('@')[0].split(':')[0].replace(/[^\dA-Za-z._-]/g, '');
}

/**
 * Persists introduced group member profiles isolated by `(sessionId, groupJid)`.
 */
export class GroupContactStore {
  constructor({ contactsFile = '' } = {}) {
    this.contactsFile = contactsFile;
    this.loaded = false;
    this.groups = new Map();
    this.writeQueue = Promise.resolve();
  }

  makeKey(sessionId, groupJid) {
    return `${sessionId || 'admin'}::${groupJid}`;
  }

  async ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.contactsFile) return;
    try {
      const raw = await fs.readFile(this.contactsFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const [key, mapObj] of Object.entries(parsed)) {
          if (mapObj && typeof mapObj === 'object') {
            this.groups.set(key, mapObj);
          }
        }
      }
    } catch {
      // Missing or invalid store starts cleanly.
    }
  }

  persist() {
    if (!this.contactsFile) return Promise.resolve();
    const snapshot = Object.fromEntries(this.groups.entries());
    const run = this.writeQueue.then(async () => {
      await fs.mkdir(path.dirname(this.contactsFile), { recursive: true });
      const tmpPath = `${this.contactsFile}.${process.pid}.tmp`;
      await fs.writeFile(tmpPath, JSON.stringify(snapshot, null, 2) + '\n', {
        encoding: 'utf8',
        mode: 0o600
      });
      await fs.rename(tmpPath, this.contactsFile);
      try {
        await fs.chmod(this.contactsFile, 0o600);
      } catch {
        // Ignore on platforms without POSIX chmod.
      }
    });
    this.writeQueue = run.catch(() => {});
    return run;
  }

  async listContacts(sessionId, groupJid) {
    await this.ensureLoaded();
    const bucket = this.groups.get(this.makeKey(sessionId, groupJid));
    if (!bucket) return [];
    return Object.values(bucket);
  }

  async upsertContact(
    sessionId,
    groupJid,
    { jid, lid = '', phoneNumber = '', name, note = '', introducedBy = '' }
  ) {
    await this.ensureLoaded();
    const cleanJid = String(jid || '').trim();
    const cleanUser = normalizeJidUser(cleanJid);
    const cleanName = sanitizeText(name, MAX_NAME_LEN);
    const cleanNote = sanitizeText(note, MAX_NOTE_LEN);
    if (!cleanJid || !cleanUser || !cleanName) return null;

    const key = this.makeKey(sessionId, groupJid);
    if (!this.groups.has(key) && this.groups.size >= MAX_GROUPS) {
      this.groups.delete(this.groups.keys().next().value);
    }

    const bucket = this.groups.get(key) || {};
    const existing = bucket[cleanJid];
    if (!existing && Object.keys(bucket).length >= MAX_CONTACTS_PER_GROUP) {
      const oldestJid = Object.keys(bucket)[0];
      delete bucket[oldestJid];
    }

    const aliases = new Set(existing?.aliases || []);
    aliases.add(cleanName);

    const record = {
      jid: cleanJid,
      user: cleanUser,
      lid: String(lid || existing?.lid || '').trim(),
      phoneNumber: String(phoneNumber || existing?.phoneNumber || '').trim(),
      name: cleanName,
      aliases: Array.from(aliases).slice(0, 6),
      note: cleanNote || existing?.note || '',
      introducedBy: introducedBy || existing?.introducedBy || '',
      updatedAt: new Date().toISOString()
    };

    bucket[cleanJid] = record;
    this.groups.delete(key);
    this.groups.set(key, bucket);
    await this.persist();
    return record;
  }

  async clearSession(sessionId) {
    await this.ensureLoaded();
    const prefix = `${sessionId}::`;
    let changed = false;
    for (const key of Array.from(this.groups.keys())) {
      if (key.startsWith(prefix)) {
        this.groups.delete(key);
        changed = true;
      }
    }
    if (changed) await this.persist();
  }
}

/**
 * Parses and strips structured AI directives from an outgoing reply:
 * - [[SAVE_CONTACT:jid=...|name=...|note=...]]
 * - [[MENTION:jid]]
 * - [[MENTION_ALL]]
 */
export function parseAiDirectives(rawText) {
  let text = String(rawText || '');
  const contactsToSave = [];
  const mentionTargets = new Set();
  let mentionAll = false;

  text = text.replace(/\[\[SAVE_CONTACT:([^\]]+)\]\]/gi, (_full, body) => {
    const fields = {};
    for (const part of String(body).split('|')) {
      const eq = part.indexOf('=');
      if (eq === -1) continue;
      const k = part.slice(0, eq).trim().toLowerCase();
      const v = part.slice(eq + 1).trim();
      if (k && v) fields[k] = v;
    }
    if (fields.jid && fields.name) {
      contactsToSave.push({
        jid: fields.jid,
        name: fields.name,
        note: fields.note || ''
      });
    }
    return '';
  });

  text = text.replace(/\[\[MENTION_ALL\]\]/gi, () => {
    mentionAll = true;
    return '';
  });

  text = text.replace(/\[\[MENTION:([^\]]+)\]\]/gi, (_full, rawTarget) => {
    const target = String(rawTarget || '').trim();
    if (!target) return '';
    mentionTargets.add(target);
    return `[[MENTION_SLOT:${target}]]`;
  });

  // Clean up accidental double spaces/blank lines left after removing directive tags.
  text = text
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    text,
    contactsToSave,
    mentionTargets: Array.from(mentionTargets),
    mentionAll
  };
}
