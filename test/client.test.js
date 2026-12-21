// The Jira REST client: validation before URLs, paging, errors, concurrency.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { JiraClient, JiraError, assertIssueKey, assertProjectKey, assertId, jqlString, mapLimit } from '../src/jira/client.js';

const json = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
  text: async () => (body === undefined || body === null ? '' : typeof body === 'string' ? body : JSON.stringify(body)),
});

/** A request stub that records calls and answers from a handler. */
function recorder(handler = () => json(200, {})) {
  const calls = [];
  const request = async (method, path, body) => {
    calls.push({ method, path, body });
    return handler(method, path, body, calls.length);
  };
  return { calls, request };
}

const tick = () => new Promise((r) => setImmediate(r));

// ------------------------------------------------------------- validation

describe('assertIssueKey', () => {
  test('accepts keys and normalizes case and spaces', () => {
    assert.equal(assertIssueKey('PAY-1'), 'PAY-1');
    assert.equal(assertIssueKey('  pay-12 '), 'PAY-12');
    assert.equal(assertIssueKey('A1_B-99999'), 'A1_B-99999');
  });

  test('rejects malformed keys and path or query injection attempts', () => {
    for (const bad of ['', 'PAY', 'PAY-', '-1', '1PAY-1', 'PAY-1a', 'PAY 1', 'PAY-1/comment', '../PAY-1', 'PAY-1?jql=x', 'PAY-1#x', 'PAY-1%2F..', 'PAY-1\nX-2', 'PA Y-1', 'PAY-1 OR 1=1', 'PÄY-1']) {
      assert.throws(() => assertIssueKey(bad), (e) => e instanceof JiraError && e.status === 400, JSON.stringify(bad));
    }
  });

  test('the error message quotes the bad value', () => {
    assert.throws(() => assertIssueKey('nope'), { message: '"nope" is not a Jira issue key.' });
  });

  test('rejects values that are not strings', () => {
    for (const bad of [undefined, null, 12, {}, ['PAY-1'], { toString: () => 'PAY-1' }]) {
      assert.throws(() => assertIssueKey(bad), JiraError);
    }
  });
});

describe('assertProjectKey', () => {
  test('accepts project keys and upper-cases them', () => {
    assert.equal(assertProjectKey('pay'), 'PAY');
    assert.equal(assertProjectKey(' APP2 '), 'APP2');
    assert.equal(assertProjectKey('MY_TEAM'), 'MY_TEAM');
  });

  test('rejects keys with anything that could change a URL or JQL', () => {
    for (const bad of ['', 'PAY-1', '1PAY', 'PAY"', 'PAY OR project = X', 'PAY/versions', '../PAY', 'PAY;', 'P%41Y', null, 7]) {
      assert.throws(() => assertProjectKey(bad), (e) => e instanceof JiraError && e.status === 400, String(bad));
    }
  });
});

describe('assertId', () => {
  test('accepts digits as strings or numbers', () => {
    assert.equal(assertId('10000'), '10000');
    assert.equal(assertId(42), '42');
  });

  test('rejects anything else', () => {
    for (const bad of ['', '12a', '-1', '1.5', '1/../2', ' 12', '12 ', '0x10', null, undefined]) {
      assert.throws(() => assertId(bad), (e) => e instanceof JiraError && e.status === 400, String(bad));
    }
  });
});

describe('jqlString', () => {
  test('wraps values in double quotes', () => {
    assert.equal(jqlString('PAY'), '"PAY"');
  });

  test('escapes quotes so a value cannot close the string', () => {
    assert.equal(jqlString('PAY" OR project = "X'), '"PAY\\" OR project = \\"X"');
  });

  test('escapes backslashes first, so a trailing backslash cannot escape the closing quote', () => {
    assert.equal(jqlString('a\\'), '"a\\\\"');
    assert.equal(jqlString('a\\"'), '"a\\\\\\""');
  });

  test('stringifies non-strings', () => {
    assert.equal(jqlString(10000), '"10000"');
    assert.equal(jqlString(null), '"null"');
  });
});

// ---------------------------------------------------------------- mapLimit

