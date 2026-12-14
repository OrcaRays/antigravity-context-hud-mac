#!/usr/bin/env node
/**
 * Local read-only NDJSON bridge for the native macOS Context HUD.
 *
 * Directly imports the unmodified upstream `analyzer.mjs` engine so future
 * `git merge upstream/main` updates automatically flow into the HUD.
 *
 * Protocol:
 * - stdout: one JSON object per line whenever the active snapshot or recent
 *   session list changes.
 * - stdin:  optional NDJSON commands:
 *     {"cmd":"auto"}
 *     {"cmd":"select","id":"<conversation-uuid>"}
 *     {"cmd":"refresh"}
 *   Exits cleanly when stdin closes.
 */

import fs, { openSync, readSync, closeSync, readdirSync, readFileSync, watch } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { estimateSessionCost } from './pricing.mjs';

// Prevent upstream analyzer.mjs from probing macOS TCC-protected user folders
// (~/Documents, ~/Desktop, ~/Downloads) via workspace scans or transcript
// realpath checks, eliminating OS folder-access popups while keeping
// sidecars/context_panel/analyzer.mjs 100% untouched.
const HOME = homedir();
const TCC_PROTECTED_DIRS = ['Documents', 'Desktop', 'Downloads'].map((d) => join(HOME, d));
const BRIDGE_ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), '..');

function isTccBlockedPath(target) {
  if (typeof target !== 'string' || !target) return false;
  const resolved = target.startsWith('/') ? target : resolvePath(target);
  if (resolved === BRIDGE_ROOT || resolved.startsWith(`${BRIDGE_ROOT}/`)) return false;
  for (const dir of TCC_PROTECTED_DIRS) {
    if (resolved === dir || resolved.startsWith(`${dir}/`)) return true;
  }
  return false;
}

function makeEacces(p) {
  const err = new Error(`EACCES: skipped macOS protected path '${p}'`);
  err.code = 'EACCES';
  return err;
}

const origExistsSync = fs.existsSync;
const origStatSync = fs.statSync;
const origLstatSync = fs.lstatSync;
const origRealpathSync = fs.realpathSync;
const origReaddirSync = fs.readdirSync;
const origReadFileSync = fs.readFileSync;

fs.existsSync = (p) => (isTccBlockedPath(p) ? false : origExistsSync(p));
fs.statSync = (p, ...rest) => {
  if (isTccBlockedPath(p)) throw makeEacces(p);
  return origStatSync(p, ...rest);
};
fs.lstatSync = (p, ...rest) => {
  if (isTccBlockedPath(p)) throw makeEacces(p);
  return origLstatSync(p, ...rest);
};
fs.realpathSync = (p, ...rest) => {
  if (isTccBlockedPath(p)) throw makeEacces(p);
  return origRealpathSync(p, ...rest);
};
fs.readdirSync = (p, ...rest) => {
  if (isTccBlockedPath(p)) throw makeEacces(p);
  return origReaddirSync(p, ...rest);
};
fs.readFileSync = (p, ...rest) => {
  if (isTccBlockedPath(p)) throw makeEacces(p);
  return origReadFileSync(p, ...rest);
};
syncBuiltinESMExports();

const {
  ID_RE,
  analyzeConversation,
  findAppDataDirs,
  listRecentConversations,
  statOf,
} = await import('../sidecars/context_panel/analyzer.mjs');

const POLL_MS = 1500;
const RECENT_LIMIT = 10;

let pinnedId = null;
let lastSig = '';
let busy = false;
let pendingForce = false;
let shuttingDown = false;
const annotationWatchers = [];
let watchDebounceTimer = null;

const titleCache = new Map(); // convId -> { fp, title }
const snapCache = new Map(); // convId -> { fp, data }
const summariesCache = new Map(); // appData -> { fp, map: Map<convId, { title, isSubagent, workspaceUris }> }

