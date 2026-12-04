// The fun fact poll part of an editor: the Canuckle and Canuckle+ puzzle
// editor (views/puzzles.js) and the Duo day editor (views/duo.js). Polls and
// their votes are described in polls.js.
//
// Votes decide what may change: until they've been checked, and once anyone
// has voted, only the wording can be edited.

import { h, clear } from './ui.js?v=202612032155';
import { loadPollVotes } from './store.js?v=202612032155';
import {
  pollOf, votesOf, resultsLine, pollToSave, validatePoll, POLL_KEYS, MIN_ANSWERS, MAX_ANSWERS,
} from './polls.js?v=202612032155';

const INTRO = {
  canuckle: 'A poll shows under the fun fact once a player finishes the puzzle.',
  plus: 'A poll shows under the fun fact once a player finishes the puzzle.',
  duo: 'A poll shows under the fun facts once a player finishes the day, whichever word\'s fact is showing. It belongs to the day, so it stays here if the words change.',
};

/**
 * [stored] is the puzzle or day doc as stored (undefined for a new one).
 * [onChange] runs after every edit, and once the votes have been checked.
 */
export function pollEditor(gameId, index, stored, onChange) {
  const originalPoll = pollOf(stored);
  let poll = originalPoll ? structuredClone(originalPoll) : null;
  let votes = null;
  let votesState = originalPoll ? 'loading' : 'none';
  const el = h('div');
  const locked = () => votesState === 'loading' || votesState === 'error' || (votes?.voters || 0) > 0;
  const lockVoters = () => (locked() ? Math.max(1, votes?.voters || 0) : 0);
  if (originalPoll) {
    loadPollVotes(gameId, index)
      .then((d) => { votes = votesOf(d); votesState = 'ok'; })
      .catch(() => { votesState = 'error'; })
      .finally(() => { render(); onChange(); });
  }

  function render() {
    if (!poll) {
      clear(el, h('div', { class: 'poll-editor' },
        h('p', { class: 'muted small' }, INTRO[gameId] || INTRO.canuckle),
        h('button', {
          class: 'btn',
          onclick: () => {
            poll = { question: '', multi: false, maxPicks: null, options: ['', ''] };
            render();
            onChange();
          },
        }, 'Add a poll')));
      return;
    }
    const isLocked = locked();
    const restructure = (fn) => () => { fn(); render(); onChange(); };
    const question = h('input', {
      type: 'text', value: poll.question, maxLength: 200, placeholder: 'Question',
      oninput: (e) => { poll.question = e.target.value; onChange(); },
    });
    const type = h('select', {
      disabled: isLocked,
      onchange: restructure(() => {
        poll.multi = type.value === 'multi';
        if (!poll.multi) poll.maxPicks = null;
      }),
    }, [['single', 'Single choice'], ['multi', 'Multi-select']]
      .map(([v, l]) => h('option', { value: v, selected: (poll.multi ? 'multi' : 'single') === v }, l)));
    const n = poll.options.length;
    const maxPicks = poll.multi ? h('select', {
      disabled: isLocked,
      onchange: restructure(() => { poll.maxPicks = maxPicks.value === 'any' ? null : Number(maxPicks.value); }),
    }, [['any', 'Any number'], ...Array.from({ length: Math.max(0, n - 1) }, (_, i) => [String(i + 1), `Up to ${i + 1}`])]
      .map(([v, l]) => h('option', { value: v, selected: String(poll.maxPicks ?? 'any') === v }, l))) : null;

    const move = (i, d) => restructure(() => {
      const [o] = poll.options.splice(i, 1);
      poll.options.splice(i + d, 0, o);
    });
    const answers = poll.options.map((text, i) => h('div', { class: 'poll-row' },
      h('span', { class: 'muted small' }, POLL_KEYS[i].toUpperCase()),
      h('input', {
        type: 'text', value: text, maxLength: 80, placeholder: `Answer ${i + 1}`,
        oninput: (e) => { poll.options[i] = e.target.value; onChange(); },
      }),
      isLocked ? null : [
        h('button', { class: 'btn small ghost', title: 'Move up', disabled: i === 0, onclick: move(i, -1) }, '↑'),
        h('button', { class: 'btn small ghost', title: 'Move down', disabled: i === n - 1, onclick: move(i, 1) }, '↓'),
        h('button', {
          class: 'btn small ghost', title: 'Remove this answer', disabled: n <= MIN_ANSWERS,
          onclick: restructure(() => {
            poll.options.splice(i, 1);
            if (poll.maxPicks != null && poll.maxPicks >= poll.options.length) poll.maxPicks = null;
          }),
        }, '✕'),
      ]));

    const status = votesState === 'loading' ? 'Checking for votes…'
      : votesState === 'error' ? "Couldn't check for votes, so only the wording can be edited. Reopen to try again."
        : votes?.voters ? [
          `${votes.voters} ${votes.voters === 1 ? 'player has' : 'players have'} voted, so only the wording can change now. `,
          h('br'), `Results: ${resultsLine(originalPoll, votes)}`]
          : originalPoll ? 'No votes yet.' : null;

    clear(el, h('div', { class: 'poll-editor' },
      h('label', { class: 'field' }, h('span', {}, 'Poll question'), question),
      h('div', { class: 'poll-type' },
        h('label', {}, 'Type ', type),
        maxPicks ? h('label', {}, 'Players pick ', maxPicks) : null),
      answers,
      h('div', { class: 'actions' },
        !isLocked && n < MAX_ANSWERS
          ? h('button', { class: 'btn small', onclick: restructure(() => poll.options.push('')) }, 'Add answer') : null,
        !isLocked
          ? h('button', { class: 'btn small ghost', onclick: restructure(() => { poll = null; }) }, 'Remove poll') : null),
      status ? h('p', { class: 'muted small' }, status) : null));
  }

  render();
  return {
    el,
    /** The poll as edited (editor shape), or null for none: for the preview. */
    current: () => poll,
    /** {errors, warnings}: errors block saving. */
    check: () => validatePoll(poll, { original: originalPoll, voters: lockVoters() }),
    /** True until the votes have been checked; saving waits for that. */
    loading: () => votesState === 'loading',
    /** The doc's poll field: undefined drops a removed poll (store.js clean). */
    toSave: () => pollToSave(poll) ?? undefined,
  };
}
