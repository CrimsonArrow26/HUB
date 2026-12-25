import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from './db.ts';

export type Identity = { kind: 'ui' } | { kind: 'agent'; agentId: string; roomId: string };

export type Auth = {
  /** Returns a new token, which can't be read again. Any earlier token for the agent stops working. */
  issueAgent(agentId: string): string;
  revoke(agentId: string): void;
  /** Takes the value of an `Authorization` header. */
  identify(header: string | undefined): Identity | null;
  uiToken(): string;
};

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function createAuth(db: Db, dataDir: string): Auth {
  const uiToken = loadUiToken(dataDir);
  const uiHash = sha256(uiToken);
  const setHash = db.sql.prepare('UPDATE agents SET token_hash = ? WHERE id = ?');
  const findAgent = db.sql.prepare('SELECT id, room_id FROM agents WHERE token_hash = ?');

  return {
    issueAgent(agentId) {
      const token = newToken();
      if (setHash.run(sha256(token).toString('hex'), agentId).changes === 0) {
        throw new Error(`There is no agent "${agentId}".`);
      }
      return token;
    },
    revoke(agentId) {
      setHash.run(null, agentId);
    },
    identify(header) {
      const token = header?.match(/^Bearer (.+)$/i)?.[1];
      if (!token || !TOKEN.test(token)) return null;
      const hash = sha256(token);
      if (timingSafeEqual(hash, uiHash)) return { kind: 'ui' };
      const agent = findAgent.get(hash.toString('hex'));
      return agent ? { kind: 'agent', agentId: String(agent.id), roomId: String(agent.room_id) } : null;
    },
    uiToken: () => uiToken,
  };
}

function newToken(): string {
  return randomBytes(32).toString('base64url');
}

function sha256(text: string): Buffer {
  return createHash('sha256').update(text).digest();
}

/** Kept in a file, not the database, so the terminal and web interfaces can read it. */
function loadUiToken(dataDir: string): string {
  const path = join(dataDir, 'ui-token');
  const existing = readUiToken(path);
  if (existing) return existing;

  // Linking a finished file into place never exposes a partial token, and fails if another hub was first.
  mkdirSync(dataDir, { recursive: true });
  const token = newToken();
  const draft = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(draft, token, { flush: true });
    linkSync(draft, path);
    return token;
  } catch (error) {
    const winner = isCode(error, 'EEXIST') ? readUiToken(path) : null;
    if (winner) return winner;
    throw error;
  } finally {
    rmSync(draft, { force: true });
  }
}

function readUiToken(path: string): string | null {
  let token: string;
  try {
    token = readFileSync(path, 'utf8').trim();
  } catch (error) {
    if (isCode(error, 'ENOENT')) return null;
    throw error;
  }
  if (!TOKEN.test(token)) throw new Error(`The token file ${path} is damaged. Delete it and start the hub again.`);
  return token;
}

function isCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}
