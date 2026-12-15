import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {consoleCommand, productionDeps} from '../dist/console/index.js';

const origin = 'http://localhost:3000';
const key = 'zofcli_' + 'k'.repeat(24);
const session = 'zofcli_' + 's'.repeat(24);
const run = {runId: 'run_1', url: origin + '/mobile-tests/run_1'};
const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff]);

function fixture(t, ext = 'apk') {
  const home = mkdtempSync(join(tmpdir(), 'zof-mobile-'));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const app = join(home, 'Android build.' + ext);
  writeFileSync(app, bytes);
  return async function execute(flags, answers, {env = {ZOF_TOKEN: session}, saved, build = app} = {}) {
    const requests = [];
    const lines = {out: [], err: []};
    const pauses = [];
    let clock = Date.now();
    const code = await consoleCommand('mobile', ['test', build, ...flags], {
      ...productionDeps('test'), home, env: {...env, ZOF_CONSOLE_URL: origin}, isTty: false,
      store: async () => saved ? {get: async () => JSON.stringify(saved)} : null,
      write: (stream, line) => lines[stream].push(line),
      now: () => clock,
      sleep: async ms => { pauses.push(ms); clock += ms; },
      fetch: async (url, init) => {
        const request = new Request(url, init);
        const form = request.method === 'POST' ? await request.formData() : undefined;
        const file = form?.get('file');
        requests.push({
          method: request.method, url: new URL(request.url),
          bearer: request.headers.get('Authorization'), redirect: request.redirect,
          ...(file ? {file: file.name, bytes: Buffer.from(await file.arrayBuffer()), goals: form.getAll('goal')} : {}),
        });
        const reply = answers.shift();
        if (reply instanceof Response) return reply;
        return Response.json(reply);
      },
    });
    return {code, requests, pauses, ...lines};
  };
}

test('APK submission uses the mobile CI bearer, preserves binary data and the order of repeated goals, and prints the link', async t => {
  const result = await fixture(t)(['--goal', 'Make a note', '--goal=Open the note'], [run], {env: {ZOF_API_KEY: key, ZOF_TOKEN: session}});
  assert.equal(result.code, 0, result.err.join('\n'));
  assert.deepEqual(result.out, [run.url]);
  assert.deepEqual(result.requests, [{
    method: 'POST', url: new URL('/api/v1/mobile-tests', origin), bearer: 'Bearer ' + key, redirect: 'manual',
    file: 'Android build.apk', bytes, goals: ['Make a note', 'Open the note'],
  }]);
});

test('AAB free exploration uses the saved device sign-in, follows the existing run through a transient failure, and gates on findings', async t => {
  const saved = {v: 1, token: session, expires_at: Date.now() + 3600000, console: origin};
  const canonicalLink = 'https://console.example.test/mobile-tests/' + run.runId;
  const result = await fixture(t, 'aab')(['--fail-on-issues'], [
    {...run, url: canonicalLink}, {runId: run.runId, status: 'queued'}, new Response(null, {status: 503, headers: {'Retry-After': '4'}}),
    {runId: run.runId, status: 'failed', findings: [{title: 'Saving an empty note crashes'}]},
  ], {env: {}, saved});
  assert.equal(result.code, 1, result.err.join('\n'));
  assert.deepEqual(result.out, [canonicalLink, 'Issues found', '  - Saving an empty note crashes']);
  assert.deepEqual(result.pauses, [3000, 4000]);
  assert.deepEqual(result.requests[0].goals, []);
  assert.equal(result.requests[0].file, 'Android build.aab');
  assert.ok(result.requests.every(r => r.bearer === 'Bearer ' + session));
  assert.ok(result.requests.every(r => r.url.origin === origin));
  assert.deepEqual(result.requests.slice(1).map(r => [r.method, r.url.pathname]), Array(3).fill(['GET', '/api/v1/mobile-tests/run_1']));
});

