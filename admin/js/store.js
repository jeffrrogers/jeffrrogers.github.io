// Every Firestore read and write the admin page makes. Puzzle changes run in a
// transaction that also writes an adminLog entry with the docs before and
// after, so any edit, swap or import can be restored from the Log tab.

import { sdk, currentEmail } from './firebase.js?v=202612031746';
import { GAMES } from './dates.js?v=202612031746';
import { decodeAnswer } from './codec.js?v=202612031746';
import {
  PLAYER_COLLECTIONS, GAMES_SUBCOLLECTION_PARENTS, MAX_GAMES, queryCutoff, accountVerdict, quickVerdict,
} from './cleanup.js?v=202612031746';
import { pool } from './pool.js?v=202612031746';
import {
  ARCHIVE_COLLECTION, ARCHIVE_BATCH, RESTORE_IN_PRODUCTION, archiveCutoff, archiveVerdict, archivedDoc, archiveStep, chunk,
} from './archive.js?v=202612031746';
import { allSeedIds } from './seed/accounts.js?v=202612031746';
import { repairAccount } from './repair.js?v=202612031746';
import { VOTES_COLLECTION } from './polls.js?v=202612031746';
import { isSeedId } from './seed/accounts.js?v=202612031746';
import { isTs } from './seed/shapes.js?v=202612031746';
import { withZeroCounts } from './duoSwap.js?v=202612031746';
import { puzzleSource, hasPool, poolDocs, docIdFor, samePoolDoc } from './canokuPool.js?v=202612031746';
import {
  ARCHIVES, buildChunks, chunkChanges, patchChunk, chunkDiff, byChunkStart,
} from './archiveSummary.js?v=202612031746';

// ---- Puzzles --------------------------------------------------------------

/** One puzzle doc in the shape the views use. */
export function toPuzzle(gameId, docId, data) {
  const index = typeof data.index === 'number' ? data.index : Number(docId);
  const base = { gameId, docId, index, data, ed: GAMES[gameId].edForIndex(index) };
  if (gameId === 'duo') {
    const puzzles = Array.isArray(data.puzzles) ? data.puzzles.filter((p) => Number.isInteger(p)) : [];
    const facts = data.facts && typeof data.facts === 'object' ? data.facts : {};
    return { ...base, puzzles, badge: data.badge || null, facts };
  }
  return {
    ...base,
    answer: decodeAnswer(data.answer),
    fact: Array.isArray(data.fact) ? data.fact : [],
    factUrls: Array.isArray(data.factUrls) ? data.factUrls : [],
    hasFactFields: Array.isArray(data.fact) && Array.isArray(data.factUrls),
  };
}

/** Every puzzle of a game, as Map<index, puzzle>. */
export async function loadPuzzles(gameId) {
  const { fs, db } = await sdk();
  const snap = await fs.getDocs(fs.collection(db, GAMES[gameId].collection));
  const out = new Map();
  for (const d of snap.docs) {
    const p = toPuzzle(gameId, d.id, d.data());
    out.set(p.index, p);
  }
  return out;
}

/**
 * Canoku's puzzleCount doc: {data (the doc as stored), src (puzzleSource:
 * count and the pool, as the sandbox build sees it)}, plus whether docs
 * <count> and <count + 1> exist (a count out of step with the puzzles) and,
 * with a pool, whether its first and last docs exist. Null data when the doc
 * is missing.
 */
export async function loadCanokuCount() {
  const { fs, db } = await sdk();
  const snap = await fs.getDoc(fs.doc(db, 'canokuNewData', 'puzzleCount'));
  const data = snap.exists() ? snap.data() : null;
  if (!data || !Number.isInteger(data.count)) return { data, count: null };
  const src = puzzleSource(data, { production: false });
  const prod = puzzleSource(data, { production: true });
  const ids = [src.count, src.count + 1];
  if (hasPool(src)) ids.push(...poolDocs(src));
  const snaps = await Promise.all(ids.map((i) => fs.getDoc(fs.doc(db, 'canokuNewData', String(i)))));
  return {
    data, src, prod,
    count: src.count,
    lastExists: snaps[0].exists(),
    nextExists: snaps[1].exists(),
    poolEndsExist: hasPool(src) ? snaps[2].exists() && snaps[3].exists() : null,
  };
}

/**
 * Canoku day [day]'s puzzle doc (canokuNewData), found as the sandbox build
 * finds it (canokuPool.js docIdFor, Canoku/lib/puzzle_source.dart). Null when
 * it doesn't exist.
 */
export async function loadCanokuPuzzle(day) {
  const { fs, db } = await sdk();
  const countSnap = await fs.getDoc(fs.doc(db, 'canokuNewData', 'puzzleCount'));
  const src = puzzleSource(countSnap.exists() ? countSnap.data() : { count: Infinity }, { production: false });
  const snap = await fs.getDoc(fs.doc(db, 'canokuNewData', String(docIdFor(day, src))));
  return snap.exists() ? snap.data() : null;
}

/**
 * Adds Canoku pool days (canokuPool.js parsePool docs) that don't exist yet,
 * 50 per logged transaction. Existing docs are never changed. Players don't
 * get them until puzzleCount has freshStart/freshCount (setCanokuPool).
 * @returns {written, skipped}
 */
export async function importCanokuPool(docs, onProgress) {
  const ids = Object.keys(docs);
  let done = 0, written = 0;
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const after = await writeWithLog('canokuNewData', chunk, (before) => {
      const out = {};
      for (const id of chunk) if (!before[id]) out[id] = docs[id];
      return out;
    }, { action: 'import', note: `Canoku pool ${chunk[0]}–${chunk[chunk.length - 1]}` });
    written += Object.keys(after).length;
    done += chunk.length;
    onProgress?.(done, ids.length);
  }
  return { written, skipped: ids.length - written };
}

/**
 * The arena's production switches, arenaConfig/games: {data (as stored, or
 * null), onProduction: {gameId: true}}.
 */
