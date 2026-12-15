// The error answers: each SDK and daemon code with its HTTP status, and a 500 for anything else.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BitbreakError } from '@bitbreak/sdk';
import { DaemonError, ERROR_STATUS, errorAnswer, errorStatus } from '../src/index.js';

describe('error answers', () => {
  test("each code has the design's status", () => {
    const byStatus: Record<number, string[]> = {
      400: ['bad_request'],
      401: ['unauthorized'],
      403: ['not_allowed'],
      404: ['not_found', 'block_not_found'],
      409: ['wrong_state', 'claimed', 'colony_mismatch', 'no_colony', 'daemon_running'],
      422: ['invalid_reference', 'checks_failed', 'invalid_rules', 'unsupported_protocol', 'wrong_password'],
    };
    for (const [status, codes] of Object.entries(byStatus))
      for (const code of codes) assert.equal(errorStatus(code), Number(status), code);
    assert.equal(Object.keys(ERROR_STATUS).length, Object.values(byStatus).flat().length);
    for (const other of ['internal', 'toString', 'constructor', '', undefined, 42])
      assert.equal(errorStatus(other), 500);
  });

  test('an SDK refusal keeps its code, rule and message', () => {
    const err = new BitbreakError('claimed', 'another member holds the task until noon', { rule: 'lease-live' });
    assert.deepEqual(errorAnswer(err), {
      status: 409,
      body: { error: { code: 'claimed', rule: 'lease-live', message: 'another member holds the task until noon' } },
    });
    const noRule = errorAnswer(new BitbreakError('no_colony', 'no colony yet'));
    assert.deepEqual(noRule.body.error, { code: 'no_colony', rule: null, message: 'no colony yet' });
  });

  test("the daemon's own refusals answer the same way", () => {
    const err = new DaemonError('unauthorized', 'no token', { rule: 'missing-token' });
    assert.deepEqual(errorAnswer(err), {
      status: 401,
      body: { error: { code: 'unauthorized', rule: 'missing-token', message: 'no token' } },
    });
  });

  test('any other failure is an internal error with its message', () => {
    assert.deepEqual(errorAnswer(new Error('the node has stopped')), {
      status: 500,
      body: { error: { code: 'internal', rule: null, message: 'the node has stopped' } },
    });
    const fsError = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    assert.equal(errorAnswer(fsError).status, 500);
    assert.equal(errorAnswer(fsError).body.error.code, 'internal');
    assert.equal(errorAnswer('a string').body.error.message, 'a string');
  });
});
