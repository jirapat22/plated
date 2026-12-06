// sendError must never hand a crash's internal text (SQL, paths) to the browser,
// but must keep the friendly message of an error thrown on purpose with a 4xx.
import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { sendError } = require('../src/utils/sendError.js');

// A tiny stand-in for Express's res: records status + body.
function fakeRes() {
  return {
    req: { method: 'GET', originalUrl: '/api/test' },
    code: null, body: null,
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

test('a real crash answers 500 with a plain message, not the internal text', () => {
  const res = fakeRes();
  const origErr = console.error; console.error = () => {}; // keep test output quiet
  try { sendError(res, new Error('SQLITE_ERROR: no such column: secret_col')); }
  finally { console.error = origErr; }
  assert.strictEqual(res.code, 500);
  assert.deepStrictEqual(res.body, { error: 'Server error' });
});

test('an error thrown on purpose with a 4xx status keeps its message', () => {
  const res = fakeRes();
  const e = new Error('Meal not found'); e.status = 404;
  sendError(res, e);
  assert.strictEqual(res.code, 404);
  assert.deepStrictEqual(res.body, { error: 'Meal not found' });
});

test('a non-4xx status (e.g. 503) is treated as a crash', () => {
  const res = fakeRes();
  const e = new Error('upstream detail'); e.status = 503;
  const origErr = console.error; console.error = () => {};
  try { sendError(res, e); } finally { console.error = origErr; }
  assert.strictEqual(res.code, 500);
  assert.strictEqual(res.body.error, 'Server error');
});