export async function loadArenaSwitches() {
  const { fs, db } = await sdk();
  const snap = await fs.getDoc(fs.doc(db, 'arenaConfig', 'games'));
  const data = snap.exists() ? snap.data() : null;
  const onProduction = {};
  for (const [id, on] of Object.entries(data?.onProduction ?? {})) if (on === true) onProduction[id] = true;
  return { data, onProduction };
}

/**
 * The challenges release gate, serverConfig/challenges (admin only; the Cloud
 * Functions check it on every call): {data (as stored, or null), mode:
 * 'off'|'testers'|'everyone', testers: [player id]}. No doc means off.
 */
export async function loadChallengeGate() {
  const { fs, db } = await sdk();
  const snap = await fs.getDoc(fs.doc(db, 'serverConfig', 'challenges'));
  const data = snap.exists() ? snap.data() : null;
  return {
    data,
    mode: GATE_MODES.includes(data?.mode) ? data.mode : 'off',
    testers: Array.isArray(data?.testers) ? data.testers : [],
  };
}

// firebase/functions/src/access.js GATE_MODES
export const GATE_MODES = ['off', 'sandbox', 'testers', 'everyone'];

/**
 * Saves the challenges gate ({mode, testers}), logged ('edit', restorable
 * from the Log tab). [expected] is the doc as loaded: stops if it changed
 * since. The Cloud Functions pick it up within a minute (they cache it).
 */
export function setChallengeGate({ mode, testers }, expected, note = '') {
  if (!GATE_MODES.includes(mode)) throw new Error(`Unknown gate mode ${mode}`);
  return writeWithLog('serverConfig', ['challenges'], (before) => {
    if (JSON.stringify(before.challenges ?? null) !== JSON.stringify(expected ?? null)) {
      throw new Error('The challenges gate changed since it was loaded. Refresh and try again.');
    }
    return { challenges: { ...(before.challenges ?? {}), mode, testers: [...new Set(testers)] } };
  }, { action: 'edit', note });
}

/** The player collections that hold a doc for [id] (to check a tester ID is a real player). */
export async function collectionsWithPlayer(id) {
  const { fs, db } = await sdk();
  const snaps = await Promise.all(PLAYER_COLLECTIONS.map((c) => fs.getDoc(fs.doc(db, c, id))));
  return PLAYER_COLLECTIONS.filter((c, i) => snaps[i].exists());
}

/**
 * Turns a sandbox-only game's (or feature's) production switch on or off, logged ('edit',
 * restorable from the Log tab). [expected] is the doc as loaded: stops if it
 * changed since.
 */
export function setArenaSwitch(gameId, on, expected, note = '') {
  return writeWithLog('arenaConfig', ['games'], (before) => {
    const cur = before.games;
    if (JSON.stringify(cur ?? null) !== JSON.stringify(expected ?? null)) {
      throw new Error('The switches changed since they were loaded. Refresh and try again.');
    }
    const onProduction = { ...(cur?.onProduction ?? {}) };
    if (on) onProduction[gameId] = true;
    else delete onProduction[gameId];
    return { games: { ...(cur ?? {}), onProduction } };
  }, { action: 'edit', note });
}

/**
 * Sorts a pool file's days against Firestore: {missing, same, differ}, each
 * a list of ids. Reads 50 docs at a time.
 */
export async function compareCanokuPool(docs, onProgress) {
  const { fs, db } = await sdk();
  const ids = Object.keys(docs);
  const out = { missing: [], same: [], differ: [] };
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const snaps = await Promise.all(chunk.map((id) => fs.getDoc(fs.doc(db, 'canokuNewData', id))));
    snaps.forEach((snap, k) => {
      const id = chunk[k];
      if (!snap.exists()) out.missing.push(id);
      else if (samePoolDoc(snap.data(), docs[id])) out.same.push(id);
      else out.differ.push(id);
    });
    onProgress?.(Math.min(i + 50, ids.length), ids.length);
  }
  return out;
}

/**
 * Replaces the pool docs [ids] (that exist) with the file's [docs], 50 per
 * logged transaction ('edit', so the Log tab can put each batch back). For
 * days players haven't had yet only: the caller checks (poolDocReached).
 */
export async function updateCanokuPool(docs, ids, onProgress) {
  let done = 0;
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    await writeWithLog('canokuNewData', chunk, (before) => {
      const out = {};
      for (const id of chunk) if (before[id]) out[id] = docs[id];
      return out;
    }, { action: 'edit', note: `Canoku pool update ${chunk[0]}–${chunk[chunk.length - 1]}` });
    done += chunk.length;
    onProgress?.(done, ids.length);
  }
}

/**
 * Changes the pool fields of canokuNewData/puzzleCount, logged. [fields]
 * holds freshStart / freshCount / freshStartSandbox; null removes one.
 * [expected] is the doc as last read: stops if it changed since.
 */
export function setCanokuPool(fields, expected, note = '') {
  return writeWithLog('canokuNewData', ['puzzleCount'], (before) => {
    const cur = before.puzzleCount;
    if (JSON.stringify(cur) !== JSON.stringify(expected)) {
      throw new Error('puzzleCount changed since it was loaded. Refresh and try again.');
    }
    if (!cur || !Number.isInteger(cur.count)) throw new Error('canokuNewData/puzzleCount is missing.');
    const next = { ...cur };
    for (const [k, v] of Object.entries(fields)) {
      if (v == null) delete next[k];
      else next[k] = v;
    }
    return { puzzleCount: next };
  }, { action: 'canoku-pool', note });
}

