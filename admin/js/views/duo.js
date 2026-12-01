// Canuckle Duo tab: the day table, the day editor (two Canuckle puzzles, an
// optional "Linked by" / "Theme" badge, optional Duo versions of their fun
// facts and an optional poll for the day) and importing a schedule JSON
// (canuckleSourceCode/tool/duo_schedule_year1.json).

import { h, clear, modal, toast, issues, availabilityGate, sortHead } from '../ui.js?v=202612011426';
import { nextSort, sortRows } from '../sort.js?v=202612011426';
import { segmentsToText, textToSegments, sameFact, duoFactOf, duoFactsToSave } from '../facts.js?v=202612011426';
import { GAMES, longDate, todayIndex, isAvailable, puzzlesAfterToday, nextIndex } from '../dates.js?v=202612011426';
import { validateDuo } from '../validate.js?v=202612011426';
import { savePuzzle, importDuo, applyDuoSwap, zeroDuoCounts } from '../store.js?v=202612011426';
import { planDuoSwap, duoDocFor, plannedUses, withEditorFields, duoPlays, daysWithPlays } from '../duoSwap.js?v=202612011426';
import { ctx, loadGame, duoUses, maxIndex, availabilityMessages } from '../context.js?v=202612011426';
import { factCard, badgeChip, miniSwitch, previewFrame, pollBlock } from '../preview.js?v=202612011426';
import { pollEditor } from '../pollEditor.js?v=202612011426';

const PAGE = 150;
// sort: a clicked column ({key, dir}, sort.js), or null for newest first
const st = { q: '', filter: 'all', shown: PAGE, refocus: false, sort: null };
const g = GAMES.duo;

function answerOf(i) {
  return ctx.puzzles.canuckle.get(i)?.answer || '';
}

function duoProblems(d, uses) {
  return validateDuo({ index: d.index, docId: d.docId, puzzles: d.puzzles, badge: d.badge, facts: d.facts },
    { canuckle: ctx.puzzles.canuckle, duoUses: uses });
}

// The words on day [d] that show a Duo version of their fact
function ownFacts(d) {
  return d.puzzles.filter((i) => duoFactOf(d, i));
}

// Canuckle #[i]'s fact as editor text
function canuckleFactText(i) {
  const p = ctx.puzzles.canuckle.get(i);
  return p ? segmentsToText(p.fact, p.factUrls) : '';
}