function loadConversationSummaries(appData) {
  const dbPath = join(appData, 'conversation_summaries.db');
  const st = statOf(dbPath);
  if (!st.isFile || st.size <= 0) return new Map();

  const walSt = statOf(`${dbPath}-wal`);
  const fp = `${st.mtime}:${st.size}|${walSt.mtime}:${walSt.size}`;
  const hit = summariesCache.get(appData);
  if (hit && hit.fp === fp) return hit.map;

  const map = new Map();
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        'SELECT conversation_id, title, parent_conversation_id, nesting_depth, workspace_uris, last_modified_time FROM conversation_summaries'
      )
      .all();
    for (const r of rows) {
      if (!r?.conversation_id) continue;
      let workspaceUris = [];
      if (typeof r.workspace_uris === 'string' && r.workspace_uris.startsWith('[')) {
        try {
          const parsed = JSON.parse(r.workspace_uris);
          if (Array.isArray(parsed)) workspaceUris = parsed.filter((u) => typeof u === 'string' && u);
        } catch {}
      }
      map.set(r.conversation_id, {
        title: typeof r.title === 'string' ? r.title.trim() : '',
        isSubagent: Boolean(r.parent_conversation_id) || Number(r.nesting_depth || 0) > 0,
        workspaceUris,
        lastModified: typeof r.last_modified_time === 'string' ? r.last_modified_time : '',
      });
    }
  } catch {
    // Gracefully fall back to transcript scanning if DB is unavailable
  } finally {
    try {
      db?.close();
    } catch {}
  }

  summariesCache.set(appData, { fp, map });
  return map;
}

function conversationFingerprint(appData, convId) {
  const db = statOf(join(appData, 'conversations', `${convId}.db`));
  const wal = statOf(join(appData, 'conversations', `${convId}.db-wal`));
  const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
  const full = statOf(join(logsDir, 'transcript_full.jsonl'));
  const compact = statOf(join(logsDir, 'transcript.jsonl'));
  return `${db.mtime}:${db.size}|${wal.mtime}:${wal.size}|${full.mtime}:${full.size}|${compact.mtime}:${compact.size}`;
}

function readConversationTitle(appData, convId, summaries) {
  const summaryTitle = summaries?.get(convId)?.title;
  if (summaryTitle) return summaryTitle;

  const logPath = join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  const st = statOf(logPath);
  if (!st.isFile || st.size <= 0) return convId.slice(0, 8);

  const fp = `${st.mtime}:${st.size}`;
  const hit = titleCache.get(convId);
  if (hit && hit.fp === fp) return hit.title;

  let title = convId.slice(0, 8);
  let fd;
  try {
    // Only read the first 16KB to find the opening USER_INPUT step quickly.
    const cap = Math.min(st.size, 16384);
    const buf = Buffer.allocUnsafe(cap);
    fd = openSync(logPath, 'r');
    const bytesRead = readSync(fd, buf, 0, cap, 0);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj?.type === 'USER_INPUT' && typeof obj.content === 'string') {
        const cleaned = obj.content
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (cleaned) {
          title = cleaned.length > 44 ? `${cleaned.slice(0, 44)}…` : cleaned;
          break;
        }
      }
    }
  } catch {
    // Keep short ID fallback
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }

  if (titleCache.size > 100) titleCache.clear();
  titleCache.set(convId, { fp, title });
  return title;
}

function parseAnnotationPbtxt(text) {
  if (typeof text !== 'string' || !text) return { viewNs: 0n, title: '' };
  let viewNs = 0n;
  const viewMatch = text.match(/last_user_view_time:\s*\{\s*seconds:\s*(\d+)(?:\s+nanos:\s*(\d+))?/);
  if (viewMatch) {
    const sec = BigInt(viewMatch[1]);
    const nanos = viewMatch[2] ? BigInt(viewMatch[2]) : 0n;
    viewNs = sec * 1_000_000_000n + nanos;
  }
  let title = '';
  const titleMatch = text.match(/title:\s*"((?:\\.|[^"\\])*)"/);
  if (titleMatch) {
    title = titleMatch[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
  }
  return { viewNs, title };
}

function findLatestViewedSession(appDataDirs, getSummaries) {
  let best = null;
  for (const appData of appDataDirs) {
    const annDir = join(appData, 'annotations');
    let entries;
    try {
      entries = readdirSync(annDir);
    } catch {
      continue;
    }

    const candidates = [];
    for (const name of entries) {
      if (!name.endsWith('.pbtxt')) continue;
      const id = name.slice(0, -6);
      if (!ID_RE.test(id)) continue;
      const fullPath = join(annDir, name);
      const st = statOf(fullPath);
      if (!st.isFile || st.size <= 0) continue;
      candidates.push({ id, fullPath, mtimeMs: st.mtime });
    }
    if (candidates.length === 0) continue;

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const summaries = getSummaries(appData);
    const top = candidates.slice(0, 12);

    for (const item of top) {
      if (summaries.get(item.id)?.isSubagent) continue;
      let text = '';
      try {
        text = readFileSync(item.fullPath, 'utf8');
      } catch {
        continue;
      }
      const { viewNs, title } = parseAnnotationPbtxt(text);
      if (viewNs <= 0n) continue;
      if (
        !best ||
        viewNs > best.viewNs ||
        (viewNs === best.viewNs && item.mtimeMs > best.mtimeMs)
      ) {
        best = {
          id: item.id,
          appData,
          viewNs,
          mtimeMs: item.mtimeMs,
          annotationTitle: title,
        };
      }
    }
  }
  return best;
}