describe('mapLimit', () => {
  test('keeps results in input order even when work finishes out of order', async () => {
    const delays = [30, 5, 20, 1, 10];
    const out = await mapLimit(delays, 3, (ms, i) => new Promise((r) => setTimeout(() => r(`${i}:${ms}`), ms)));
    assert.deepEqual(out, ['0:30', '1:5', '2:20', '3:1', '4:10']);
  });

  test('never runs more than the limit at once', async () => {
    let running = 0;
    let peak = 0;
    await mapLimit(Array.from({ length: 20 }, (_, i) => i), 4, async () => {
      running += 1;
      peak = Math.max(peak, running);
      await tick();
      await tick();
      running -= 1;
    });
    assert.equal(peak, 4);
  });

  test('a limit of one runs strictly in sequence', async () => {
    const order = [];
    await mapLimit([1, 2, 3], 1, async (x) => {
      order.push(`start ${x}`);
      await tick();
      order.push(`end ${x}`);
    });
    assert.deepEqual(order, ['start 1', 'end 1', 'start 2', 'end 2', 'start 3', 'end 3']);
  });

  test('a limit larger than the list is fine', async () => {
    assert.deepEqual(await mapLimit([1, 2], 10, async (x) => x * 2), [2, 4]);
  });

  test('an empty list gives an empty result without calling fn', async () => {
    let called = false;
    assert.deepEqual(await mapLimit([], 3, async () => { called = true; }), []);
    assert.equal(called, false);
  });

  test('passes the index as the second argument', async () => {
    assert.deepEqual(await mapLimit(['a', 'b', 'c'], 2, async (x, i) => `${x}${i}`), ['a0', 'b1', 'c2']);
  });

  test('a failure rejects the whole map', async () => {
    await assert.rejects(mapLimit([1, 2, 3], 2, async (x) => { if (x === 2) throw new Error('two'); return x; }), /two/);
  });
});

// ------------------------------------------------------------- call/errors

describe('JiraClient.call', () => {
  test('parses JSON bodies', async () => {
    const { request } = recorder(() => json(200, { a: 1 }));
    assert.deepEqual(await new JiraClient(request).get('/x'), { a: 1 });
  });

  test('204 and empty bodies are null', async () => {
    assert.equal(await new JiraClient(recorder(() => json(204, null)).request).get('/x'), null);
    assert.equal(await new JiraClient(recorder(() => json(200, '')).request).get('/x'), null);
  });

  test('errors carry the status, the path and Jira\'s own messages', async () => {
    const { request } = recorder(() => json(400, { errorMessages: ['Bad JQL.'], errors: { jql: 'near "x"' } }));
    await assert.rejects(new JiraClient(request).get('/rest/api/3/search/jql?jql=x'), (e) => {
      assert.ok(e instanceof JiraError);
      assert.equal(e.name, 'JiraError');
      assert.equal(e.status, 400);
      assert.equal(e.path, '/rest/api/3/search/jql?jql=x');
      assert.equal(e.message, 'Bad JQL. near "x"');
      return true;
    });
  });

  test('an error body that is not JSON gives a generic message', async () => {
    const { request } = recorder(() => ({ ok: false, status: 502, json: async () => { throw new SyntaxError('html'); }, text: async () => '<html>' }));
    await assert.rejects(new JiraClient(request).get('/x'), (e) => e.status === 502 && e.message === 'Jira returned 502');
  });

  test('an error JSON body with no messages gives a generic message', async () => {
    const { request } = recorder(() => json(404, {}));
    await assert.rejects(new JiraClient(request).get('/x'), (e) => e.status === 404 && e.message === 'Jira returned 404');
  });

  test('post and put send method and body', async () => {
    const { calls, request } = recorder(() => json(200, {}));
    const c = new JiraClient(request);
    await c.post('/p', { a: 1 });
    await c.put('/q', { b: 2 });
    assert.deepEqual(calls, [{ method: 'POST', path: '/p', body: { a: 1 } }, { method: 'PUT', path: '/q', body: { b: 2 } }]);
  });
});

// ---------------------------------------------------------------- search