export function renderDuo(root, rerender) {
  const uses = duoUses();
  const today = todayIndex('duo');
  const max = maxIndex('duo');
  const all = [...ctx.puzzles.duo.values()].sort((a, b) => b.index - a.index);
  const q = st.q.trim().toLowerCase();
  const rows = all.filter((d) => {
    if (st.filter === 'future' && isAvailable('duo', d.index)) return false;
    if (st.filter === 'available' && !isAvailable('duo', d.index)) return false;
    if (st.filter === 'flagged') {
      const r = duoProblems(d, uses);
      if (!r.errors.length && !r.warnings.length) return false;
    }
    if (st.filter === 'nobadge' && d.badge) return false;
    if (st.filter === 'duofact' && !ownFacts(d).length) return false;
    if (st.filter === 'poll' && !d.data?.poll) return false;
    if (!q) return true;
    return String(d.index) === q
      || g.label(d.index).toLowerCase() === q
      || d.puzzles.some((i) => String(i) === q || answerOf(i).toLowerCase().includes(q))
      || longDate(d.ed).toLowerCase().includes(q)
      || String(d.badge?.label || '').toLowerCase().includes(q);
  });
  const ahead = max == null ? null : puzzlesAfterToday('duo', max);
  const plays = (d) => duoPlays(d.data);
  const problems = new Map(rows.map((d) => [d.index, duoProblems(d, uses)]));
  const sorted = sortRows(rows, (d, key) => {
    switch (key) {
      case 'index':
      case 'date': return d.index;
      case 'words': return d.puzzles.map((i) => answerOf(i) || '?').join(' + ');
      case 'badge': return d.badge ? `${d.badge.type === 'linked' ? 'Linked by' : 'Theme'}: ${d.badge.label}` : '';
      case 'plays': return plays(d);
      case 'flags': {
        // Errors outrank warnings; Duo facts count a little
        const r = problems.get(d.index);
        return r.errors.length * 100 + r.warnings.length * 10 + ownFacts(d).length;
      }
      default: return null;
    }
  }, st.sort);

  const search = h('input', {
    type: 'search', placeholder: 'Search answer, #, date or badge', value: st.q,
    oninput: (e) => { st.q = e.target.value; st.shown = PAGE; st.refocus = true; rerender(); },
  });
  clear(root,
    h('div', { class: `banner${ahead != null && ahead < 30 ? ' warn' : ''}` },
      ahead == null ? 'No Duo days yet. Import the schedule to start.'
        : ahead < 0 ? `Out of Duo days: the last one was ${longDate(g.edForIndex(max))}.`
          : `${ahead} day${ahead === 1 ? '' : 's'} of Duo after today (last: ${g.label(max)}, ${longDate(g.edForIndex(max))}).`,
      ' Today is ', h('b', {}, g.label(today)), '.'),
    h('div', { class: 'toolbar' },
      search,
      h('select', { onchange: (e) => { st.filter = e.target.value; st.shown = PAGE; rerender(); } },
        [['all', 'All'], ['future', 'Future only'], ['available', 'Available to players'], ['flagged', 'Flagged'], ['nobadge', 'No badge'], ['duofact', 'Has a Duo fact'], ['poll', 'With a poll']]
          .map(([v, l]) => h('option', { value: v, selected: st.filter === v }, l))),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn', onclick: () => openZeroCounts(rerender) }, 'Zero play counts…'),
      h('button', { class: 'btn', onclick: () => openImport(rerender) }, 'Import schedule…'),
      h('button', { class: 'btn primary', onclick: () => openDuoEditor(null, rerender) }, `Add ${g.label(nextIndex('duo', max))}`)),
    h('p', { class: 'muted small' }, `${rows.length} of ${all.length} days`,
      st.sort ? [' · ', h('a', { href: '#duo', onclick: (e) => { e.preventDefault(); st.sort = null; rerender(); } }, 'Newest first')] : null),
    h('div', { class: 'table-wrap' },
      h('table', { class: 'grid' },
        sortHead([
          { label: '#', key: 'index' }, { label: 'Date', key: 'date' }, { label: 'Words', key: 'words' },
          { label: 'Badge', key: 'badge' }, { label: 'Plays', key: 'plays' }, { label: 'Flags', key: 'flags' },
        ], st.sort, (key) => { st.sort = nextSort(st.sort, key); st.shown = PAGE; rerender(); }),
        h('tbody', {}, sorted.slice(0, st.shown).map((d) => {
          const r = problems.get(d.index);
          const own = ownFacts(d);
          return h('tr', {
            class: [d.index === today ? 'today' : '', isAvailable('duo', d.index) ? '' : 'future'].join(' '),
            tabIndex: 0,
            onclick: () => openDuoEditor(d.index, rerender),
            onkeydown: (e) => { if (e.key === 'Enter') openDuoEditor(d.index, rerender); },
          },
          h('td', { class: 'num' }, g.label(d.index)),
          h('td', { class: 'nowrap' }, longDate(d.ed), d.index === today ? h('span', { class: 'pill' }, 'Today') : null),
          h('td', { class: 'answer' }, d.puzzles.map((i) => `${answerOf(i) || '?'} (#${i})`).join(' + ') || '—'),
          h('td', {}, d.badge ? `${d.badge.type === 'linked' ? 'Linked by' : 'Theme'}: ${d.badge.label}` : ''),
          h('td', { class: 'num' }, plays(d) || ''),
          h('td', {},
            d.data?.poll ? h('span', { class: 'pill' }, 'Poll') : null,
            own.length ? h('span', { class: 'pill', title: own.map((i) => `${answerOf(i) || '?'} (#${i})`).join(', ') }, own.length > 1 ? '2 Duo facts' : 'Duo fact') : null,
            r.errors.map((e) => h('span', { class: 'flag err' }, e)), r.warnings.length ? h('span', { class: 'flag' }, `${r.warnings.length} warning${r.warnings.length > 1 ? 's' : ''}`) : null));
        })))),
    rows.length > st.shown
      ? h('button', { class: 'btn more', onclick: () => { st.shown += PAGE; rerender(); } }, `Show ${Math.min(PAGE, rows.length - st.shown)} more`)
      : null);
  if (st.refocus) {
    st.refocus = false;
    search.focus();
    search.setSelectionRange(search.value.length, search.value.length);
  }
}