// Firestore rejects undefined anywhere in a document.
function clean(value) {
  return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

/**
 * Reads the docs [ids] of [collection] in a transaction, lets [mutate] return
 * the new data for each (null deletes it), writes them and logs the change.
 * A Canuckle, Canuckle+ or Duo puzzle write also updates the archive summary
 * docs it changes (archiveSummary.js), in the same transaction, so they never
 * disagree with the puzzles. A summary doc that doesn't exist yet is left for
 * "Build archive summaries" and the nightly check to create.
 * @returns the new data by id
 */
export async function writeWithLog(collection, ids, mutate, { action, note = '' }) {
  const { fs, db } = await sdk();
  const email = await currentEmail();
  return fs.runTransaction(db, async (tx) => {
    const refs = ids.map((id) => fs.doc(db, collection, String(id)));
    const snaps = await Promise.all(refs.map((r) => tx.get(r)));
    const before = {};
    snaps.forEach((s, i) => {
      before[ids[i]] = s.exists() ? s.data() : null;
    });
    const after = mutate(structuredClone(before));
    // Summary docs are read here: a transaction does every read before any write
    const summaryWrites = [];
    const archive = ARCHIVES[collection];
    if (archive && after) {
      const changes = chunkChanges(collection, before, after);
      const chunkIds = Object.keys(changes);
      const chunkRefs = chunkIds.map((c) => fs.doc(db, archive.archive, c));
      const chunkSnaps = await Promise.all(chunkRefs.map((r) => tx.get(r)));
      chunkSnaps.forEach((s, i) => {
        if (!s.exists()) return;
        const next = patchChunk(collection, s.data(), changes[chunkIds[i]]);
        if (next) summaryWrites.push([chunkRefs[i], next]);
      });
    }
    for (const [ref, data] of summaryWrites) tx.set(ref, data);
    refs.forEach((ref, i) => {
      const next = after[ids[i]];
      if (next === undefined) return;
      if (next === null) tx.delete(ref);
      else tx.set(ref, clean(next));
    });
    tx.set(fs.doc(fs.collection(db, 'adminLog')), {
      at: fs.serverTimestamp(),
      email,
      action,
      note,
      collection,
      ids: ids.map(String),
      before: clean(before),
      after: clean(after),
    });
    return after;
  });
}

/**
 * Builds every archive summary doc (archiveSummary.js) from the Canuckle,
 * Canuckle+ and Duo puzzle docs as they are now: one read per puzzle, plus
 * the summary docs. Each game's summary docs are written in one logged
 * transaction ('archive-build'), and only the ones that differ. Safe to run
 * again: a second run writes nothing.
 * @returns [{name, archive, puzzles, chunks: [{id, entries, same, added, changed, removed}]}]
 */
export async function buildArchiveSummaries(onProgress) {
  const { fs, db } = await sdk();
  const out = [];
  for (const [collection, a] of Object.entries(ARCHIVES)) {
    onProgress?.(`Reading ${a.name} puzzles…`);
    const snap = await fs.getDocs(fs.collection(db, collection));
    const chunks = buildChunks(collection, snap.docs.map((d) => [d.id, d.data()]));
    const existing = await fs.getDocs(fs.collection(db, a.archive));
    const ids = [...new Set([...Object.keys(chunks), ...existing.docs.map((d) => d.id)])].sort(byChunkStart);
    onProgress?.(`Writing ${a.name} summaries…`);
    let report = [];
    await writeWithLog(a.archive, ids, (before) => {
      report = [];
      const next = {};
      for (const id of ids) {
        const want = chunks[id] ?? null;
        const diff = chunkDiff(collection, before[id], want);
        report.push({ id, entries: Object.keys(want?.[a.field] ?? {}).length, ...diff });
        if (!diff.same) next[id] = want;
      }
      return next;
    }, { action: 'archive-build', note: `${a.name} archive summaries from ${snap.size} puzzles` });
    out.push({ name: a.name, archive: a.archive, puzzles: snap.size, chunks: report });
  }
  return out;
}

/** The votes on puzzle [index]'s fun fact poll, as stored ({n, c}), or null. */
export async function loadPollVotes(gameId, index) {
  const { fs, db } = await sdk();
  const snap = await fs.getDoc(fs.doc(db, VOTES_COLLECTION[gameId], String(index)));
  return snap.exists() ? snap.data() : null;
}

/** Creates or edits a puzzle. [changes] are merged over what is stored. */
export function savePuzzle(gameId, index, changes, { isNew }) {
  const collection = GAMES[gameId].collection;
  const id = String(index);
  return writeWithLog(collection, [id], (before) => {
    const current = before[id];
    if (isNew && current) throw new Error(`${GAMES[gameId].name} ${GAMES[gameId].label(index)} already exists.`);
    if (!isNew && !current) throw new Error('That puzzle no longer exists.');
    return { [id]: { ...(current || {}), ...changes, index } };
  }, { action: isNew ? 'add' : 'edit' });
}

/** Swaps two puzzles' content (see swap.js) in one transaction. */
export function swapPuzzles(gameId, a, b, payload) {
  const collection = GAMES[gameId].collection;
  const [ia, ib] = [String(a), String(b)];
  return writeWithLog(collection, [ia, ib], (before) => {
    if (!before[ia] || !before[ib]) throw new Error('Both puzzles must exist.');
    const [na, nb] = payload(before[ia], before[ib]);
    return { [ia]: na, [ib]: nb };
  }, { action: 'swap' });
}

/**
 * Writes [before] back for every doc a logged change wrote. Results players
 * posted since (distribution) are kept: they stay on the doc, or for a swap
 * they move back with the word.
 */
export function restoreLogEntry(entry) {
  const ids = entry.ids.filter((id) => entry.after && id in entry.after);
  return writeWithLog(entry.collection, ids, (current) => {
    const out = {};
    for (const id of ids) {
      const was = entry.before?.[id] ?? null;
      if (!was) {
        out[id] = null;
        continue;
      }
      const dist = current[id]?.distribution ?? was.distribution;
      out[id] = dist === undefined ? { ...was } : { ...was, distribution: dist };
    }
    if (entry.action === 'swap' && ids.length === 2) {
      const [a, b] = ids;
      if (out[a] && out[b]) {
        const da = current[a]?.distribution;
        const db = current[b]?.distribution;
        if (db === undefined) delete out[a].distribution; else out[a].distribution = db;
        if (da === undefined) delete out[b].distribution; else out[b].distribution = da;
      }
    }
    return out;
  }, { action: 'restore', note: entry.id });
}

/**
 * Writes a planned Duo word change (duoSwap.js planDuoSwap) in one
 * transaction, logged as 'featured-swap' so the Log tab can restore it. Stops
 * if any of the days changed since the plan was made.
 */
export function applyDuoSwap(changes, docFor, note = '') {
  const ids = changes.map((c) => String(c.index));
  return writeWithLog(GAMES.duo.collection, ids, (before) => {
    const out = {};
    for (const c of changes) {
      const id = String(c.index);
      const stored = before[id];
      const now = Array.isArray(stored?.puzzles) ? stored.puzzles.join() : null;
      if (now !== (c.before ? c.before.puzzles.join() : null)) {
        throw new Error(`Duo ${GAMES.duo.label(c.index)} changed since this was planned. Reload and try again.`);
      }
      out[id] = docFor(c, stored);
    }
    return out;
  }, { action: 'featured-swap', note });
}

/** Adds Duo days that don't exist yet. [docs] is {id: data}. */
export async function importDuo(docs, onProgress) {
  const ids = Object.keys(docs);
  const collection = GAMES.duo.collection;
  let done = 0;
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    await writeWithLog(collection, chunk, (before) => {
      const out = {};
      for (const id of chunk) if (!before[id]) out[id] = docs[id];
      return out;
    }, { action: 'import' });
    done += chunk.length;
    onProgress?.(done, ids.length);
  }
}

