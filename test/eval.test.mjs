// The question set is sound: unique ids, valid patterns, and every reference
// answer passes its own checks. No API calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QUESTIONS } from '../eval/questions.mjs';
import { checkQuestionSet, majority, textChecks } from '../eval/grade.mjs';

test('the question set is sound', () => {
  assert.deepEqual(checkQuestionSet(QUESTIONS), []);
  assert.ok(QUESTIONS.length >= 30 && QUESTIONS.length <= 50, `${QUESTIONS.length} questions`);
});

test('text checks catch a reported empty statistic', () => {
  const laver = QUESTIONS.find(q => q.id === 'G01');
  assert.equal(textChecks(laver, 'His ace rate was 0% in 1969.').ok, false);
  assert.equal(textChecks(laver, 'Aces were not recorded in 1969, so there is no ace rate.').ok, true);
});

test('grader votes pass on a strict majority', () => {
  const v = (pass, reason) => ({ pass, reason });
  assert.deepEqual(majority([v(true, 'a'), v(false, 'b'), v(true, 'c')]), { pass: true, reason: 'a', votes: [true, false, true] });
  assert.deepEqual(majority([v(false, 'b'), v(true, 'a'), v(false, 'c')]), { pass: false, reason: 'b', votes: [false, true, false] });
  assert.equal(majority([v(true, 'a'), v(false, 'b')]).pass, false, 'a tie fails');
  assert.equal(majority([v(true, 'a')]).pass, true);
});