// An index box with the answer echoed beside it, plus answer search.
function puzzlePicker(label, initial, onChange) {
  const input = h('input', { type: 'number', value: initial ?? '', placeholder: 'Canuckle #' });
  const echo = h('span', { class: 'answer' });
  const find = h('input', { type: 'search', placeholder: 'or find by answer' });
  const hits = h('div', { class: 'hits' });
  const paint = () => {
    const i = Number(input.value);
    echo.textContent = input.value ? (answerOf(i) || 'not found') : '';
  };
  input.addEventListener('input', () => { paint(); onChange(); });
  find.addEventListener('input', () => {
    const q = find.value.trim().toUpperCase();
    clear(hits);
    if (q.length < 2) return;
    const found = [...ctx.puzzles.canuckle.values()].filter((p) => p.answer.startsWith(q)).slice(0, 8);
    hits.append(...found.map((p) => h('button', {
      type: 'button', class: 'hit',
      onclick: () => { input.value = p.index; find.value = ''; clear(hits); paint(); onChange(); },
    }, `${p.answer} #${p.index}`)));
    if (!found.length) hits.append(h('span', { class: 'muted small' }, 'No match'));
  });
  paint();
  return {
    el: h('div', { class: 'picker' }, h('label', { class: 'field' }, h('span', {}, label), h('div', { class: 'row' }, input, echo)), find, hits),
    value: () => (input.value === '' ? null : Number(input.value)),
  };
}

/**
 * Adds a day, or edits one. Changing an existing day's words swaps them: each
 * word taken off moves to the day its replacement came from (or a new day at
 * the end; see duoSwap.js), so no word is lost or used twice. The other days
 * that touches are listed before saving, and saved with it in one write.
 */