/**
 * Zeroes the play counts on Duo days [indexes], 200 days per logged
 * transaction, so a player's result landing mid-reset is never lost silently:
 * the transaction retries over it. Not restorable from the Log tab.
 */
export async function zeroDuoCounts(indexes, onProgress) {
  const ids = indexes.map(String);
  let done = 0;
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    await writeWithLog(GAMES.duo.collection, chunk, (before) => {
      const out = {};
      for (const id of chunk) if (before[id]) out[id] = withZeroCounts(before[id]);
      return out;
    }, { action: 'reset-counts', note: `Zeroed Duo play counts on ${chunk.length} day${chunk.length === 1 ? '' : 's'}` });
    done += chunk.length;
    onProgress?.(done, ids.length);
  }
}

// ---- Community play counts --------------------------------------------------

export const CANAGRAMS_STATS = 'canagramsDailyStats';
export const CANOGGLE_STATS = 'canoggleDailyStats';

/**
 * The `n` on every doc of a game's community-stats collection, as Map<doc id,
 * n>: the players who finished that board on its day (archive plays aren't
 * counted). Canagrams docs are `{day}`, Canoggle's `{day}-{d|m}`. One read
 * per board anyone has finished, so about one a day (two for Canoggle).
 */
export async function loadPlayCounts(collection) {
  const { fs, db } = await sdk();
  const snap = await fs.getDocs(fs.collection(db, collection));
  const out = new Map();
  for (const d of snap.docs) {
    const n = Number(d.data().n);
    if (Number.isFinite(n)) out.set(d.id, n);
  }
  return out;
}

export const CANATILES_STATS = 'canatilesDailyStats';

/**
 * The docs [ids] of a community-stats collection, as Map<doc id, data>; a doc
 * that doesn't exist (nobody finished that puzzle) is left out. One read per
 * id, all at once.
 */
export async function loadStatsDocs(collection, ids) {
  const { fs, db } = await sdk();
  const snaps = await Promise.all(ids.map((id) => fs.getDoc(fs.doc(db, collection, id))));
  const out = new Map();
  snaps.forEach((s, i) => {
    if (s.exists()) out.set(ids[i], s.data());
  });
  return out;
}

// ---- Canagrams facts ----------------------------------------------------------

export const CANAGRAMS_FACTS = 'canagramsGameData';

/** Every Canagrams day doc, as Map<day, data>. At most one per shipped day. */
export async function loadCanagramsFacts() {
  const { fs, db } = await sdk();
  const snap = await fs.getDocs(fs.collection(db, CANAGRAMS_FACTS));
  const out = new Map();
  for (const d of snap.docs) {
    const day = Number(d.id);
    if (Number.isInteger(day)) out.set(day, d.data());
  }
  return out;
}

/**
 * Sets Canagrams [day]'s own fact ({fact, factUrls}), or removes it when
 * [segments] is null -- the doc goes too once nothing else is on it. Logged,
 * so the Log tab can restore it.
 */
export function saveCanagramsFact(day, segments) {
  const id = String(day);
  return writeWithLog(CANAGRAMS_FACTS, [id], (before) => {
    const { fact, factUrls, ...rest } = before[id] || {};
    if (segments) return { [id]: { ...rest, day, fact: segments.fact, factUrls: segments.factUrls } };
    if (!before[id]) return {};
    delete rest.day;
    return { [id]: Object.keys(rest).length ? { ...rest, day } : null };
  }, { action: segments ? 'edit' : 'clear', note: `Canagrams #${day} fact` });
}

// ---- Canoggle facts -----------------------------------------------------------

export const CANOGGLE_FACTS = 'canoggleGameData';

/** Canoggle's boards, by the key the game ships them under (PuzzleKind.key). */
export const CANOGGLE_BOARDS = { d: 'Daily', m: 'Mini' };

/** Every Canoggle day doc, as Map<day, data>. At most one per shipped day. */
export async function loadCanoggleFacts() {
  const { fs, db } = await sdk();
  const snap = await fs.getDocs(fs.collection(db, CANOGGLE_FACTS));
  const out = new Map();
  for (const d of snap.docs) {
    const day = Number(d.id);
    if (Number.isInteger(day)) out.set(day, d.data());
  }
  return out;
}

/**
 * Sets the own fact ({fact, factUrls}) of Canoggle [day]'s [board] ('d' or
 * 'm'), or removes it when [segments] is null -- the doc goes too once neither
 * board has one and nothing else is on it. Logged, so the Log tab can restore
 * it.
 */
