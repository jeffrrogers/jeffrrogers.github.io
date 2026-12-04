// Find a lost account (Find account tab): a player who lost their User ID
// (cleared cookies, a private window) sends their streak and a share of one
// Canuckle or Canuckle+ puzzle. Pure functions here, unit-tested in
// admin/tests/run.mjs; the Firestore reads are in store.js.
//
// A share's coloured rows are standard Wordle scoring of each guess
// (canuckle_game.dart shareText), the same scoring packedGames.js keeps, so
// an account matches when that puzzle's saved guesses score to those rows.

import { gameObjects, score } from './packedGames.js?v=202612032155';
import { GAMES } from './dates.js?v=202612032155';

/** Canuckle and Canuckle+: their history field, streak field and puzzle numbering. */
export const FIND_GAMES = {
  canuckle: { id: 'canuckle', name: 'Canuckle', field: 'games', streakField: 'streak', offset: 0 },
  plus: { id: 'plus', name: 'Canuckle+', field: 'plusGames', streakField: 'plusStreak', offset: 60000 },
};

// Share squares: normal and high-contrast colours.
const SQUARES = {
  '\u{1f7e5}': 'c', // red: right letter, right spot
  '\u{1f7e7}': 'c', // orange (high contrast)
  '\u{1f7e8}': 'e', // yellow: in the word
  '\u{1f7e6}': 'e', // blue (high contrast)
  '\u{2b1c}': 'n', // white / grey: not in the word
  '\u{2b1b}': 'n', // black (high contrast)
};

// Typed rows: R or O right spot; Y or B (blue) in the word; G (grey), W, K, X, . or - not.
const LETTERS = { r: 'c', o: 'c', y: 'e', b: 'e', g: 'n', w: 'n', k: 'n', x: 'n', '.': 'n', '-': 'n' };

/** One line as a row of 'c' / 'e' / 'n', or null when it isn't a row. */
export function parseRow(line) {
  const chars = [...String(line).replace(/[\s\u{fe0f}]/gu, '')];
  if (chars.length < 5 || chars.length > 7) return null;
  const emoji = chars.map((ch) => SQUARES[ch]);
  if (emoji.every(Boolean)) return emoji.join('');
  const typed = chars.map((ch) => LETTERS[ch.toLowerCase()]);
  if (typed.every(Boolean)) return typed.join('');
  return null;
}

/**
 * What a pasted share (or just its rows) says: {game, number, streak, rows,
 * solved}. Fields the text doesn't give are null; rows is [] when none.
 */
export function parseShare(text) {
  const out = { game: null, number: null, streak: null, rows: [], solved: null };
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const head = /Canuckle(\+)?\s+(\d+)\s+([1-7X])\/[67]/i.exec(line);
    if (head && out.number == null) {
      out.game = head[1] || line.includes('\u{2795}') ? 'plus' : 'canuckle';
      out.number = Number(head[2]);
      out.solved = head[3].toUpperCase() !== 'X';
      continue;
    }
    const streak = /Streak:\s*(\d+)/i.exec(line);
    if (streak) {
      out.streak = Number(streak[1]);
      continue;
    }
    const row = parseRow(line);
    if (row) out.rows.push(row);
  }
  return out;
}

/** A row as share squares, in the normal colours. */
export function rowEmoji(row) {
  return [...row].map((r) => (r === 'c' ? '\u{1f7e5}' : r === 'e' ? '\u{1f7e8}' : '\u{2b1c}')).join('');
}

/** The stored index of puzzle [number] in [gameId] (Canuckle+ #N is 60000 + N). */
export const puzzleIndex = (gameId, number) => FIND_GAMES[gameId].offset + number;

/**
 * The streak values to look for: the one shared, and up to [extra] above it,
 * since the account may have played on after the share (the stored streak is
 * the one at its last save). Firestore's `in` takes at most 30.
 */
export function streakValues(streak, extra = 7) {
  const n = Math.max(0, Math.floor(streak));
  const more = Math.min(Math.max(0, Math.floor(extra)), 29);
  return Array.from({ length: more + 1 }, (_, i) => n + i);
}

/**
 * Local midnight a day before puzzle [index]'s first day: every account that
 * played it was saved after this, in any time zone.
 */
export function playedSinceMs(gameId, index) {
  const ed = GAMES[gameId].edForIndex(index) - 1;
  const d = new Date(ed * 86400000);
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()).getTime();
}

/**
 * How one account's game of puzzle [index] compares with the shared [rows]:
 * null when the account didn't play it, else {answer, guesses, results,
 * rowsMatched, exact, isFromArchive, startTimestamp}. With no rows, every
 * account that played it is "exact".
 */
export function checkAccount(doc, { gameId, index, rows = [] }) {
  const { field } = FIND_GAMES[gameId];
  let best = null;
  for (const g of gameObjects(doc, field)) {
    if (!g || g.index !== index || typeof g.answer !== 'string') continue;
    const guesses = Array.isArray(g.userGuesses) ? g.userGuesses.filter((x) => typeof x === 'string') : [];
    const results = guesses.map((x) => score(x, g.answer));
    const rowsMatched = results.filter((r, i) => r === rows[i]).length;
    const exact = rows.length === 0 || (results.length === rows.length && rowsMatched === rows.length);
    const c = {
      answer: g.answer.toUpperCase(),
      guesses: guesses.map((x) => x.toUpperCase()),
      results,
      rowsMatched,
      exact,
      isFromArchive: g.isFromArchive === true,
      startTimestamp: typeof g.startTimestamp === 'number' ? g.startTimestamp : null,
    };
    if (!best || rank(c, rows) > rank(best, rows)) best = c;
  }
  return best;
}

function rank(c, rows) {
  return (c.exact ? 1000 : 0) + c.rowsMatched * 10 + (c.results.length === rows.length ? 1 : 0);
}

/**
 * Whether a near match is worth showing: same number of guesses and at most
 * one row different (a misread square), when there are rows to compare.
 */
export function isNear(c, rows) {
  return !c.exact && rows.length > 0 && c.results.length === rows.length && c.rowsMatched >= rows.length - 1;
}

/** Sorts found accounts: exact first, then rows matched, then streak nearest the shared one. */
export function sortFound(found, streak) {
  const dist = (f) => (streak == null || !Number.isFinite(f.streak) ? 1e9 : Math.abs(f.streak - streak));
  return [...found].sort((a, b) => Number(b.match.exact) - Number(a.match.exact)
    || b.match.rowsMatched - a.match.rowsMatched
    || dist(a) - dist(b)
    || (b.lastUpdated || 0) - (a.lastUpdated || 0));
}