export async function openDuoEditor(index, rerender) {
  const isNew = index == null;
  const target = isNew ? nextIndex('duo', maxIndex('duo')) : index;
  const existing = ctx.puzzles.duo.get(target);

  const saved = await modal(`${isNew ? 'Add' : 'Edit'} Canuckle Duo ${g.label(target)} · ${longDate(g.edForIndex(target))}`, (close) => {
    const problems = h('div');
    const swapBox = h('div');
    const gateSlot = h('div');
    // The swap a word change makes, or null. A fixed seed per dialog, so the
    // fresh word for a new day doesn't jump about as you type.
    let plan = null;
    const seed = Math.random();
    const rng = () => seed;
    const save = h('button', { class: 'btn primary' }, isNew ? 'Add day' : 'Save');
    const a = puzzlePicker('First word', existing?.puzzles[0], () => update());
    const b = puzzlePicker('Second word', existing?.puzzles[1], () => update());
    const type = h('select', {},
      [['', 'No badge'], ['linked', 'Linked by (hidden until the end)'], ['theme', 'Theme (shown all day)']]
        .map(([v, l]) => h('option', { value: v, selected: (existing?.badge?.type || '') === v }, l)));
    const label = h('input', { value: existing?.badge?.label || '', placeholder: 'e.g. Sugar shack', maxLength: 60 });
    type.addEventListener('change', () => update());
    label.addEventListener('input', () => update());

    const badge = () => (type.value ? { type: type.value, label: label.value.trim() } : null);

    // One fact box per word: starts with the day's Duo version if it has one,
    // else the Canuckle fact. Saving keeps only the ones edited away from
    // Canuckle's, so an untouched box costs nothing
    const factBoxes = [a, b].map((picker) => {
      const box = {
        picker,
        puzzle: undefined,
        area: h('textarea', { rows: 4, spellcheck: true }),
        title: h('span'),
        status: h('span', { class: 'muted small' }),
        reset: h('button', { type: 'button', class: 'btn small' }, 'Reset to Canuckle fact'),
      };
      box.area.addEventListener('input', () => update());
      box.reset.addEventListener('click', () => { box.area.value = canuckleFactText(box.puzzle); update(); });
      box.el = h('div', { class: 'field' }, box.title, box.area, h('div', { class: 'row' }, box.status, box.reset));
      return box;
    });
    const edited = () => factBoxes.map((box) => textToSegments(box.area.value));
    // The day's poll (pollEditor.js): one per day, kept by the Duo index
    const pe = pollEditor('duo', target, existing?.data, () => update());
    // Reloads a box whose word was changed, and says whether it differs
    function syncFacts() {
      for (const box of factBoxes) {
        const i = box.picker.value();
        const p = ctx.puzzles.canuckle.get(i);
        if (i !== box.puzzle) {
          box.puzzle = i;
          // A word swapped in brings its Duo fact from the day it left
          const own = (existing && duoFactOf(existing, i)) || duoFactOf(plan?.changes.find((c) => c.index === target)?.after, i);
          box.area.value = own ? segmentsToText(own.fact, own.factUrls) : canuckleFactText(i);
          box.title.textContent = p ? `Fun fact: ${p.answer} (#${i})` : 'Fun fact: pick a word';
        }
        box.area.disabled = !p;
        const differs = !!p && !!box.area.value.trim()
          && !sameFact(textToSegments(box.area.value), { fact: p.fact, factUrls: p.factUrls });
        box.status.textContent = !p ? '' : differs ? 'Duo version, differs from Canuckle'
          : box.area.value.trim() ? 'Using the Canuckle fact' : 'Empty, so the Canuckle fact shows';
        box.reset.disabled = !differs;
      }
    }

    let shown = 0;
    const pv = previewFrame(() => {
      const ps = [a.value(), b.value()];
      const answers = ps.map((i) => answerOf(i));
      const chip = badge();
      const own = edited();
      const facts = ps.map((i, n) => {
        const p = ctx.puzzles.canuckle.get(i);
        const f = own[n].fact.join('').trim() ? own[n] : { fact: p?.fact || [], factUrls: p?.factUrls || [] };
        return { answer: answers[n], ...f };
      });
      const sel = facts[shown] ? shown : 0;
      return h('div', { class: 'pv-stack' },
        chip && chip.label ? [
          h('div', { class: 'pv-caption' }, 'Badge while playing'), badgeChip(chip, false),
          h('div', { class: 'pv-caption' }, 'Badge after the game'), badgeChip(chip, true),
        ] : h('div', { class: 'pv-caption' }, 'No badge on this day'),
        h('div', { class: 'pv-caption' }, 'Fun fact after the game'),
        factCard({
          kind: 'duo', ...facts[sel],
          trailing: miniSwitch(answers.map((x) => x || '?'), sel, (i) => { shown = i; pv.refresh(); }),
          footer: pollBlock(pe.current()),
        }));
    });

    let gate = { el: null, ok: () => true };
    const factsToSave = () => duoFactsToSave([a.value(), b.value()], edited(), ctx.puzzles.canuckle);
    // Whether the day's words (not just their order) differ from what's stored
    const wordsChanged = () => {
      const next = [a.value(), b.value()];
      return !isNew && !!existing && next.every(Number.isInteger)
        && [...next].sort().join() !== [...existing.puzzles].sort().join();
    };
    function update() {
      plan = wordsChanged() ? planDuoSwap(ctx.puzzles.duo, ctx.puzzles.canuckle, target, [a.value(), b.value()], { rng }) : null;
      syncFacts();
      const d = { index: target, docId: String(target), puzzles: [a.value(), b.value()], badge: badge(), facts: factsToSave() };
      const r = validateDuo(d, { canuckle: ctx.puzzles.canuckle, duoUses: plan ? plannedUses(ctx.puzzles.duo, plan.changes) : duoUses() });
      const others = plan ? plan.changes.filter((c) => c.index !== target) : [];
      clear(swapBox, others.length ? [
        h('p', { class: 'small' }, h('b', {}, 'Saving also changes:'), ' each word taken off moves to the day its replacement came from, so none is lost or used twice.'),
        swapTable(others)] : null);
      const pc = pe.check();
      const all = {
        errors: [...(plan?.errors || []), ...r.errors, ...pc.errors],
        warnings: [...(plan?.warnings || []), ...r.warnings, ...pc.warnings],
      };
      clear(problems, issues({ errors: [...new Set(all.errors)], warnings: [...new Set(all.warnings)] }));
      save.disabled = all.errors.length > 0 || !gate.ok() || pe.loading();
      pv.refresh();
    }
    gate = availabilityGate(availabilityMessages('duo', [target]), () => update());
    if (gate.el) gateSlot.append(gate.el);

    save.addEventListener('click', async () => {
      const changes = { puzzles: [a.value(), b.value()] };
      const bd = badge();
      changes.badge = bd && bd.label ? bd : null;
      // Undefined when no word has a Duo version, which drops the field
      changes.facts = factsToSave();
      changes.poll = pe.toSave();
      if (isNew) changes.distribution = Object.fromEntries(g.distKeys.map((k) => [k, 0]));
      save.disabled = true;
      try {
        if (plan) {
          const swap = withEditorFields(plan.changes, target, changes.badge, changes.facts, changes.poll);
          await applyDuoSwap(swap, duoDocFor, `Duo ${g.label(target)}: ${wordsOf(existing)} → ${wordsOf(swap.find((c) => c.index === target)?.after)}`);
          close(swap.length);
          return;
        }
        await savePuzzle('duo', target, changes, { isNew });
        close(true);
      } catch (e) {
        toast(`Not saved: ${e.message}`, { error: true });
        update();
      }
    });

    update();
    return h('div', { class: 'editor' },
      h('div', { class: 'editor-form' },
        h('div', { class: 'pickers' }, a.el, b.el),
        h('label', { class: 'field' }, h('span', {}, 'Badge'), type),
        h('label', { class: 'field' }, h('span', {}, 'Badge label'), label),
        h('p', { class: 'muted small' },
          'Each word shows its Canuckle fun fact. Edit one to give this day its own version, e.g. when the fact mentions the day it first ran. Links are written [link text](https://…).'),
        factBoxes.map((box) => box.el),
        h('div', { class: 'field' }, h('span', {}, 'Poll'), pe.el),
        swapBox,
        problems,
        gateSlot,
        h('div', { class: 'actions' },
          h('span', { class: 'spacer' }),
          h('button', { class: 'btn', onclick: () => close(false) }, 'Cancel'), save)),
      pv.el);
  }, { wide: true });

  if (saved) {
    toast(typeof saved === 'number' && saved > 1
      ? `Duo ${g.label(target)} saved, and ${saved - 1} other day${saved === 2 ? '' : 's'} swapped.`
      : `Duo ${g.label(target)} saved.`);
    await loadGame('duo');
    rerender();
  }
}