export function saveCanoggleFact(day, board, segments) {
  if (!CANOGGLE_BOARDS[board]) throw new Error(`Unknown Canoggle board: ${board}`);
  const id = String(day);
  return writeWithLog(CANOGGLE_FACTS, [id], (before) => {
    const { facts, ...rest } = before[id] || {};
    const next = { ...(facts && typeof facts === 'object' ? facts : {}) };
    if (segments) next[board] = { fact: segments.fact, factUrls: segments.factUrls };
    else if (!next[board]) return {};
    else delete next[board];
    delete rest.day;
    if (Object.keys(next).length) return { [id]: { ...rest, day, facts: next } };
    return { [id]: Object.keys(rest).length ? { ...rest, day } : null };
  }, { action: segments ? 'edit' : 'clear', note: `Canoggle #${day} ${CANOGGLE_BOARDS[board]} fact` });
}

// ---- Facts that follow a swapped featured word (views/boardSwap.js) ---------

/**
 * Canoggle day doc [doc] with board [board]'s own fact set to [segments], or
 * removed when null -- shaped as saveCanoggleFact stores it. Null when the
 * doc would hold nothing.
 */
export function withCanoggleFact(doc, day, board, segments) {
  const { facts, ...rest } = doc || {};
  const next = { ...(facts && typeof facts === 'object' ? facts : {}) };
  if (segments) next[board] = { fact: segments.fact, factUrls: segments.factUrls };
  else delete next[board];
  delete rest.day;
  if (Object.keys(next).length) return { ...rest, day, facts: next };
  return Object.keys(rest).length ? { ...rest, day } : null;
}

/** The same for a Canagrams day doc, which has one fact (saveCanagramsFact). */
export function withCanagramsFact(doc, day, segments) {
  const { fact, factUrls, ...rest } = doc || {};
  delete rest.day;
  if (segments) return { ...rest, day, fact: segments.fact, factUrls: segments.factUrls };
  return Object.keys(rest).length ? { ...rest, day } : null;
}

// ---- Game versions ----------------------------------------------------------

/** {doc: version string, or null when the doc or its field is missing}. */
export async function loadGameVersions(docs) {
  const { fs, db } = await sdk();
  const out = {};
  await Promise.all(docs.map(async (id) => {
    const s = await fs.getDoc(fs.doc(db, 'gameVersions', id));
    const v = s.exists() ? s.data().version : null;
    out[id] = typeof v === 'string' && v ? v : null;
  }));
  return out;
}

/**
 * Sets gameVersions/<doc>.version for every change ({doc, from, to}) in one
 * logged transaction, so they all land together and Restore undoes them all.
 * Fails without writing if any doc no longer holds [from] (someone else
 * changed it since the page read it). Other fields on a doc are kept.
 */
export function publishGameVersions(changes) {
  const ids = changes.map((c) => c.doc);
  return writeWithLog('gameVersions', ids, (before) => {
    const out = {};
    for (const c of changes) {
      const now = typeof before[c.doc]?.version === 'string' && before[c.doc].version ? before[c.doc].version : null;
      if (now !== c.from) throw new Error(`gameVersions/${c.doc} changed to ${now ?? '(none)'} since this page read it. Reload and check again.`);
      out[c.doc] = { ...(before[c.doc] || {}), version: c.to };
    }
    return out;
  }, { action: 'versions', note: changes.map((c) => `${c.doc} ${c.from ?? '(none)'} → ${c.to}`).join(', ') });
}

// ---- Log ------------------------------------------------------------------