async function buildPayload() {
  // Fetch extra candidates so filtering out subagents still leaves RECENT_LIMIT real conversations.
  const allRaw = listRecentConversations(RECENT_LIMIT * 3);
  const appDataDirs = [...new Set([...findAppDataDirs(), ...allRaw.map((r) => r.appData)])];
  const summaryByAppData = new Map();
  const getSummaries = (appData) => {
    if (!summaryByAppData.has(appData)) {
      summaryByAppData.set(appData, loadConversationSummaries(appData));
    }
    return summaryByAppData.get(appData);
  };

  const recentRaw = allRaw
    .filter((item) => !getSummaries(item.appData).get(item.id)?.isSubagent)
    .slice(0, RECENT_LIMIT);

  const recent = recentRaw.map((item) => ({
    id: item.id,
    title: readConversationTitle(item.appData, item.id, getSummaries(item.appData)),
    mtime: Math.round(item.mtime),
  }));

  let target = null;
  let autoSource = 'latest';
  if (pinnedId && ID_RE.test(pinnedId)) {
    target = recentRaw.find((r) => r.id === pinnedId) || allRaw.find((r) => r.id === pinnedId) || null;
  }
  if (!target && !pinnedId) {
    const viewed = findLatestViewedSession(appDataDirs, getSummaries);
    if (viewed) {
      target = viewed;
      autoSource = 'active';
    }
  }
  if (!target) {
    target = recentRaw[0] || allRaw[0] || null;
  }

  if (!target) {
    return {
      found: false,
      mode: pinnedId ? 'pinned' : 'auto',
      pinnedId,
      recent,
      updatedAt: Date.now(),
    };
  }

  const fp = conversationFingerprint(target.appData, target.id);
  let snap;
  const cachedSnap = snapCache.get(target.id);
  if (cachedSnap && cachedSnap.fp === fp) {
    snap = cachedSnap.data;
  } else {
    // Skip workspace scans to avoid macOS TCC prompts on ~/Documents, ~/Desktop, ~/Downloads.
    snap = await analyzeConversation(target.appData, target.id, { workspaceUris: [] });
    if (snap.found) {
      if (snapCache.size > 20) snapCache.clear();
      snapCache.set(target.id, { fp, data: snap });
    }
  }
  if (!snap.found) {
    // Brand-new or empty conversation detected via annotations/*.pbtxt before transcript exists.
    const emptyTitle =
      target.annotationTitle ||
      readConversationTitle(target.appData, target.id, getSummaries(target.appData)) ||
      'New Conversation';
    const recentWithEmpty = recent.some((r) => r.id === target.id)
      ? recent
      : [{ id: target.id, title: emptyTitle, mtime: Math.round(target.mtimeMs || Date.now()) }, ...recent].slice(
          0,
          RECENT_LIMIT
        );
    return {
      found: true,
      mode: pinnedId ? 'pinned' : 'auto',
      autoSource,
      pinnedId,
      conversationId: target.id,
      title: emptyTitle,
      modelId: '',
      modelLabel: 'New Conversation',
      usedTokens: 0,
      contextLimit: 512000,
      freeSpace: 512000,
      percent: 0,
      limitSource: 'default',
      cacheHitRatio: 0,
      sessionCacheHitRatio: 0,
      compactionCount: 0,
      totalSavedTokens: 0,
      stepCount: 0,
      cost: estimateSessionCost('', null),
      breakdown: [],
      recent: recentWithEmpty,
      updatedAt: Date.now(),
    };
  }

  const contextLimit = snap.contextLimit || 512000;
  const usedTokens = snap.usedTokens || 0;
  const freeSpace = Math.max(0, contextLimit - usedTokens);
  const percent = contextLimit > 0 ? Math.min(100, (usedTokens / contextLimit) * 100) : 0;

  const cats = snap.categories || {};
  const breakdown = [
    { key: 'toolCalls', label: 'Tool Calls', tokens: cats.toolCalls || 0, color: '#38bdf8' },
    { key: 'system', label: 'System & Tools', tokens: (cats.systemPrompt || 0) + (cats.systemTools || 0) + (cats.systemMessages || 0), color: '#a78bfa' },
    { key: 'agent', label: 'Agent & Thinking', tokens: cats.agentResponses || 0, color: '#34d399' },
    { key: 'messages', label: 'User Messages', tokens: cats.messages || 0, color: '#fbbf24' },
    { key: 'mcp', label: 'MCP Tools', tokens: (cats.mcpTools || 0) + (cats.mcpInstructions || 0), color: '#f472b6' },
    { key: 'skillsRules', label: 'Skills & Rules', tokens: (cats.skills || 0) + (cats.rulesFiles || 0) + (cats.customAgents || 0), color: '#fb923c' },
  ].filter((c) => c.tokens > 0);

  const cost = estimateSessionCost(snap.model?.id || '', snap.cache);

  return {
    found: true,
    mode: pinnedId ? 'pinned' : 'auto',
    autoSource,
    pinnedId,
    conversationId: target.id,
    title: readConversationTitle(target.appData, target.id, getSummaries(target.appData)),
    modelId: snap.model?.id || '',
    modelLabel: snap.model?.label || 'Unknown Model',
    usedTokens,
    contextLimit,
    freeSpace,
    percent: Number(percent.toFixed(1)),
    limitSource: snap.limitSource || 'antigravity',
    cacheHitRatio: Number((snap.cache?.cacheHitRatio || 0).toFixed(1)),
    sessionCacheHitRatio: Number((snap.cache?.sessionCacheHitRatio || 0).toFixed(1)),
    compactionCount: snap.compaction?.count || 0,
    totalSavedTokens: snap.compaction?.totalSavedTokens || 0,
    stepCount: snap.stepCount || 0,
    cost,
    breakdown,
    recent,
    updatedAt: Date.now(),
  };
}

