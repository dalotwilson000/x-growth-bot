import test from 'node:test';
import assert from 'node:assert/strict';
import { similarity, validate } from '../src/generate.mjs';

const policy = {
  dailyOriginals: 2,
  dailyReplyDrafts: 1,
  categoryMix: { trump: 1, faith: 1 },
  publishing: {
    maxCharacters: 280,
    minimumIndependentSourcesForBreakingNews: 2,
    maximumSourceSimilarity: 0.28,
  },
};

const sources = [
  {
    id: '1',
    author: 'FoxNews',
    text: 'President Trump spoke at the White House and discussed domestic manufacturing.',
    verification: { eligibleForCurrentEvents: true },
  },
  {
    id: '2',
    author: 'LowCredibility',
    text: 'An unverified rumor appeared online.',
    verification: { eligibleForCurrentEvents: false },
  },
];

test('similarity detects copied wording', () => {
  assert.ok(similarity(sources[0].text, sources[0].text) > 0.9);
  assert.equal(similarity('completely different subject', sources[0].text) < 0.2, true);
});

test('validator accepts attributed current events and question-ended faith posts', () => {
  const originals = [
    { category: 'trump', text: 'Fox News reports that the president discussed domestic manufacturing. His focus on bringing jobs home is the right priority.', sourceIds: ['1'] },
    { category: 'faith', text: 'Jesus met people where they were, and His love still calls us to hope. What would you ask Jesus today?', sourceIds: [] },
  ];
  const errors = validate(originals, [{}], policy, sources);
  assert.deepEqual(errors, []);
});

test('validator rejects unverified current-event sources', () => {
  const originals = [
    { category: 'trump', text: 'An unverified rumor was published as fact by the account.', sourceIds: ['2'] },
    { category: 'faith', text: 'A faithful question?', sourceIds: [] },
  ];
  const errors = validate(originals, [{}], policy, sources);
  assert.ok(errors.some((e) => e.includes('not eligible')));
});