export async function loadLog(max = 50) {
  const { fs, db } = await sdk();
  const q = fs.query(fs.collection(db, 'adminLog'), fs.orderBy('at', 'desc'), fs.limit(max));
  const snap = await fs.getDocs(q);
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

// ---- Cleanup --------------------------------------------------------------

/** The server's clock, from the Date header of this page, in ms (or null). */
export async function serverNow() {
  try {
    const res = await fetch(`${location.pathname}?clock=${Date.now()}`, { method: 'HEAD', cache: 'no-store' });
    const ms = Date.parse(res.headers.get('date') || '');
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

/**
 * Pages through newUserData docs with at most 10 Canuckle games that haven't
 * been updated for at least 10 days. Needs the (gamesCount, lastUpdated)
 * index in firebase/firestore.indexes.json.
 */
export async function scanStale(nowMs, onPage, shouldStop) {
  const { fs, db } = await sdk();
  const base = [
    fs.collection(db, 'newUserData'),
    fs.where('gamesCount', '<=', MAX_GAMES),
    fs.where('lastUpdated', '<', queryCutoff(nowMs)),
    fs.orderBy('gamesCount'),
    fs.orderBy('lastUpdated'),
    fs.limit(500),
  ];
  let last = null;
  for (;;) {
    if (shouldStop?.()) return;
    const q = last ? fs.query(...base, fs.startAfter(last)) : fs.query(...base);
    const snap = await fs.getDocs(q);
    if (snap.empty) return;
    await onPage(snap.docs.map((d) => ({ id: d.id, data: d.data() })));
    last = snap.docs[snap.docs.length - 1];
    if (snap.size < 500) return;
  }
}

/**
 * The whole dry run: pages through the query, settles most accounts from
 * newUserData alone, and reads the other five docs plus the games
 * subcollections for the rest. onPage(verdicts, candidates, scanned) is
 * called after each page. Candidates carry the lastUpdated the delete must
 * still find, and every doc the scan read for them (the backup file).
 */
export async function findStaleAccounts(nowMs, { onPage, shouldStop } = {}) {
  const all = { verdicts: [], candidates: [], scanned: 0 };
  await scanStale(nowMs, async (page) => {
    const rows = page.map((d) => ({ id: d.id, user: d.data, v: quickVerdict(d.data, nowMs) }));
    await pool(rows.filter((r) => r.v.reason === 'check other games'), 8, async (r) => {
      const [docs, subGames] = await Promise.all([readAccount(r.id), hasSubcollectionGames(r.id)]);
      r.v = accountVerdict(docs, nowMs, subGames);
      r.user = docs.newUserData || r.user;
      r.docs = docs;
    });
    const verdicts = rows.map((r) => r.v);
    const candidates = rows.filter((r) => r.v.eligible)
      .map((r) => ({ id: r.id, total: r.v.total, idleDays: r.v.idleDays, lastUpdated: r.user.lastUpdated, docs: r.docs }));
    all.verdicts.push(...verdicts);
    all.candidates.push(...candidates);
    all.scanned += page.length;
    onPage?.(verdicts, candidates, page.length);
  }, shouldStop);
  return all;
}

/** Whether any of the ID's `games` subcollections has a doc. */
export async function hasSubcollectionGames(id) {
  const { fs, db } = await sdk();
  const found = await Promise.all(GAMES_SUBCOLLECTION_PARENTS.map(async (coll) => {
    const q = fs.query(fs.collection(db, coll, id, 'games'), fs.limit(1));
    return !(await fs.getDocs(q)).empty;
  }));
  return found.some(Boolean);
}

/** Every player doc for [id], keyed by collection (null when missing). */
export async function readAccount(id) {
  const { fs, db } = await sdk();
  const out = {};
  await Promise.all(PLAYER_COLLECTIONS.map(async (coll) => {
    const s = await fs.getDoc(fs.doc(db, coll, id));
    out[coll] = s.exists() ? s.data() : null;
  }));
  return out;
}

/**
 * Deletes the accounts the scan picked, as they were when it read them: each
 * one's docs (scan candidates carry them in `docs`) are deleted without being
 * read again, so a player who came back after the scan is deleted too. The
 * backup file holds every doc deleted here.
 *
 * Packed into batched writes of at most DELETE_BATCH_WRITES (Firestore
 * allows 500 per batch; one is the log entry), [parallel] batches at a time.
 * onBatch({deleted}) after each; shouldStop() is checked before each batch.
 */
export const DELETE_BATCH_WRITES = 499;

export function planDeleteBatches(accounts) {
  const batches = [];
  let current = { ids: [], refs: [] };
  for (const a of accounts) {
    const colls = PLAYER_COLLECTIONS.filter((c) => a.docs?.[c]);
    if (!colls.length) continue;
    if (current.refs.length + colls.length > DELETE_BATCH_WRITES) {
      batches.push(current);
      current = { ids: [], refs: [] };
    }
    current.ids.push(a.id);
    for (const c of colls) current.refs.push([c, a.id]);
  }
  if (current.ids.length) batches.push(current);
  return batches;
}

export async function deleteAllAccounts(accounts, { parallel = 4, onBatch, shouldStop } = {}) {
  const { fs, db } = await sdk();
  const email = await currentEmail();
  const deleted = [];
  await pool(planDeleteBatches(accounts), parallel, async (b) => {
    if (shouldStop?.()) return;
    const batch = fs.writeBatch(db);
    for (const [coll, id] of b.refs) batch.delete(fs.doc(db, coll, id));
    batch.set(fs.doc(fs.collection(db, 'adminLog')), {
      at: fs.serverTimestamp(),
      email,
      action: 'cleanup',
      note: `${b.ids.length} accounts deleted (${b.refs.length} docs)`,
      collection: 'newUserData',
      ids: b.ids,
      before: null,
      after: null,
    });
    await batch.commit();
    deleted.push(...b.ids);
    onBatch?.({ deleted: b.ids });
  });
  return { deleted };
}

// ---- Archive: idle Canuckle accounts (archive.js) ------------------------------

/**
 * The dry run: pages through newUserData docs not updated since the 9-month
 * cutoff (oldest first), reads their social docs 30 at a time, and decides
 * each (archiveVerdict). onPage(verdicts, candidates, scanned) after each
 * page. Candidates carry the lastUpdated the archive must still find, and
 * the doc as read (the optional backup file).
 */
export async function findArchivable(nowMs, { onPage, shouldStop } = {}) {
  const { fs, db } = await sdk();
  const base = [
    fs.collection(db, 'newUserData'),
    fs.where('lastUpdated', '<', archiveCutoff(nowMs)),
    fs.orderBy('lastUpdated'),
    fs.limit(500),
  ];
  let last = null;
  for (;;) {
    if (shouldStop?.()) return;
    const q = last ? fs.query(...base, fs.startAfter(last)) : fs.query(...base);
    const snap = await fs.getDocs(q);
    if (snap.empty) return;
    const rows = snap.docs.map((d) => ({ id: d.id, user: d.data() }));
    onPage?.(...(await decideArchive(rows, nowMs)), rows.length);
    last = snap.docs[snap.docs.length - 1];
    if (snap.size < 500) return;
  }
}

/** The test run's dry run: the QA seed accounts that exist, idle or not. */
export async function findSeedArchivable(nowMs) {
  const { fs, db } = await sdk();
  const rows = [];
  await pool(chunk(allSeedIds(), 30), 4, async (ids) => {
    const s = await fs.getDocs(fs.query(fs.collection(db, 'newUserData'), fs.where(fs.documentId(), 'in', ids)));
    for (const d of s.docs) rows.push({ id: d.id, user: d.data() });
  });
  rows.sort((a, b) => a.id.localeCompare(b.id));
  const [verdicts, candidates] = await decideArchive(rows, nowMs, { seedTest: true });
  return { verdicts, candidates, scanned: rows.length };
}

// Reads the social docs of the accounts still in the running (30 per query)
// and decides each: [verdicts, candidates].
async function decideArchive(rows, nowMs, opts) {
  const { fs, db } = await sdk();
  const need = rows.filter((r) => archiveVerdict(r.id, r.user, null, nowMs, opts).eligible).map((r) => r.id);
  const social = {};
  await pool(chunk(need, 30), 4, async (ids) => {
    for (const id of ids) social[id] = null;
    const s = await fs.getDocs(fs.query(fs.collection(db, 'social'), fs.where(fs.documentId(), 'in', ids)));
    for (const d of s.docs) social[d.id] = d.data();
  });
  const verdicts = rows.map((r) => ({ id: r.id, ...archiveVerdict(r.id, r.user, social[r.id], nowMs, opts) }));
  const candidates = rows.flatMap((r, i) => (verdicts[i].eligible
    ? [{ id: r.id, idleDays: verdicts[i].idleDays, lastUpdated: r.user.lastUpdated, user: r.user }] : []));
  return [verdicts, candidates];
}

/**
 * Moves each candidate's newUserData doc to archivedUserData, ARCHIVE_BATCH
 * accounts per transaction, [parallel] transactions at a time. Each account is
 * re-read in the transaction and skipped if the player came back since the
 * scan (archiveStep), so a newer save is never archived over or deleted.
 * Each transaction logs its ids ('archive'; the docs themselves are in the
 * archive). onBatch({archived, skipped}) after each.
 */
export async function archiveAccounts(candidates, { parallel = 4, onBatch, shouldStop } = {}) {
  if (!RESTORE_IN_PRODUCTION) refuseNonSeed(candidates.map((c) => c.id));
  const { fs, db } = await sdk();
  const email = await currentEmail();
  const out = { archived: [], skipped: {} };
  await pool(chunk(candidates, ARCHIVE_BATCH), parallel, async (group) => {
    if (shouldStop?.()) return;
    const nowMs = Date.now();
    const r = await fs.runTransaction(db, async (tx) => {
      const live = group.map((c) => fs.doc(db, 'newUserData', c.id));
      const arch = group.map((c) => fs.doc(db, ARCHIVE_COLLECTION, c.id));
      const snaps = await Promise.all([...live, ...arch].map((ref) => tx.get(ref)));
      const archived = [];
      const skipped = {};
      group.forEach((c, i) => {
        const l = snaps[i];
        const a = snaps[group.length + i];
        const step = archiveStep(c.lastUpdated, l.exists() ? l.data() : null, a.exists() ? a.data() : null);
        if (step !== 'archive') {
          skipped[c.id] = step;
          return;
        }
        tx.set(arch[i], archivedDoc(l.data(), nowMs));
        tx.delete(live[i]);
        archived.push(c.id);
      });
      if (archived.length) {
        tx.set(fs.doc(fs.collection(db, 'adminLog')), {
          at: fs.serverTimestamp(),
          email,
          action: 'archive',
          note: `${archived.length} accounts moved to ${ARCHIVE_COLLECTION}`,
          collection: 'newUserData',
          ids: archived,
          before: null,
          after: null,
        });
      }
      return { archived, skipped };
    });
    out.archived.push(...r.archived);
    Object.assign(out.skipped, r.skipped);
    onBatch?.(r);
  });
  return out;
}

// ---- Repair: accounts Canuckle can't save ------------------------------------

/**
 * Pages through every newUserData doc (or only those last updated before
 * [beforeMs]), 300 at a time. A full read of the collection: one read per
 * account.
 */
export async function scanAccounts({ beforeMs = null, onPage, shouldStop } = {}) {
  const { fs, db } = await sdk();
  const coll = fs.collection(db, 'newUserData');
  const base = beforeMs
    ? [coll, fs.where('lastUpdated', '<', beforeMs), fs.orderBy('lastUpdated'), fs.limit(300)]
    : [coll, fs.orderBy(fs.documentId()), fs.limit(300)];
  let last = null;
  for (;;) {
    if (shouldStop?.()) return;
    const q = last ? fs.query(...base, fs.startAfter(last)) : fs.query(...base);
    const snap = await fs.getDocs(q);
    if (snap.empty) return;
    await onPage(snap.docs.map((d) => ({ id: d.id, data: d.data() })));
    last = snap.docs[snap.docs.length - 1];
    if (snap.size < 300) return;
  }
}

/**
 * Find account tab: the newUserData docs whose [streakField] ('streak' or
 * 'plusStreak') is one of [values] (at most 30), 300 a page. One read per doc
 * found; the single-field index Firestore keeps by default serves it.
 */
export async function findByStreak(streakField, values, { onPage, shouldStop } = {}) {
  const { fs, db } = await sdk();
  const base = [fs.collection(db, 'newUserData'), fs.where(streakField, 'in', values), fs.orderBy(fs.documentId()), fs.limit(300)];
  return pageThrough(fs, base, { onPage, shouldStop });
}

/**
 * Find account tab's wider search: every newUserData doc saved at or after
 * [sinceMs], 300 a page. One read per doc: on a recent puzzle that's every
 * account played since.
 */
export async function scanUpdatedSince(sinceMs, { onPage, shouldStop } = {}) {
  const { fs, db } = await sdk();
  const base = [fs.collection(db, 'newUserData'), fs.where('lastUpdated', '>=', sinceMs), fs.orderBy('lastUpdated'), fs.limit(300)];
  return pageThrough(fs, base, { onPage, shouldStop });
}

async function pageThrough(fs, base, { onPage, shouldStop }) {
  let last = null;
  for (;;) {
    if (shouldStop?.()) return;
    const q = last ? fs.query(...base, fs.startAfter(last)) : fs.query(...base);
    const snap = await fs.getDocs(q);
    if (snap.empty) return;
    await onPage(snap.docs.map((d) => ({ id: d.id, data: d.data() })));
    last = snap.docs[snap.docs.length - 1];
    if (snap.size < 300) return;
  }
}

/**
 * Pages through every doc of a player [collection], 300 at a time, in ID
 * order. A full read: one read per doc.
 */
export async function scanCollection(collection, { onPage, shouldStop } = {}) {
  const { fs, db } = await sdk();
  const base = [fs.collection(db, collection), fs.orderBy(fs.documentId()), fs.limit(300)];
  let last = null;
  for (;;) {
    if (shouldStop?.()) return;
    const q = last ? fs.query(...base, fs.startAfter(last)) : fs.query(...base);
    const snap = await fs.getDocs(q);
    if (snap.empty) return;
    await onPage(snap.docs.map((d) => ({ id: d.id, data: d.data() })));
    last = snap.docs[snap.docs.length - 1];
    if (snap.size < 300) return;
  }
}

/**
 * Removes what Canuckle would strip (repair.js) from one account, re-read in
 * the transaction so a save that landed since the scan is never lost. Logs
 * the removed entries (not the whole doc, which can be large).
 * @returns {{repaired: boolean, removed: object|null}}
 */
export async function repairOneAccount(id) {
  const { fs, db } = await sdk();
  const email = await currentEmail();
  return fs.runTransaction(db, async (tx) => {
    const ref = fs.doc(db, 'newUserData', id);
    const snap = await tx.get(ref);
    if (!snap.exists()) return { repaired: false, removed: null };
    const { doc, removed } = repairAccount(snap.data());
    const count = removed.games.length + removed.plusGames.length + removed.duoGames.length;
    if (!count) return { repaired: false, removed: null };
    tx.set(ref, doc);
    tx.set(fs.doc(fs.collection(db, 'adminLog')), {
      at: fs.serverTimestamp(),
      email,
      action: 'repair',
      note: `Removed ${removed.games.length} blank Canuckle, ${removed.plusGames.length} blank Canuckle+ and ${removed.duoGames.length} unreadable Duo games`,
      collection: 'newUserData',
      ids: [id],
      removed,
      before: null,
      after: null,
    });
    return { repaired: true, removed };
  });
}

// ---- QA seed accounts (sandbox Seed tab) ----------------------------------------

/** Collections whose player docs keep finished puzzles in a `games` subcollection. */
const SEED_GAMES_PARENTS = ['canokuUserData', ...GAMES_SUBCOLLECTION_PARENTS];

function refuseNonSeed(ids) {
  const bad = ids.filter((id) => !isSeedId(id));
  if (bad.length) throw new Error(`Not a QA account: ${bad.join(', ')}`);
}

/** Seed data with its Timestamp placeholders made real. */
function withTimestamps(fs, v) {
  if (isTs(v)) return fs.Timestamp.fromMillis(v.__qaTs);
  if (Array.isArray(v)) return v.map((x) => withTimestamps(fs, x));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withTimestamps(fs, x)]));
  return v;
}