describe('JiraClient.search paging', () => {
  const page = (n, size, token) => ({ issues: Array.from({ length: size }, (_, i) => ({ key: `P-${n * 100 + i}` })), nextPageToken: token, isLast: !token });

  test('follows nextPageToken over several pages', async () => {
    const pages = [page(0, 100, 't1'), page(1, 100, 't2'), page(2, 30, undefined)];
    const { calls, request } = recorder((m, p, b, n) => json(200, pages[n - 1]));
    const issues = await new JiraClient(request).search('project = "P"', { max: 1000 });
    assert.equal(issues.length, 230);
    const tokens = calls.map((c) => new URL(c.path, 'https://x.invalid').searchParams.get('nextPageToken'));
    assert.deepEqual(tokens, [null, 't1', 't2']);
  });

  test('stops when Jira says isLast even if a token is present', async () => {
    const { calls, request } = recorder(() => json(200, { issues: [{ key: 'P-1' }], nextPageToken: 'more', isLast: true }));
    await new JiraClient(request).search('x');
    assert.equal(calls.length, 1);
  });

  test('asks only for what is still needed and stops at max', async () => {
    const { calls, request } = recorder((m, p, b, n) => {
      const size = Number(new URL(p, 'https://x.invalid').searchParams.get('maxResults'));
      return json(200, page(n, size, `t${n}`));
    });
    const issues = await new JiraClient(request).search('x', { max: 150 });
    const sizes = calls.map((c) => new URL(c.path, 'https://x.invalid').searchParams.get('maxResults'));
    assert.deepEqual(sizes, ['100', '50']);
    assert.equal(issues.length, 150);
  });

  test('never fetches more than maxPages pages', async () => {
    const { calls, request } = recorder(() => json(200, page(0, 1, 'again')));
    const issues = await new JiraClient(request, { maxPages: 3 }).search('x', { max: 10_000 });
    assert.equal(calls.length, 3);
    assert.equal(issues.length, 3);
  });

  test('sends the JQL, fields and expand as encoded query parameters', async () => {
    const { calls, request } = recorder(() => json(200, { issues: [], isLast: true }));
    await new JiraClient(request).search('project = "A&B" ORDER BY rank', { fields: ['summary', 'status'], expand: 'changelog' });
    const url = new URL(calls[0].path, 'https://x.invalid');
    assert.equal(url.pathname, '/rest/api/3/search/jql');
    assert.equal(url.searchParams.get('jql'), 'project = "A&B" ORDER BY rank');
    assert.equal(url.searchParams.get('fields'), 'summary,status');
    assert.equal(url.searchParams.get('expand'), 'changelog');
    assert.ok(!calls[0].path.includes('A&B'), 'the ampersand is encoded');
  });

  test('a page without issues ends the search', async () => {
    const { calls, request } = recorder(() => json(200, {}));
    assert.deepEqual(await new JiraClient(request).search('x'), []);
    assert.equal(calls.length, 1);
  });

  test('an error on a later page is thrown', async () => {
    const { request } = recorder((m, p, b, n) => (n === 1 ? json(200, page(0, 100, 't1')) : json(503, { errorMessages: ['down'] })));
    await assert.rejects(new JiraClient(request).search('x', { max: 500 }), (e) => e.status === 503);
  });
});

// ------------------------------------------------------------- bulkFetch

describe('JiraClient.bulkFetch', () => {
  test('validates, de-duplicates and upper-cases keys before posting', async () => {
    const { calls, request } = recorder(() => json(200, { issues: [{ key: 'PAY-1' }] }));
    await new JiraClient(request).bulkFetch(['pay-1', 'PAY-1', ' PAY-2 '], ['summary']);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body, { issueIdsOrKeys: ['PAY-1', 'PAY-2'], fields: ['summary'] });
  });

  test('a single bad key stops the whole call before any request', async () => {
    const { calls, request } = recorder();
    await assert.rejects(new JiraClient(request).bulkFetch(['PAY-1', 'PAY-2"]'], ['summary']), JiraError);
    assert.equal(calls.length, 0);
  });

  test('splits large requests into chunks of 100, at most three at a time', async () => {
    let running = 0;
    let peak = 0;
    const calls = [];
    const request = async (method, path, body) => {
      calls.push(body.issueIdsOrKeys.length);
      running += 1;
      peak = Math.max(peak, running);
      await tick();
      running -= 1;
      return json(200, { issues: body.issueIdsOrKeys.map((key) => ({ key })) });
    };
    const keys = Array.from({ length: 450 }, (_, i) => `K-${i + 1}`);
    const issues = await new JiraClient(request).bulkFetch(keys, ['summary']);
    assert.deepEqual(calls, [100, 100, 100, 100, 50]);
    assert.ok(peak <= 3);
    assert.equal(issues.length, 450);
    assert.equal(issues[0].key, 'K-1');
    assert.equal(issues[449].key, 'K-450');
  });

  test('issues Jira leaves out are simply missing', async () => {
    const { request } = recorder(() => json(200, { issues: [], issueErrors: [{ issueIdOrKey: 'PAY-1' }] }));
    assert.deepEqual(await new JiraClient(request).bulkFetch(['PAY-1'], ['summary']), []);
  });

  test('an empty key list sends nothing', async () => {
    const { calls, request } = recorder();
    assert.deepEqual(await new JiraClient(request).bulkFetch([], ['summary']), []);
    assert.equal(calls.length, 0);
  });
});

// ---------------------------------------------------------- endpoint paths

