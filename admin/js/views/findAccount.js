// Find account tab: find a player's lost Canuckle account from their streak
// and their share of one puzzle (the rules are in ../findAccount.js). Read
// only: it lists matching User IDs; the player then uses Settings → "Sync to
// another User ID" in Canuckle to get the account back.

import { h, clear, toast } from '../ui.js?v=202612031746';
import {
  FIND_GAMES, parseShare, parseRow, rowEmoji, puzzleIndex, streakValues, playedSinceMs, checkAccount, isNear, sortFound,
} from '../findAccount.js?v=202612031746';
import { findByStreak, scanUpdatedSince } from '../store.js?v=202612031746';
import { gameCount } from '../packedGames.js?v=202612031746';

const state = {
  share: '',
  gameId: 'canuckle',
  number: '',
  streak: '',
  extra: 7,
  rowsText: '',
  phase: 'idle', // idle | searching | done
  how: '', // 'streak' | 'wide': the last search run
  read: 0,
  played: 0,
  found: [], // {id, streak, maxStreak, games, lastUpdated, email, match}
  stop: false,
  error: '',
  query: null, // what the last search looked for
};

export function renderFindAccount(root, rerender) {
  const busy = state.phase === 'searching';

  const share = h('textarea', { rows: 9, placeholder: '🍁 Canuckle 1662 5/6\n\n⬜⬜⬜⬜🟨\n🟥🟥🟨🟥⬜\n…\n\n🔥 Streak: 32', disabled: busy });
  share.value = state.share;
  const fill = h('button', { class: 'btn', disabled: busy, onclick: () => {
    state.share = share.value;
    const p = parseShare(share.value);
    if (p.number == null && !p.rows.length && p.streak == null) {
      toast('No Canuckle share found in that text.', { error: true });
      return;
    }
    if (p.game) state.gameId = p.game;
    if (p.number != null) state.number = String(p.number);
    if (p.streak != null) state.streak = String(p.streak);
    if (p.rows.length) state.rowsText = p.rows.map(rowEmoji).join('\n');
    rerender();
  } }, 'Fill in from the share');

  const game = h('select', { disabled: busy, onchange: (e) => { state.gameId = e.target.value; } },
    Object.values(FIND_GAMES).map((g) => h('option', { value: g.id, selected: g.id === state.gameId }, g.name)));
  const number = h('input', { type: 'number', min: 1, value: state.number, style: 'width:7em', disabled: busy,
    oninput: (e) => { state.number = e.target.value; } });
  const streak = h('input', { type: 'number', min: 0, value: state.streak, style: 'width:6em', disabled: busy,
    oninput: (e) => { state.streak = e.target.value; } });
  const extra = h('input', { type: 'number', min: 0, max: 29, value: state.extra, style: 'width:4em', disabled: busy,
    oninput: (e) => { state.extra = Number(e.target.value) || 0; } });
  const rows = h('textarea', { rows: 6, class: 'mono', disabled: busy, placeholder: 'One row per guess: squares, or letters\nGGGGY\nRRYRG\nRRGRR\nRRGRR\nRRRRR',
    oninput: (e) => { state.rowsText = e.target.value; } });
  rows.value = state.rowsText;

  const intro = h('div', { class: 'card' },
    h('h3', {}, 'Find a lost account'),
    h('p', {}, 'For a player who lost their User ID (cleared cookies, a private window). Paste their share of one Canuckle or Canuckle+ puzzle, or type the puzzle, their streak and the coloured rows. Accounts are matched on the guesses saved for that puzzle, so the colours have to agree row for row.'),
    h('p', { class: 'small muted' }, 'Rows as letters: R or O right spot, Y or B (blue) in the word, G, W, K, X, . or - not in it. Read only: nothing is changed.'),
    h('label', { class: 'small' }, 'Share text'),
    share,
    h('div', { class: 'actions left' }, fill),
    h('div', { class: 'actions left' },
      h('label', { class: 'row small' }, 'Game ', game),
      h('label', { class: 'row small' }, 'Puzzle # ', number),
      h('label', { class: 'row small' }, 'Streak ', streak),
      h('label', { class: 'row small', title: 'The stored streak is the one at the account\'s last save, so it may be higher if they played on after sharing.' }, 'up to + ', extra)),
    h('label', { class: 'small' }, 'Rows (optional, but without them every account that played the puzzle matches)'),
    rows,
    h('div', { class: 'actions left' },
      h('button', { class: 'btn primary', disabled: busy, onclick: () => search(rerender, 'streak') }, 'Search by streak'),
      h('button', { class: 'btn', disabled: busy, onclick: () => search(rerender, 'wide'),
        title: 'Reads every account saved since the puzzle\'s day: a few thousand reads on a recent puzzle. For when the streak search finds nothing.' }, 'Search every account played since'),
      busy ? h('button', { class: 'btn', onclick: () => { state.stop = true; } }, 'Stop') : null),
    state.error ? h('p', { class: 'err' }, state.error) : null);

  clear(root, intro, results());
}

