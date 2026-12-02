import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { coachingPrompt, coveredPlan, createMasteryPractice, generateDeckMap, localDeckPlan, selection } from '../hiqs-course-mastery-bundle/plugins/hiqs-course-mastery/web/mastery.mjs';

const hour = 60 * 60 * 1000;

test('learning units can split and combine slides while accounting for duplicate pages', async () => {
  const outline = { title: 'Calculus', pageCount: 4, pages: [
    { page: 1, heading: 'Secants' }, { page: 2, heading: 'Secants' }, { page: 3, heading: '' }, { page: 4, heading: 'Secants' },
  ] };
  const unit = (title, pages) => ({ title, goal: title, pages });
  const plan = { sections: [{ title: 'Secants', summary: 'From secants to the derivative.', connection: '', units: [
    unit('Find the secant slope', [1]), unit('Take the limit', [1, 2]), unit('Interpret the diagram', [3]),
  ] }], skipped: [{ page: 4, duplicateOf: 1, reason: 'Repeats the first slide.' }] };
  assert.deepEqual(localDeckPlan(outline).sections.map(({ units }) => units.map(({ pages }) => pages)), [[[1], [2]], [[3]], [[4]]]);
  const result = await generateDeckMap(outline, async ({ prompt }) => {
    assert.ok(prompt.includes('Secants'));
    return { text: JSON.stringify(plan) };
  });
  assert.deepEqual(result.sections[0].units.map(({ id, pages }) => [id, pages]), [['u1', [1]], ['u2', [1, 2]], ['u3', [3]]]);
  assert.deepEqual(result.skipped, plan.skipped);
  for (const page of [3, 5]) assert.equal(coveredPlan({ ...plan, skipped: [{ ...plan.skipped[0], page }] }, 4), null);
  assert.equal(coveredPlan({ ...plan, skipped: [] }, 4), null);
  outline.pages[3].identicalTo = 1;
  const deduplicated = await generateDeckMap(outline, async () => ({ text: JSON.stringify({ sections: plan.sections, skipped: [] }) }));
  assert.equal(deduplicated.skipped[0].duplicateOf, 1);
  assert.equal(localDeckPlan(outline).skipped[0].page, 4);
  assert.equal(await generateDeckMap(outline, async () => ({ error: 'network' })), null);
  assert.match(coachingPrompt('Continue', { courseTitle: 'Calculus', excerpts: [], imagePages: [3] }), /"t":"slide","page":3,"md":/);
});

test('one page retains its pending question and records only supported mastery evidence', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mastery-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = { id: '1'.repeat(24), title: 'Demo.pdf', page: 2, revision: 'a', text: 'Derivative definition.' };
  const page = { dir, source };
  const settings = { clock: () => clock };
  let clock = Date.parse('2026-12-01T06:00:00Z');
  let question = 0;
  let passed = true;
  let failGrading = false;

  const generate = async ({ outputSchema }) => {
    if (outputSchema.properties.question) {
      return { text: JSON.stringify({ question: 'Apply the rule in case ' + (++question), rubric: 'private marking guide', paperIndex: null }), model: 'test-question-model' };
    }
    if (failGrading) return { error: 'network' };
    return { text: JSON.stringify({ passed, feedback: 'Show the limiting step.' }), model: 'test-feedback-model' };
  };
  const practice = createMasteryPractice(generate, settings);

  assert.throws(() => selection({ material: '../secret', page: 1 }), /讲义/);
  const start = await practice.begin(page, { focus: 'Limits' });
  assert.ok(start.pending.question);
  assert.equal(start.pending.rubric, undefined);
  assert.equal(start.pending.questionModel, 'test-question-model');
  const restarted = createMasteryPractice(generate, settings);
  assert.equal(restarted.state(page).pending.id, start.pending.id);
  assert.equal((await restarted.begin(page, {})).pending.id, start.pending.id);
  assert.equal(question, 1);
  await restarted.consult(page, { attemptId: start.pending.id });
  failGrading = true;
  await assert.rejects(restarted.grade(page, { attemptId: start.pending.id, answer: 'My reasoning' }));
  assert.equal(restarted.state(page).pending.id, start.pending.id);
  failGrading = false;

  const consultGrade = await restarted.grade(page, { attemptId: start.pending.id, answer: 'My reasoning' });
  assert.equal(consultGrade.state, 'consulted');
  assert.equal(consultGrade.reviewAt, null);
  assert.equal(consultGrade.attempts[0].consulted, true);
  assert.equal(consultGrade.attempts[0].questionModel, 'test-question-model');
  assert.equal(consultGrade.attempts[0].feedbackModel, 'test-feedback-model');

  async function answerNext(expectedMode) {
    const result = await restarted.begin(page, {});
    assert.equal(result.pending.mode, expectedMode);
    return restarted.grade(page, { attemptId: result.pending.id, answer: 'I applied the limiting step.' });
  }
  let grade = await answerNext('transfer');
  assert.equal(grade.state, 'independent');
  assert.equal(Date.parse(grade.reviewAt), clock + 24 * hour);
  clock += hour;
  grade = await answerNext('transfer');
  assert.equal(grade.state, 'independent');

  clock += 24 * hour;
  passed = false;
  grade = await answerNext('retest');
  assert.equal(grade.state, 'review');
  passed = true;
  grade = await answerNext('transfer');
  assert.equal(grade.state, 'independent');
  clock += 24 * hour;
  grade = await answerNext('retest');
  assert.equal(grade.state, 'verified');
  assert.equal(restarted.state({ dir, source: { ...source, revision: 'b' } }).state, 'unassessed');
});