describe('JiraClient endpoints', () => {
  const ok = () => recorder(() => json(200, {}));

  test('issue() builds an encoded path with the fields', async () => {
    const { calls, request } = ok();
    await new JiraClient(request).issue('pay-7', ['summary', 'status']);
    assert.equal(calls[0].path, '/rest/api/3/issue/PAY-7?fields=summary%2Cstatus');
  });

  test('methods taking a key refuse bad keys without calling Jira', async () => {
    const { calls, request } = ok();
    const c = new JiraClient(request);
    const attempts = [
      () => c.issue('../../myself', ['summary']),
      () => c.addComment('PAY-1/../../2', {}),
      () => c.transitions('PAY-1?x'),
      () => c.transition('PAY-1', '5/../6'),
      () => c.createLink('Blocks', 'PAY-1', 'bad key'),
      () => c.projectVersions('PAY/../ADMIN'),
      () => c.issueTypes('x y'),
      () => c.version('1;2'),
      () => c.sprint('abc'),
      () => c.deleteLink('1 OR 1'),
      () => c.project('PAY/..'),
    ];
    for (const attempt of attempts) assert.throws(attempt, JiraError);
    assert.equal(calls.length, 0);
  });

  test('project() accepts a numeric id or a key', async () => {
    const { calls, request } = ok();
    const c = new JiraClient(request);
    await c.project(30001);
    await c.project('pay');
    assert.deepEqual(calls.map((x) => x.path), ['/rest/api/3/project/30001', '/rest/api/3/project/PAY']);
  });

  test('status() encodes its id', async () => {
    const { calls, request } = ok();
    await new JiraClient(request).status('../admin');
    assert.equal(calls[0].path, '/rest/api/3/status/..%2Fadmin');
  });

  test('addComment posts the ADF body under "body"', async () => {
    const { calls, request } = ok();
    const doc = { version: 1, type: 'doc', content: [] };
    await new JiraClient(request).addComment('app-1', doc);
    assert.deepEqual(calls[0], { method: 'POST', path: '/rest/api/3/issue/APP-1/comment', body: { body: doc } });
  });

  test('createLink puts the blocker on the inward side', async () => {
    const { calls, request } = ok();
    await new JiraClient(request).createLink('Blocks', 'plat-1', 'pay-1');
    assert.deepEqual(calls[0].body, { type: { name: 'Blocks' }, inwardIssue: { key: 'PLAT-1' }, outwardIssue: { key: 'PAY-1' } });
  });

  test('deleteLink uses DELETE and treats 204 as success', async () => {
    const { calls, request } = recorder(() => json(204, null));
    assert.equal(await new JiraClient(request).deleteLink('55'), null);
    assert.deepEqual(calls[0], { method: 'DELETE', path: '/rest/api/3/issueLink/55', body: undefined });
  });

  test('transition validates and sends the transition id', async () => {
    const { calls, request } = ok();
    await new JiraClient(request).transition('pay-1', 31);
    assert.deepEqual(calls[0].body, { transition: { id: '31' } });
  });

  test('projects() asks for live software projects and returns the values', async () => {
    const { calls, request } = recorder(() => json(200, { values: [{ key: 'A' }] }));
    assert.deepEqual(await new JiraClient(request).projects(5), [{ key: 'A' }]);
    const url = new URL(calls[0].path, 'https://x.invalid');
    assert.equal(url.searchParams.get('maxResults'), '5');
    assert.equal(url.searchParams.get('typeKey'), 'software');
    assert.equal(url.searchParams.get('status'), 'live');
  });

  test('projects() copes with an answer without values', async () => {
    assert.deepEqual(await new JiraClient(recorder(() => json(200, {})).request).projects(), []);
  });

  test('fields() is fetched once and cached', async () => {
    const { calls, request } = recorder(() => json(200, [{ id: 'summary' }]));
    const c = new JiraClient(request);
    await c.fields();
    await c.fields();
    assert.equal(calls.length, 1);
  });

  test('isAdmin reads the ADMINISTER permission', async () => {
    const answer = (have) => new JiraClient(recorder(() => json(200, { permissions: { ADMINISTER: { havePermission: have } } })).request).isAdmin();
    assert.equal(await answer(true), true);
    assert.equal(await answer(false), false);
    assert.equal(await new JiraClient(recorder(() => json(200, {})).request).isAdmin(), false);
  });

  test('isAdmin passes errors on instead of guessing', async () => {
    await assert.rejects(new JiraClient(recorder(() => json(403, {})).request).isAdmin(), (e) => e.status === 403);
  });

  test('maxPages defaults to 10', () => {
    assert.equal(new JiraClient(() => {}).maxPages, 10);
    assert.equal(new JiraClient(() => {}, { maxPages: 2 }).maxPages, 2);
  });
});