function readQuery() {
  const g = FIND_GAMES[state.gameId];
  const number = Number(state.number);
  if (!Number.isInteger(number) || number < 1) return { error: 'Type the puzzle number.' };
  const lines = state.rowsText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const rows = lines.map(parseRow);
  const bad = rows.findIndex((r) => r === null);
  if (bad >= 0) return { error: `Row ${bad + 1} ("${lines[bad]}") isn't 5 to 7 squares or letters.` };
  const len = state.gameId === 'canuckle' ? [5] : [6, 7];
  if (rows.some((r) => !len.includes(r.length))) return { error: `${g.name} rows are ${len.join(' or ')} squares.` };
  if (new Set(rows.map((r) => r.length)).size > 1) return { error: 'The rows aren\'t all the same length.' };
  const streakText = String(state.streak).trim();
  const streak = streakText === '' ? null : Number(streakText);
  if (streak != null && (!Number.isInteger(streak) || streak < 0)) return { error: 'The streak is a whole number.' };
  return { gameId: g.id, number, index: puzzleIndex(g.id, number), rows, streak };
}

async function search(rerender, how) {
  const q = readQuery();
  if (q.error) {
    state.error = q.error;
    rerender();
    return;
  }
  if (how === 'streak' && q.streak == null) {
    state.error = 'Type the streak, or search every account played since.';
    rerender();
    return;
  }
  Object.assign(state, { phase: 'searching', how, read: 0, played: 0, found: [], stop: false, error: '', query: q });
  rerender();
  const g = FIND_GAMES[q.gameId];
  const onPage = (page) => {
    for (const { id, data } of page) {
      const match = checkAccount(data, q);
      if (!match) continue;
      state.played++;
      if (!match.exact && !isNear(match, q.rows)) continue;
      state.found.push({
        id,
        streak: data[g.streakField],
        maxStreak: data[g.streakField === 'streak' ? 'maxStreak' : 'maxPlusStreak'],
        games: gameCount(data, g.field),
        lastUpdated: data.lastUpdated,
        email: typeof data.email === 'string' ? data.email.trim() : '',
        match,
      });
    }
    state.read += page.length;
    rerender();
  };
  try {
    if (how === 'streak') {
      await findByStreak(g.streakField, streakValues(q.streak, state.extra), { onPage, shouldStop: () => state.stop });
    } else {
      await scanUpdatedSince(playedSinceMs(q.gameId, q.index), { onPage, shouldStop: () => state.stop });
    }
  } catch (e) {
    state.error = `Search failed: ${e.message}`;
  }
  state.phase = 'done';
  rerender();
}

function results() {
  if (state.phase === 'idle' || !state.query) return null;
  const q = state.query;
  const g = FIND_GAMES[q.gameId];
  const sorted = sortFound(state.found, q.streak);
  const exact = sorted.filter((f) => f.match.exact).length;
  const where = state.how === 'streak'
    ? `with a ${g.name} streak of ${q.streak}${state.extra ? ` to ${q.streak + Math.min(state.extra, 29)}` : ''}`
    : `saved since ${new Date(playedSinceMs(q.gameId, q.index)).toLocaleDateString()}`;
  const summary = h('p', {},
    `Read ${state.read} accounts ${where}; ${state.played} played ${g.name} #${q.number}. `,
    h('b', {}, q.rows.length ? `${exact} match the rows exactly` : `${exact} found`),
    q.rows.length && sorted.length > exact ? `, ${sorted.length - exact} more are one row off.` : '.',
    state.phase === 'searching' ? ' Still searching…' : '');
  const hint = state.phase === 'done' && !exact
    ? h('p', { class: 'small muted' }, state.how === 'streak'
      ? 'Nothing exact. Try a wider streak range (the account may have played on), or "Search every account played since".'
      : 'Nothing exact. Check the rows against the screenshot, or the puzzle number (an archive share shows the archive puzzle\'s number).')
    : null;

  return h('div', { class: 'card' },
    h('h3', {}, 'Accounts'),
    summary,
    hint,
    sorted.length ? h('div', { class: 'table-wrap' },
      h('table', { class: 'grid compact' },
        h('thead', {}, h('tr', {}, ['User ID', 'Match', 'Board', 'Streak (best)', `${g.name} games`, 'Last saved', 'Email'].map((t) => h('th', {}, t)))),
        h('tbody', {}, sorted.slice(0, 200).map((f) => h('tr', {},
          h('td', {},
            h('div', { class: 'mono' }, f.id),
            h('button', { class: 'btn small', onclick: () => copy(f.id) }, 'Copy')),
          h('td', {}, f.match.exact
            ? h('span', { class: 'flag' }, q.rows.length ? 'exact' : 'played')
            : h('span', { class: 'flag err' }, `${f.match.rowsMatched} of ${q.rows.length} rows`),
          f.match.isFromArchive ? h('div', { class: 'small muted' }, 'from the archive') : null),
          h('td', {}, board(f.match)),
          h('td', { class: 'num' }, `${f.streak ?? '—'} (${f.maxStreak ?? '—'})`),
          h('td', { class: 'num' }, f.games),
          h('td', { class: 'nowrap' }, f.lastUpdated ? new Date(f.lastUpdated).toLocaleString() : '—'),
          h('td', {}, f.email || '')))))) : null,
    exact ? h('p', { class: 'small muted' }, 'To hand an account back: confirm a guess word or two with the player, then send them the User ID. In Canuckle they open Settings, choose "Sync to another User ID" and paste it.') : null);
}

function board(m) {
  return h('div', { class: 'mono', style: 'line-height:1.3;white-space:pre' },
    m.results.map((r, i) => `${rowEmoji(r)} ${m.guesses[i]}`).join('\n'),
    h('div', { class: 'small muted' }, `Answer ${m.answer}${m.startTimestamp ? ` · ${new Date(m.startTimestamp).toLocaleString()}` : ''}`));
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('User ID copied.');
  } catch {
    toast('Couldn\'t copy; select it instead.', { error: true });
  }
}
