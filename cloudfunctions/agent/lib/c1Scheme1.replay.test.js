'use strict';

const fs = require('fs');
const path = require('path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { DISPLAY_LIMIT, programOrder, scheme1CandidateIds, sortedIds } = require('./c1Rank');

const sample = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/scheme1-replay.json'), 'utf8'));

describe('scheme1 replay fixture', () => {
  it('builds the three-lane candidate set and the saved rating order', () => {
    const pool = scheme1CandidateIds({
      keywordLane: sample.keywordLane,
      vectorLane: sample.vectorLane,
      acceptedIds: sample.acceptedIds,
      confirmed: sample.confirmed,
    });
    assert.deepEqual(sortedIds(pool), sample.expectedCandidateIds);
    assert.deepEqual(programOrder(sortedIds(pool), sample.ratings), sample.expectedOrder);
  });

  it('stops at the candidate set and permutation when a historical sample has no grades', () => {
    const history = sample.historyWithoutRatings;
    assert.equal(history.ratingsAvailable, false);
    assert.equal(history.ratings, undefined);
    assert.deepEqual(sortedIds(history.candidateIds), history.candidateIds);
    assert.equal(history.reusedOrder.length, history.candidateIds.length);
    assert.ok(history.reusedOrder.every((id) => history.candidateIds.includes(id)));
    assert.equal(new Set(history.reusedOrder).size, history.candidateIds.length);
    assert.ok(history.reusedOrder.slice(0, DISPLAY_LIMIT).length <= DISPLAY_LIMIT);
  });
});