test('exit codes distinguish findings and incomplete tests, and JSON stdout stays parseable', async t => {
  const execute = fixture(t);
  for (const [status, flag, exit, titles] of [
    ['passed', '--fail-on-issues', 0, []], ['failed', '--wait', 0, ['An issue']],
    ['error', '--wait', 2, []], ['cancelled', '--fail-on-issues', 2, []],
  ]) {
    const findings = titles.map(title => ({title}));
    const result = await execute([flag, '--json'], [run, {...run, status, findings}]);
    assert.equal(result.code, exit, result.err.join('\n'));
    assert.deepEqual(JSON.parse(result.out.join('\n')), {...run, status, findings});
    assert.deepEqual(result.err, [run.url]);
  }
});

test('invalid inputs, a different issuer and unreadable results fail before a successful gate', async t => {
  const execute = fixture(t);
  for (const [flags, opts] of [
    [['--goal', '--wait'], {}], [[], {build: '/missing.apk'}], [[], {build: 'build.zip'}],
    [[], {env: {}, saved: {v: 1, token: session, expires_at: Date.now() + 3600000, console: 'https://example.test'}}],
  ]) {
    const result = await execute(flags, [], opts);
    assert.equal(result.code, 2);
    assert.deepEqual(result.requests, []);
  }
  for (const answers of [
    [new Response(null, {status: 503})], [run, {...run, status: 'new', findings: []}],
    [run, {...run, status: 'passed', findings: null}], [run, {...run, runId: 'other', status: 'passed', findings: []}],
  ]) {
    const result = await execute(['--fail-on-issues'], answers);
    assert.equal(result.code, 2);
    assert.match(result.err.join('\n'), /Couldn't check/);
    assert.equal(result.requests.filter(r => r.method === 'POST').length, 1);
  }
});

test('a building run is still in progress, not an invalid summary', async t => {
  const result = await fixture(t)(['--wait'], [run, {...run, status: 'building'}, {...run, status: 'passed', findings: []}]);
  assert.equal(result.code, 0, result.err.join('\n'));
  assert.deepEqual(result.out, [run.url, 'No issues found']);
  assert.deepEqual(result.pauses, [3000]);
});

test('persistent 5xx while polling stops after 3 retries with backoff and a plain reason; the upload is sent once', async t => {
  const failures = Array.from({length: 6}, () => new Response(JSON.stringify({error: 'unavailable'}), {status: 502}));
  const result = await fixture(t)(['--fail-on-issues'], [run, ...failures]);
  assert.equal(result.code, 2);
  assert.deepEqual(result.pauses, [3000, 6000, 12000]);
  assert.equal(result.requests.filter(r => r.method === 'POST').length, 1);
  assert.equal(result.requests.filter(r => r.method === 'GET').length, 4);
  assert.match(result.err.join('\n'), /^Couldn't check: unavailable after 3 retries\. The run may still be going; open it in Zof to see the result\.$/);
});

test('a 429 with Retry-After waits that long before the next read', async t => {
  const result = await fixture(t)(['--wait'], [
    run, new Response(null, {status: 429, headers: {'Retry-After': '20'}}), {...run, status: 'passed', findings: []},
  ]);
  assert.equal(result.code, 0, result.err.join('\n'));
  assert.deepEqual(result.pauses, [20000]);
});

test('a run still going at --timeout exits 2 with a plain reason, and --timeout needs a wait', async t => {
  const execute = fixture(t);
  const running = Array.from({length: 10}, () => ({...run, status: 'running'}));
  const result = await execute(['--wait', '--timeout', '7'], [run, ...running]);
  assert.equal(result.code, 2);
  assert.deepEqual(result.pauses, [3000, 3000, 1000]);
  assert.match(result.err.join('\n'), /Couldn't check: The run did not finish within 7 seconds\. It may still be running/);
  const usage = await execute(['--timeout', '7'], []);
  assert.equal(usage.code, 2);
  assert.deepEqual(usage.requests, []);
});