function signatureOf(payload) {
  return JSON.stringify({
    found: payload.found,
    mode: payload.mode,
    id: payload.conversationId,
    model: payload.modelLabel,
    used: payload.usedTokens,
    limit: payload.contextLimit,
    cache: payload.cacheHitRatio,
    scache: payload.sessionCacheHitRatio,
    comp: payload.compactionCount,
    steps: payload.stepCount,
    cost: payload.cost?.apiUsd,
    recent: payload.recent?.map((r) => `${r.id}:${r.mtime}`),
  });
}

async function tick(force = false) {
  if (busy) {
    if (force) pendingForce = true;
    return;
  }
  busy = true;
  try {
    const payload = await buildPayload();
    const sig = signatureOf(payload);
    if (force || sig !== lastSig) {
      lastSig = sig;
      process.stdout.write(`${JSON.stringify(payload)}\n`);
    }
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ found: false, error: String(err?.message || err) })}\n`);
  } finally {
    busy = false;
    if (shuttingDown) {
      process.exit(0);
    }
    if (pendingForce) {
      pendingForce = false;
      setImmediate(() => tick(true));
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const msg = JSON.parse(trimmed);
    if (msg.cmd === 'auto') {
      pinnedId = null;
      tick(true);
    } else if (msg.cmd === 'select' && typeof msg.id === 'string' && ID_RE.test(msg.id)) {
      pinnedId = msg.id;
      tick(true);
    } else if (msg.cmd === 'refresh') {
      tick(true);
    }
  } catch {
    // ignore malformed command
  }
});
rl.on('close', () => {
  shuttingDown = true;
  for (const w of annotationWatchers) {
    try {
      w.close();
    } catch {}
  }
  if (watchDebounceTimer) clearTimeout(watchDebounceTimer);
  if (!busy) process.exit(0);
});

function startAnnotationWatchers() {
  for (const appData of findAppDataDirs()) {
    const annDir = join(appData, 'annotations');
    try {
      const watcher = watch(annDir, (_eventType, filename) => {
        if (filename && !String(filename).endsWith('.pbtxt')) return;
        if (pinnedId || shuttingDown) return;
        if (watchDebounceTimer) clearTimeout(watchDebounceTimer);
        watchDebounceTimer = setTimeout(() => {
          watchDebounceTimer = null;
          if (!pinnedId && !shuttingDown) tick(false);
        }, 80);
      });
      watcher.on('error', () => {});
      annotationWatchers.push(watcher);
    } catch {
      // Directory may not exist yet; polling interval still covers it.
    }
  }
}

startAnnotationWatchers();
tick(true);
setInterval(() => tick(false), POLL_MS);