/**
 * Every doc path one QA account has: its player docs, everything in their
 * games/ subcollections, and Canoku 2.1.0's per-day board subcollections for
 * [canokuDays] (a client can't list subcollections, so the days are named).
 * Only L04 is seeded with those, so only L04 pays for reading them.
 */
async function seedAccountPaths(fs, db, id, canokuDays = []) {
  const paths = PLAYER_COLLECTIONS.map((c) => [c, id]);
  if (!id.endsWith('-L04')) canokuDays = [];
  const lists = await Promise.all([
    ...SEED_GAMES_PARENTS.map((c) => fs.getDocs(fs.collection(db, c, id, 'games'))
      .then((snap) => snap.docs.map((d) => [c, id, 'games', d.id]))),
    ...canokuDays.map((day) => fs.getDocs(fs.collection(db, 'canokuUserData', id, String(day)))
      .then((snap) => snap.docs.map((d) => ['canokuUserData', id, String(day), d.id]))),
  ]);
  return paths.concat(...lists);
}

/** Commits [ops] ({type: 'delete'|'set', path, data}) in batches of at most DELETE_BATCH_WRITES. */
async function commitOps(fs, db, ops) {
  for (let i = 0; i < ops.length; i += DELETE_BATCH_WRITES) {
    const batch = fs.writeBatch(db);
    for (const op of ops.slice(i, i + DELETE_BATCH_WRITES)) {
      const ref = fs.doc(db, ...op.path);
      if (op.type === 'delete') batch.delete(ref);
      else batch.set(ref, withTimestamps(fs, op.data));
    }
    await batch.commit();
  }
}