test('practice branches stay attached to the originating answer', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mastery-origins-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let prompt;
  const service = createMasteryPractice(async (request) => {
    prompt = request.prompt;
    return { text: '{"question":"How does the stated rule apply?","rubric":"A marking guide."}' };
  });
  const first = { dir, source: { id: 'answer-one', revision: 'answer', title: 'Rates', text: 'The rate is the slope.' } };
  const second = { dir, source: { ...first.source, id: 'answer-two', title: 'Limits', text: 'Distinguish the two sides.' } };
  const firstStudy = await service.begin(first, {});
  assert.match(prompt, /The rate is the slope/);
  assert.equal(service.state(second).pending, null);
  const secondStudy = await service.begin(second, {});
  assert.match(prompt, /Distinguish the two sides/);
  assert.notEqual(secondStudy.pending.id, firstStudy.pending.id);
  assert.deepEqual(service.origins(dir).sort(), ['answer-one', 'answer-two']);
  assert.equal(service.state(first).pending.id, firstStudy.pending.id);
});

test('practice receives a matching local paper or the dialogue and keeps paper identity private', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mastery-papers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const requests = [];
  const source = {
    id: 'one', revision: 'answer', courseId: '22', title: 'Tangent slope', text: 'Compare both limits.',
    dialogue: [{ question: 'What is a secant?', answer: 'The line through two points.' }],
  };
  const practice = createMasteryPractice(async ({ prompt }) => {
    requests.push(prompt);
    const paperIndex = prompt.includes('Find the slope at x=2.') ? 0 : null;
    return { text: JSON.stringify({ question: 'Can the tangent exist?', rubric: 'Both limits.', paperIndex }) };
  }, {
    async findPapers(original) {
      return original.courseId === '22' ? [{
        title: 'Exam 2023.pdf', page: 2, evidenceId: 'past-question', text: 'Find the slope at x=2.',
      }] : [];
    },
  });
  const found = await practice.begin({ dir, source }, {});
  await practice.begin({ dir, source: { ...source, id: 'two', courseId: '55' } }, {});
  assert.match(requests[0], /Find the slope at x=2/);
  assert.match(requests[1], /Compare both limits/);
  assert.match(requests[1], /line through two points/);
  assert.match(requests[1], /"pastPapers":\[\]/);
  assert.equal(found.pending.paper, undefined);
  const records = fs.readdirSync(path.join(dir, 'data', 'mastery')).map((file) =>
    JSON.parse(fs.readFileSync(path.join(dir, 'data', 'mastery', file))));
  assert.equal(records.find((record) => record.origin === 'one').pending.paper.evidenceId, 'past-question');
  assert.equal(records.find((record) => record.origin === 'two').pending.paper, null);
});