// One planned day as "WORD (#i) + WORD (#j)"
function wordsOf(d) {
  return d ? d.puzzles.map((i) => `${answerOf(i) || '?'} (#${i})`).join(' + ') : '(new day)';
}

// The days a swap changes, before and after
function swapTable(changes) {
  return h('div', { class: 'table-wrap' },
    h('table', { class: 'grid' },
      h('thead', {}, h('tr', {}, ['Day', 'Date', 'Before', 'After', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, changes.map((c) => h('tr', {},
        h('td', { class: 'num' }, g.label(c.index)),
        h('td', { class: 'nowrap' }, longDate(g.edForIndex(c.index))),
        h('td', { class: 'answer' }, wordsOf(c.before)),
        h('td', { class: 'answer' }, wordsOf(c.after)),
        h('td', { class: 'small muted' }, c.why))))));
}

/** Reads a schedule file into {id: data}, keeping only the fields the game reads. */
export function parseSchedule(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('Expected an object keyed by index.');
  const out = {};
  for (const [id, v] of Object.entries(json)) {
    const index = Number(id);
    if (!Number.isInteger(index) || index < g.firstIndex) throw new Error(`Bad index ${id}.`);
    if (!Array.isArray(v?.puzzles) || v.puzzles.length !== 2 || !v.puzzles.every(Number.isInteger)) {
      throw new Error(`Day ${id} needs two puzzle indexes.`);
    }
    const doc = {
      index,
      puzzles: v.puzzles,
      distribution: Object.fromEntries(g.distKeys.map((k) => [k, Number(v.distribution?.[k]) || 0])),
    };
    if (v.badge && (v.badge.type === 'linked' || v.badge.type === 'theme') && v.badge.label) {
      doc.badge = { type: v.badge.type, label: String(v.badge.label) };
    }
    out[id] = doc;
  }
  return out;
}

// Sets every day's play counts back to zero: sandbox play shares the live
// Firestore, so the testers' results are wiped before launch.
async function openZeroCounts(rerender) {
  const indexes = daysWithPlays(ctx.puzzles.duo);
  if (!indexes.length) {
    toast('No Duo day has any plays counted.');
    return;
  }
  const total = indexes.reduce((n, i) => n + duoPlays(ctx.puzzles.duo.get(i).data), 0);
  const open = indexes.filter((i) => isAvailable('duo', i));
  const phrase = 'ZERO DUO';
  const zeroed = await modal('Zero the Duo play counts?', (close) => {
    const input = h('input', { placeholder: phrase, autocomplete: 'off' });
    const go = h('button', { class: 'btn danger', disabled: true }, `Zero ${indexes.length} day${indexes.length === 1 ? '' : 's'}`);
    const progress = h('p', { class: 'small' });
    input.addEventListener('input', () => { go.disabled = input.value.trim() !== phrase; });
    go.addEventListener('click', async () => {
      go.disabled = true;
      input.disabled = true;
      try {
        await zeroDuoCounts(indexes, (done, n) => { progress.textContent = `Zeroed ${done} of ${n}…`; });
        close(indexes.length);
      } catch (e) {
        toast(`Stopped: ${e.message}`, { error: true });
        input.disabled = false;
        go.disabled = input.value.trim() !== phrase;
      }
    });
    return h('div', {},
      h('p', {}, `${total} finished game${total === 1 ? '' : 's'} are counted across ${indexes.length} day${indexes.length === 1 ? '' : 's'} (${g.label(indexes[0])}`,
        indexes.length > 1 ? ` to ${g.label(indexes[indexes.length - 1])}` : '',
        '). This sets every count on those days to zero, so the guess distribution players see after a game starts fresh. Words, badges and facts are untouched.'),
      open.length ? h('p', { class: 'warn' }, `${open.length} of these days are already open to players, so any real results on them go too. It can't be undone from the Log tab.`)
        : h('p', { class: 'muted small' }, 'It can\'t be undone from the Log tab.'),
      h('p', {}, `Type ${phrase} to confirm.`),
      progress,
      h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: () => close(false) }, 'Cancel'), input, go));
  });
  if (zeroed) {
    toast(`Zeroed the play counts on ${zeroed} Duo day${zeroed === 1 ? '' : 's'}.`);
    await loadGame('duo');
    rerender();
  }
}