async function logSeed(fs, db, action, ids, note) {
  await fs.addDoc(fs.collection(db, 'adminLog'), {
    at: fs.serverTimestamp(), email: await currentEmail(), action, note, collection: 'newUserData', ids, before: null, after: null,
  });
}

/**
 * Replaces each QA account (accounts.js buildAccounts) with a fresh copy:
 * everything it holds now is deleted, including what testers played on it,
 * then its seed docs are written. Only QA IDs are ever touched.
 * onAccount(account) after each.
 */
export async function seedAccounts(accounts, { canokuDays = [], onAccount } = {}) {
  refuseNonSeed(accounts.map((a) => a.id));
  const { fs, db } = await sdk();
  await pool(accounts, 4, async (a) => {
    const old = await seedAccountPaths(fs, db, a.id, canokuDays);
    await commitOps(fs, db, old.map((path) => ({ type: 'delete', path })));
    await commitOps(fs, db, a.docs.map((d) => ({ type: 'set', path: d.path, data: d.data })));
    onAccount?.(a);
  });
  const ids = accounts.map((a) => a.id);
  await logSeed(fs, db, 'qa-seed', ids, `${ids.length} QA accounts seeded`);
}

/** Deletes every doc of the QA accounts [ids]. onAccount(id) after each. */
export async function deleteSeedAccounts(ids, { canokuDays = [], onAccount } = {}) {
  refuseNonSeed(ids);
  const { fs, db } = await sdk();
  let docs = 0;
  await pool(ids, 4, async (id) => {
    const paths = await seedAccountPaths(fs, db, id, canokuDays);
    docs += paths.length;
    await commitOps(fs, db, paths.map((path) => ({ type: 'delete', path })));
    onAccount?.(id);
  });
  await logSeed(fs, db, 'qa-delete', ids, `${ids.length} QA accounts deleted (up to ${docs} docs)`);
}

/** Which player collections hold a doc for each QA ID: Map<id, collection[]>. */
export async function seedStatus(ids) {
  refuseNonSeed(ids);
  const out = new Map();
  await pool(ids, 6, async (id) => {
    const docs = await readAccount(id);
    out.set(id, PLAYER_COLLECTIONS.filter((c) => docs[c]));
  });
  return out;
}