async function openImport(rerender) {
  const imported = await modal('Import a Duo schedule', (close) => {
    const file = h('input', { type: 'file', accept: '.json,application/json' });
    const report = h('div');
    const go = h('button', { class: 'btn primary', disabled: true }, 'Import new days');
    let toWrite = {};

    file.addEventListener('change', async () => {
      clear(report);
      go.disabled = true;
      try {
        const docs = parseSchedule(JSON.parse(await file.files[0].text()));
        const uses = new Map();
        for (const d of Object.values(docs)) for (const i of d.puzzles) uses.set(i, [...(uses.get(i) || []), d.index]);
        const fresh = {};
        let same = 0;
        const differ = [];
        const errors = [];
        for (const [id, d] of Object.entries(docs)) {
          const cur = ctx.puzzles.duo.get(Number(id));
          if (!cur) fresh[id] = d;
          else if (cur.puzzles.join() === d.puzzles.join()) same++;
          else differ.push(id);
          const r = validateDuo({ index: d.index, docId: id, puzzles: d.puzzles, badge: d.badge || null },
            { canuckle: ctx.puzzles.canuckle });
          if (r.errors.length) errors.push(`${g.label(d.index)}: ${r.errors.join(' ')}`);
        }
        const freshAvailable = Object.keys(fresh).filter((id) => isAvailable('duo', Number(id)));
        toWrite = fresh;
        report.append(
          h('ul', {},
            h('li', {}, `${Object.keys(fresh).length} new days will be added.`),
            h('li', {}, `${same} already exist with the same words (left alone).`),
            h('li', {}, `${differ.length} already exist with different words (left alone${differ.length ? `: ${differ.slice(0, 10).map((i) => g.label(Number(i))).join(', ')}${differ.length > 10 ? '…' : ''}` : ''}).`),
            freshAvailable.length ? h('li', { class: 'warn' }, `${freshAvailable.length} of the new days are already available to players.`) : null),
          errors.length ? issues({ errors: errors.slice(0, 20).concat(errors.length > 20 ? [`…and ${errors.length - 20} more`] : []) }) : null);
        go.disabled = errors.length > 0 || Object.keys(fresh).length === 0;
      } catch (e) {
        report.append(issues({ errors: [`Couldn't read that file: ${e.message}`] }));
      }
    });

    go.addEventListener('click', async () => {
      go.disabled = true;
      file.disabled = true;
      const progress = h('p', { class: 'small' });
      report.append(progress);
      try {
        await importDuo(toWrite, (done, total) => { progress.textContent = `Written ${done} of ${total}…`; });
        close(Object.keys(toWrite).length);
      } catch (e) {
        toast(`Import stopped: ${e.message}`, { error: true });
        go.disabled = false;
      }
    });

    return h('div', {},
      h('p', {}, 'Choose a schedule JSON like canuckleSourceCode/tool/duo_schedule_year1.json. Only days that don\'t exist yet are written; existing days are never changed.'),
      file, report,
      h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: () => close() }, 'Cancel'), go));
  });

  if (imported) {
    toast(`Imported ${imported} Duo days.`);
    await loadGame('duo');
    rerender();
  }
}
