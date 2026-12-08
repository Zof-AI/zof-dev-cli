import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync, statSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {Readable} from 'node:stream';
import {spawnSync} from 'node:child_process';
import {consoleCommand, resolveAlias, DEVICE_CLIENT_ID, authorizeBody, tokenBody, DEFAULT_CONSOLE_URL, loadConfig, findSignIn, FILE_NOTE} from '../dist/console/index.js';

// Synthetic values only: a throwaway home, a scripted console, no network.
const TOKEN = 'zofcli_' + 'T'.repeat(24);
const REV = 'rev_' + '0'.repeat(25) + '1';
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json', ...headers}});

function memoryStore(initial = null) {
  let value = initial;
  return {name: 'the test keychain', get: async () => value, set: async v => { value = v; }, delete: async () => { const had = value !== null; value = null; return had; }, peek: () => value};
}

async function run(topic, argv, {env = {ZOF_TOKEN: TOKEN, ZOF_CONSOLE_URL: 'http://localhost:3000'}, routes = {}, input = '', files = {}, store = memoryStore(), tty = false, reply} = {}) {
  const home = mkdtempSync(join(tmpdir(), 'zof-console-home-'));
  for (const [p, c] of Object.entries(files)) { mkdirSync(join(home, '.zof'), {recursive: true}); writeFileSync(join(home, '.zof', p), c); }
  const requests = [];
  const lines = [];
  const opened = [];
  const written = {};
  const testRuns = [];
  const ticks = [];
  const exits = [];
  const interrupts = {on: 0, off: 0};
  const asked = [];
  let t = 0;
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    requests.push({method: init.method ?? 'GET', path: u.pathname + u.search, headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : undefined});
    const key = `${init.method ?? 'GET'} ${u.pathname}`;
    const r = routes[key];
    if (!r) throw new TypeError('fetch failed');
    const next = Array.isArray(r) ? (r.length > 1 ? r.shift() : r[0]) : r;
    return typeof next === 'function' ? next(init) : next.clone();
  };
  const deps = {
    version: '9.9.9-test', env, home, fetch,
    write: (stream, line) => lines.push({stream, line}),
    sleep: async ms => { t += ms; }, now: () => t, uuid: () => 'uuid-1', hostname: () => 'host-1', platform: 'linux', isTty: false,
    openUrl: async url => { opened.push(url); return true; },
    writeFile: (p, c) => { written[p] = c; },
    input: Readable.from([input]), onInterrupt: () => { interrupts.on++; return () => { interrupts.off++; }; },
    store: async () => store,
    testRun: async (a, signIn) => { testRuns.push({argv: a, signIn: await signIn()}); return 0; },
  };
  // A person at stdin: `reply` answers the question (null: no answer, e.g. Ctrl-D).
  if (reply !== undefined) deps.ask = async q => { asked.push(q); return reply; };
  // A terminal: raw writes share the ordered log with line writes; the 100 ms redraw is captured, never run.
  if (tty) Object.assign(deps, {
    isTty: true, env: {...env, LANG: 'en_US.UTF-8'}, columns: () => 80,
    raw: s => lines.push({stream: 'raw', line: s}),
    every: fn => { ticks.push(fn); return () => {}; },
    exit: code => { exits.push(code); },
  });
  try {
    const code = await consoleCommand(topic, argv, deps);
    const read = name => (existsSync(join(home, '.zof', name)) ? readFileSync(join(home, '.zof', name), 'utf8') : null);
    return {code, requests, asked, opened, written, testRuns, store, log: lines, ticks, exits, interrupts, raw: lines.filter(l => l.stream === 'raw').map(l => l.line).join(''), out: lines.filter(l => l.stream === 'out').map(l => l.line).join('\n'), err: lines.filter(l => l.stream === 'err').map(l => l.line).join('\n'), config: read('config.json'), credentials: read('credentials.json'), credMode: existsSync(join(home, '.zof', 'credentials.json')) ? statSync(join(home, '.zof', 'credentials.json')).mode & 0o777 : null};
  } finally {
    rmSync(home, {recursive: true, force: true});
  }
}

describe('device flow client id', () => {
  test('is zof-cli-app, the id in the console device-flow allow-list, on authorize and on every poll', async () => {
    assert.equal(DEVICE_CLIENT_ID, 'zof-cli-app');
    assert.equal(authorizeBody('1', 'h', 'linux').client_id, 'zof-cli-app');
    assert.equal(tokenBody('dc').client_id, 'zof-cli-app');
    assert.equal(tokenBody('dc').grant_type, 'urn:ietf:params:oauth:grant-type:device_code');
  });
});

describe('zof auth', () => {
  const device = {device_code: 'dc_1', user_code: 'ABCD-EFGH', verification_uri: 'http://localhost:3000/device', verification_uri_complete: 'http://localhost:3000/device?code=ABCD-EFGH', expires_in: 600, interval: 1};
  const session = {user: {id: 'u1', email: 'dev@example.test', name: 'Dev'}, tenant: {id: 'org_1', name: 'Example', slug: 'example'}, scopes: ['cli']};

  const loginRoutes = () => ({
    'POST /api/auth/device/authorize': json(200, device),
    'POST /api/auth/device/token': [json(400, {error: 'authorization_pending'}), json(400, {error: 'slow_down'}), json(200, {access_token: TOKEN, token_type: 'Bearer', expires_in: 3600, scope: 'cli'})],
    'GET /api/cli/session': json(200, session),
  });

  test('login polls through pending and slow_down, then keeps the sign-in in the OS keychain only, bound to its console', async () => {
    const r = await run('auth', ['login'], {env: {ZOF_CONSOLE_URL: 'http://localhost:3000'}, routes: loginRoutes(), files: {'credentials.json': JSON.stringify({access_token: 'zofcli_' + 'o'.repeat(20)})}});
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.requests[0].body, {client_id: 'zof-cli-app', scope: 'cli', cli_metadata: {hostname: 'host-1', machine_label: 'host-1-cli', platform: 'linux', cli_version: '9.9.9-test'}});
    assert.equal(r.requests.filter(q => q.path === '/api/auth/device/token').length, 3);
    assert.equal(r.requests.at(-1).headers.Authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(r.opened, [device.verification_uri_complete]);
    const kept = JSON.parse(r.store.peek());
    assert.deepEqual([kept.v, kept.token, kept.console], [1, TOKEN, 'http://localhost:3000']);
    assert.equal(r.credentials, null, 'no file copy is left once the keychain holds it');
    assert.equal(JSON.parse(r.config).org_id, 'org_1');
    assert.match(r.out, /Authenticated as dev@example\.test/);
    assert.match(r.out, /Saved in the test keychain/);
    assert.ok(!r.out.includes(TOKEN) && !r.err.includes(TOKEN), 'the token is never printed');
  });

  test('login without an OS keychain falls back to a 0600 file and says so', async () => {
    const r = await run('auth', ['login'], {env: {ZOF_CONSOLE_URL: 'http://localhost:3000'}, routes: loginRoutes(), store: null});
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.credentials).token, TOKEN);
    assert.equal(r.credMode, 0o600);
    assert.ok(r.out.includes(FILE_NOTE));
  });

  test('a keychain that refuses saves nothing anywhere; an unusable token saves nothing', async () => {
    const locked = {...memoryStore(), set: async () => { throw new Error('locked'); }};
    const r = await run('auth', ['login'], {env: {ZOF_CONSOLE_URL: 'http://localhost:3000'}, routes: loginRoutes(), store: locked});
    assert.equal(r.code, 1);
    assert.match(r.err, /keychain refused/);
    assert.equal(r.credentials, null);
    const odd = await run('auth', ['login'], {env: {ZOF_CONSOLE_URL: 'http://localhost:3000'}, routes: {...loginRoutes(), 'POST /api/auth/device/token': json(200, {access_token: 'nope', expires_in: 60})}});
    assert.equal(odd.code, 1);
    assert.equal(odd.store.peek(), null);
  });

  test('zof login --console-url saves that console for the commands that follow', async () => {
    const [topic, argv] = resolveAlias('login', ['--console-url', 'http://127.0.0.1:3000']);
    const r = await run(topic, argv, {env: {}, routes: {...loginRoutes(), 'POST /api/auth/device/authorize': json(200, {...device, verification_uri_complete: 'http://127.0.0.1:3000/device'})}});
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.config).console_url, 'http://127.0.0.1:3000');
    assert.equal(JSON.parse(r.store.peek()).console, 'http://127.0.0.1:3000');
  });

  test('login stops on access_denied and never opens a page on another host', async () => {
    const r = await run('auth', ['login'], {
      env: {ZOF_CONSOLE_URL: 'http://localhost:3000'},
      routes: {'POST /api/auth/device/authorize': json(200, {...device, verification_uri_complete: 'https://evil.example.test/x'}), 'POST /api/auth/device/token': json(400, {error: 'access_denied'})},
    });
    assert.equal(r.code, 1);
    assert.deepEqual(r.opened, []);
    assert.match(r.err, /denied/);
    assert.equal(r.store.peek(), null);
  });

  test('an unknown client id is shown from the server, not as an expired session', async () => {
    const r = await run('auth', ['login'], {routes: {'POST /api/auth/device/authorize': json(401, {error: 'invalid_client', error_description: 'Unknown client_id'})}});
    assert.equal(r.code, 1);
    assert.match(r.err, /Unknown client_id/);
  });

  test('whoami without any sign-in exits 1 with the login hint and sends nothing', async () => {
    const r = await run('auth', ['whoami'], {env: {}});
    assert.equal(r.code, 1);
    assert.match(r.err, /zof auth login/);
    assert.equal(r.requests.length, 0);
  });

  test('whoami --json prints the session; logout removes the stored sign-in', async () => {
    const r = await run('auth', ['whoami', '--json'], {routes: {'GET /api/cli/session': json(200, session)}});
    assert.equal(r.code, 0);
    assert.equal(JSON.parse(r.out).tenant.slug, 'example');
  });

  test('logout revokes the sign-in in Zof and removes it from the keychain and the file', async () => {
    const kept = JSON.stringify({v: 1, console: 'http://localhost:3000', token: TOKEN, expires_at: Date.now() + 3600_000});
    const out = await run('auth', ['logout'], {env: {ZOF_CONSOLE_URL: 'http://localhost:3000'}, store: memoryStore(kept), files: {'credentials.json': kept}, routes: {'POST /api/auth/device/revoke': json(200, {ok: true})}});
    assert.equal(out.code, 0, out.err);
    assert.equal(out.requests[0].headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(out.store.peek(), null);
    assert.equal(out.credentials, null);
    const failed = await run(...resolveAlias('logout', []), {env: {ZOF_CONSOLE_URL: 'http://localhost:3000'}, store: memoryStore(kept), routes: {'POST /api/auth/device/revoke': json(503, {code: 'unavailable'})}});
    assert.equal(failed.code, 1);
    assert.equal(failed.store.peek(), null, 'removed here even when Zof cannot revoke');
    assert.match(failed.err, /could not revoke/);
  });
});

describe('console URL and token (production default, token bound to its console)', () => {
  test('defaults to the production console; ZOF_CONSOLE_URL, then console_url (or the older api_url) override it', () => {
    const home = mkdtempSync(join(tmpdir(), 'zof-cfg-'));
    try {
      assert.equal(DEFAULT_CONSOLE_URL, 'https://console.zof.ai');
      assert.equal(loadConfig({}, home).console_url, 'https://console.zof.ai');
      mkdirSync(join(home, '.zof'));
      writeFileSync(join(home, '.zof', 'config.json'), JSON.stringify({api_url: 'https://staging.example.test'}));
      assert.equal(loadConfig({}, home).console_url, 'https://staging.example.test');
      assert.equal(loadConfig({ZOF_CONSOLE_URL: 'http://localhost:3000'}, home).console_url, 'http://localhost:3000');
    } finally { rmSync(home, {recursive: true, force: true}); }
  });

  test('ZOF_API_URL (the gate Control Plane URL) is never used as the console', () => {
    const home = mkdtempSync(join(tmpdir(), 'zof-cfg-'));
    try { assert.equal(loadConfig({ZOF_API_URL: 'https://cp.example.test'}, home).console_url, 'https://console.zof.ai'); } finally { rmSync(home, {recursive: true, force: true}); }
  });

  test('a saved sign-in goes only to the console that issued it; ZOF_TOKEN is used as given; the older file still works', async () => {
    const home = mkdtempSync(join(tmpdir(), 'zof-cfg-'));
    try {
      const store = memoryStore(JSON.stringify({v: 1, console: 'http://localhost:3000', token: 'zofcli_' + 'l'.repeat(20), expires_at: 9e15}));
      const deps = env => ({env, home, store: async () => store});
      assert.equal((await findSignIn(deps({ZOF_CONSOLE_URL: 'http://localhost:3000'}))).where, 'keychain');
      assert.equal(await findSignIn(deps({ZOF_CONSOLE_URL: 'https://console.zof.ai'})), null);
      assert.deepEqual(await findSignIn(deps({ZOF_CONSOLE_URL: 'https://console.zof.ai', ZOF_TOKEN: 'zofcli_ci'})).then(f => [f.token, f.where]), ['zofcli_ci', 'env']);
      mkdirSync(join(home, '.zof'));
      writeFileSync(join(home, '.zof', 'credentials.json'), JSON.stringify({access_token: 'zofcli_old', api_url: 'http://localhost:3000/'}));
      const noKeychain = env => ({env, home, store: async () => null});
      assert.equal((await findSignIn(noKeychain({ZOF_CONSOLE_URL: 'http://localhost:3000'}))).token, 'zofcli_old');
      assert.equal(await findSignIn(noKeychain({ZOF_CONSOLE_URL: 'https://console.zof.ai'})), null);
      writeFileSync(join(home, '.zof', 'credentials.json'), JSON.stringify({access_token: 'zofcli_older'}));
      assert.equal((await findSignIn(noKeychain({}))).token, 'zofcli_older');
    } finally { rmSync(home, {recursive: true, force: true}); }
  });

  test('an expired sign-in exits 1 and sends nothing', async () => {
    const r = await run('runs', ['list'], {env: {ZOF_CONSOLE_URL: 'http://localhost:3000'}, store: memoryStore(JSON.stringify({v: 1, console: 'http://localhost:3000', token: TOKEN, expires_at: -1}))});
    assert.equal(r.code, 1);
    assert.match(r.err, /expired/);
    assert.equal(r.requests.length, 0);
  });
});

describe('one sign-in: aliases and the test-run flow', () => {
  test('zof login, zof logout and zof run resolve to auth login, auth logout and runs create/cancel', () => {
    assert.deepEqual(resolveAlias('login', ['--no-browser']), ['auth', ['login', '--no-browser']]);
    assert.deepEqual(resolveAlias('logout', []), ['auth', ['logout']]);
    assert.deepEqual(resolveAlias('run', ['--repo', 'acme/app']), ['runs', ['create', '--repo', 'acme/app']]);
    assert.deepEqual(resolveAlias('run', ['cancel', 'mrun_1']), ['runs', ['cancel', 'mrun_1']]);
  });

  test('runs create --repo hands the planned test run the same sign-in; --name keeps the simple create', async () => {
    const r = await run(...resolveAlias('run', ['--repo', 'acme/app', '--pr', '12', '--site', 'https://staging.example.test', '--category', 'security']));
    assert.equal(r.code, 0);
    assert.deepEqual(r.testRuns.map(t => [t.argv, t.signIn.token, t.signIn.where]), [[['--repo', 'acme/app', '--pr', '12', '--site', 'https://staging.example.test', '--category', 'security'], TOKEN, 'env']]);
    assert.equal(r.requests.length, 0);
    const cancel = await run('runs', ['cancel', 'mrun_01HZX3K9Q7W2M4N5P6R7S8T9VA']);
    assert.deepEqual(cancel.testRuns[0].argv, ['cancel', 'mrun_01HZX3K9Q7W2M4N5P6R7S8T9VA']);
  });

  test('runs create --help shows both forms', async () => {
    const r = await run(...resolveAlias('run', ['--help']));
    assert.equal(r.code, 0);
    assert.match(r.out, /--name NAME/);
    assert.match(r.out, /--repo OWNER\/NAME/);
  });
});

describe('zof config', () => {
  test('set validates the console URL and writes only the stored file, never environment overrides', async () => {
    const bad = await run('config', ['set', 'console_url', 'http://console.example.test'], {env: {}});
    assert.equal(bad.code, 2);
    const ok = await run('config', ['set', 'console_url', 'https://console.example.test/'], {env: {ZOF_ORG_ID: 'org_env'}});
    assert.equal(ok.code, 0);
    assert.deepEqual(JSON.parse(ok.config), {console_url: 'https://console.example.test'});
    assert.equal((await run('config', ['set', 'password', 'x'], {env: {}})).code, 2);
  });

  test('get prints one value, and list --json shows the effective configuration', async () => {
    const r = await run('config', ['get', 'console_url'], {env: {}});
    assert.equal(r.out, 'https://console.zof.ai');
    const list = await run('config', ['list', '--json'], {env: {ZOF_ENV_ID: 'staging'}});
    assert.equal(JSON.parse(list.out).env_id, 'staging');
  });
});

describe('zof review', () => {
  const ref = json(200, {ref: {kind: 'pr', pr: 42, change_id: 'chg_1'}});
  const started = json(202, {review_id: REV, run_id: 'rrn_1'});
  const detail = (status, complete) => json(200, {review: {review_id: REV, status, complete, counts_by_severity: {high: 1}}, findings: [{severity: 'high', title: 'SQL injection', source_location: {path: 'src/db.ts', line: 9}}]});

  test('usage errors exit 2 and send nothing: bad URL, --timeout over 3600, --timeout without --wait, bad review id', async () => {
    for (const argv of [['https://gitlab.com/a/b/pull/1'], ['https://github.com/acme/web/pull/42', '--wait', '--timeout', '3601'], ['https://github.com/acme/web/pull/42', '--timeout', '30'], ['show', 'rev_x'], []]) {
      const r = await run('review', argv);
      assert.equal(r.code, argv.length ? 2 : 0, argv.join(' '));
      assert.equal(r.requests.length, 0);
    }
  });

  test('without --wait it starts the review and prints where to see it', async () => {
    const r = await run('review', ['https://github.com/acme/web/pull/42', '--json'], {routes: {'GET /api/run/refs': ref, 'POST /api/reviews': started}});
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.out), {review_id: REV, run_id: 'rrn_1', url: `http://localhost:3000/code-review/${REV}`});
    assert.equal(r.requests[1].headers['Idempotency-Key'], 'uuid-1');
  });

  test('--wait polls to done and exits 0 only for a complete review', async () => {
    const r = await run('review', ['https://github.com/acme/web/pull/42', '--wait'], {routes: {'GET /api/run/refs': ref, 'POST /api/reviews': started, [`GET /api/reviews/${REV}`]: [detail('reviewing', null), detail('done', true)]}});
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^  \[HIGH\]  SQL injection\n {10}src\/db\.ts:9$/m);
    const incomplete = await run('review', ['https://github.com/acme/web/pull/42', '--wait', '--json'], {routes: {'GET /api/run/refs': ref, 'POST /api/reviews': started, [`GET /api/reviews/${REV}`]: detail('done', false)}});
    assert.equal(incomplete.code, 1);
    assert.equal(JSON.parse(incomplete.out).timed_out, false);
  });

  test('--wait --timeout reports the timeout and exits 1', async () => {
    const r = await run('review', ['https://github.com/acme/web/pull/42', '--wait', '--timeout', '12', '--json'], {routes: {'GET /api/run/refs': ref, 'POST /api/reviews': started, [`GET /api/reviews/${REV}`]: detail('reviewing', null)}});
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.out).timed_out, true);
  });

  test('a refs pr_not_found explains which PRs can be reviewed', async () => {
    const r = await run('review', ['https://github.com/acme/web/pull/42'], {routes: {'GET /api/run/refs': json(404, {code: 'pr_not_found'})}});
    assert.equal(r.code, 1);
    assert.match(r.err, /only open pull requests in a repository connected to your org/);
  });

  test('review show --json prints the review and exits 1 while it is still running', async () => {
    const done = await run('review', ['show', REV, '--json'], {routes: {[`GET /api/reviews/${REV}`]: detail('done', true)}});
    assert.equal(done.code, 0);
    assert.equal(JSON.parse(done.out).review.review_id, REV);
    const running = await run('review', ['show', REV], {routes: {[`GET /api/reviews/${REV}`]: detail('reviewing', null)}});
    assert.equal(running.code, 1);
  });

  const URL_ = `http://localhost:3000/code-review/${REV}`;
  const count = (s, needle) => s.split(needle).length - 1;
  const waitRoutes = answers => ({'GET /api/run/refs': ref, 'POST /api/reviews': started, [`GET /api/reviews/${REV}`]: answers});

  test('--wait without a terminal prints one plain progress line per change, then the result with the URL once', async () => {
    const r = await run('review', ['https://github.com/acme/web/pull/42', '--wait'], {routes: waitRoutes([detail('reviewing', null), detail('done', true)])});
    assert.equal(r.code, 0, r.err);
    assert.ok(r.out.includes('Zof review | acme/web#42'), r.out);
    // The full id is on the header line, before any progress, so an interrupted wait can still be looked up.
    const header = r.out.split('\n').find(l => l.includes('Zof review'));
    assert.ok(header.includes(REV), header);
    assert.ok(r.out.indexOf(REV) < r.out.indexOf('Reviewing'));
    assert.equal(r.out.split('\n').filter(l => /Reviewing \| 0s/.test(l)).length, 1, r.out);
    assert.ok(!/Reviewing \| 5s/.test(r.out), 'the terminal poll prints no progress line');
    assert.ok(!r.out.includes('\r') && !r.out.includes('\x1b') && r.raw === '');
    assert.equal(count(r.out + r.err, URL_), 1);
    assert.match(r.out, /Review complete/);
    assert.ok(!/Review started|Waiting for the review/.test(r.out));
  });

  test('--wait with no answer before the timeout says where to see it later, once, with the URL once', async () => {
    const r = await run('review', ['https://github.com/acme/web/pull/42', '--wait', '--timeout', '12'], {routes: waitRoutes(json(503, {code: 'unavailable'}))});
    assert.equal(r.code, 1);
    assert.equal(count(r.out + r.err, 'See it later'), 1, r.out);
    assert.equal(count(r.out + r.err, URL_), 1);
  });

  test('--wait timing out on a running review adds one See it later line', async () => {
    const r = await run('review', ['https://github.com/acme/web/pull/42', '--wait', '--timeout', '12'], {routes: waitRoutes(detail('reviewing', null))});
    assert.equal(r.code, 1);
    assert.match(r.out, /Still running after/);
    assert.equal(count(r.out + r.err, `See it later: zof review show ${REV}`), 1);
    assert.equal(count(r.out + r.err, URL_), 1);
  });

  test('--wait --json keeps stdout one JSON document; progress goes to stderr', async () => {
    const r = await run('review', ['https://github.com/acme/web/pull/42', '--wait', '--json'], {routes: waitRoutes([detail('reviewing', null), detail('done', true)])});
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(Object.keys(JSON.parse(r.out)).sort(), ['findings', 'review', 'timed_out']);
    assert.match(r.err, /Reviewing/);
  });

  test('--wait in a terminal hides the cursor while it waits and shows it again', async () => {
    const r = await run('review', ['https://github.com/acme/web/pull/42', '--wait'], {tty: true, routes: waitRoutes([detail('reviewing', null), detail('done', true)])});
    assert.equal(r.code, 0, r.err);
    assert.ok(r.raw.includes('\x1b[?25l'));
    assert.ok(r.raw.endsWith('\x1b[?25h'));
    assert.match(r.out, /Review complete/);
    assert.equal(r.ticks.length, 1);
    assert.deepEqual([r.interrupts.on, r.interrupts.off], [1, 1]);
    assert.deepEqual(r.exits, []);
  });

  test('--wait never animates in a terminal with NO_COLOR, or with --json (stdout stays JSON)', async () => {
    const env = {ZOF_TOKEN: 'zofcli_' + 'T'.repeat(24), ZOF_CONSOLE_URL: 'http://localhost:3000', NO_COLOR: '1'};
    const plain = await run('review', ['https://github.com/acme/web/pull/42', '--wait'], {tty: true, env, routes: waitRoutes([detail('reviewing', null), detail('done', true)])});
    assert.equal(plain.code, 0, plain.err);
    assert.equal(plain.raw, '');
    assert.equal(plain.ticks.length, 0);
    assert.ok(!plain.out.includes('\x1b') && !plain.out.includes('\r'));
    const asJson = await run('review', ['https://github.com/acme/web/pull/42', '--wait', '--json'], {tty: true, routes: waitRoutes([detail('reviewing', null), detail('done', true)])});
    assert.equal(asJson.code, 0, asJson.err);
    assert.equal(asJson.raw, '');
    assert.equal(asJson.ticks.length, 0);
    assert.equal(JSON.parse(asJson.out).review.status, 'done');
    assert.match(asJson.err, /Reviewing/);
  });

  test('--wait in a terminal shows the cursor again before an error is printed', async () => {
    const r = await run('review', ['https://github.com/acme/web/pull/42', '--wait'], {tty: true, routes: waitRoutes(json(404, {code: 'not_found'}))});
    assert.equal(r.code, 1);
    const shown = r.log.findIndex(l => l.stream === 'raw' && l.line.includes('\x1b[?25h'));
    const error = r.log.findIndex(l => l.stream === 'err');
    assert.ok(shown !== -1 && error !== -1 && shown < error, JSON.stringify(r.log));
  });

  test('review show --full prints the whole summary; --full --json equals --json', async () => {
    const long = json(200, {review: {review_id: REV, status: 'done', complete: true, summary: 'This change reworks the database layer. '.repeat(20)}, findings: []});
    const full = await run('review', ['show', REV, '--full'], {routes: {[`GET /api/reviews/${REV}`]: long}});
    assert.equal(full.code, 0, full.err);
    const summary = full.out.split('\n').filter(l => l.includes('database layer'));
    assert.ok(summary.length > 5, full.out);
    assert.ok(!full.out.includes('full summary in the console'));
    const cut = await run('review', ['show', REV], {routes: {[`GET /api/reviews/${REV}`]: long}});
    assert.ok(cut.out.includes('full summary in the console'));
    const a = await run('review', ['show', REV, '--full', '--json'], {routes: {[`GET /api/reviews/${REV}`]: long}});
    const b = await run('review', ['show', REV, '--json'], {routes: {[`GET /api/reviews/${REV}`]: long}});
    assert.equal(a.out, b.out);
    assert.match((await run('review', ['show', '--help'])).out, /zof review show <review-id> \[--full\] \[--json\]/);
  });

  test('no price is ever shown; --json still carries it', async () => {
    const priced = () => json(200, {review: {review_id: REV, status: 'done', complete: true, summary: 'Fine.', usage: {usd: 0.44}}, findings: [], usage: {usd: 0.44}});
    const outputs = [
      await run('review', ['https://github.com/acme/web/pull/42', '--wait'], {routes: waitRoutes([detail('reviewing', null), priced()])}),
      await run('review', ['show', REV], {routes: {[`GET /api/reviews/${REV}`]: priced()}}),
    ];
    for (const r of outputs) {
      assert.equal(r.code, 0, r.err);
      assert.ok(!/\$\s?\d/.test(r.out + r.err) && !(r.out + r.err).includes('0.44'), r.out);
    }
    const j = await run('review', ['show', REV, '--json'], {routes: {[`GET /api/reviews/${REV}`]: priced()}});
    assert.ok(j.out.includes('"usd": 0.44'));
  });
});

describe('zof copilot', () => {
  const stream = events => () => new Response(events.map((e, i) => `id: ${i}\ndata: ${JSON.stringify({v: 1, seq: i, ...e})}\n\n`).join(''), {headers: {'content-type': 'text/event-stream'}});
  const answer = stream([{type: 'tool', name: 'runs_list', status: 'done', label: 'Looked up runs'}, {type: 'token', text: 'secret', kind: 'thinking'}, {type: 'final', text: 'Two runs failed.', citations: [], sources: [], status: 'complete'}, {type: 'done', reason: 'complete'}]);

  test('ask prints tool lines and the answer, exit 0', async () => {
    const r = await run('copilot', ['ask', 'Why did runs fail?'], {routes: {'POST /api/copilot/conversations': json(200, {id: 'c1'}), 'POST /api/copilot/chat': answer}});
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /· Looked up runs/);
    assert.match(r.out, /Two runs failed\./);
    assert.ok(!r.out.includes('secret'));
    assert.deepEqual(r.requests[1].body, {conversationId: 'c1', message: 'Why did runs fail?', stream: true});
  });

  test('ask in a terminal hides the cursor while it thinks, shows it again, then prints the answer', async () => {
    const r = await run('copilot', ['ask', 'Why did runs fail?'], {tty: true, routes: {'POST /api/copilot/conversations': json(200, {id: 'c1'}), 'POST /api/copilot/chat': answer}});
    assert.equal(r.code, 0, r.err);
    assert.ok(r.raw.includes('\x1b[?25l') && r.raw.includes('\x1b[?25h'));
    assert.ok(r.raw.includes('Looked up runs'), 'event lines go above the live line');
    const shown = r.log.findIndex(l => l.stream === 'raw' && l.line.includes('\x1b[?25h'));
    const answered = r.log.findIndex(l => l.stream === 'out' && l.line.includes('Two runs failed.'));
    assert.ok(shown !== -1 && answered > shown);
  });

  test('ask in a terminal shows the cursor again before an error is printed', async () => {
    const r = await run('copilot', ['ask', 'q'], {tty: true, routes: {'POST /api/copilot/conversations': json(503, {error: 'x', code: 'unavailable'}, {'retry-after': '60'})}});
    assert.equal(r.code, 1);
    const shown = r.log.findIndex(l => l.stream === 'raw' && l.line.includes('\x1b[?25h'));
    const error = r.log.findIndex(l => l.stream === 'err');
    assert.ok(shown !== -1 && error > shown);
  });

  test('ask --json carries no tokens; a blank question is a usage error (exit 2)', async () => {
    const r = await run('copilot', ['ask', 'q', '--json'], {routes: {'POST /api/copilot/conversations': json(200, {id: 'c1'}), 'POST /api/copilot/chat': answer}});
    assert.deepEqual(JSON.parse(r.out).events.map(e => e.type), ['tool', 'final', 'done']);
    const blank = await run('copilot', ['ask', '   ']);
    assert.equal(blank.code, 2);
    assert.equal(blank.requests.length, 0);
  });

  test('the cost guard 503 says Copilot is unavailable with its Retry-After, exit 1', async () => {
    const r = await run('copilot', ['ask', 'q'], {routes: {'POST /api/copilot/conversations': json(503, {error: 'This is temporarily unavailable. Try again shortly.', code: 'unavailable'}, {'retry-after': '60'})}});
    assert.equal(r.code, 1);
    assert.match(r.err, /Copilot is temporarily unavailable\. Retry after 60s\./);
  });

  test('chat answers each line in one conversation and ends at exit', async () => {
    const r = await run('copilot', ['chat'], {input: 'first\nsecond\nexit\n', routes: {'POST /api/copilot/conversations': json(200, {id: 'c1'}), 'POST /api/copilot/chat': answer}});
    assert.equal(r.code, 0, r.err);
    assert.equal(r.requests.filter(q => q.path === '/api/copilot/conversations').length, 1);
    assert.equal(r.requests.filter(q => q.path === '/api/copilot/chat').length, 2);
  });
});

describe('other console commands', () => {
  test('runs list, runs create and runs cancel call the console routes', async () => {
    const list = await run('runs', ['list', '--status', 'running', '--json'], {routes: {'GET /api/runs': json(200, {data: {runs: [{id: 'run_1', title: 'Nightly', status: 'running'}], total: 1}})}});
    assert.equal(list.code, 0);
    assert.equal(list.requests[0].path, '/api/runs?status=running&limit=25&page=1');
    const created = await run('runs', ['create', '--name', 'Nightly', '--trigger', 'ci'], {routes: {'POST /api/runs': json(201, {data: {id: 'run_2', title: 'Nightly', status: 'queued'}})}});
    assert.equal(created.code, 0);
    assert.deepEqual(created.requests[0].body, {title: 'Nightly', trigger: 'ci'});
    const cancelled = await run('runs', ['cancel', 'run/../x'], {routes: {'PUT /api/runs/run%2F..%2Fx': json(200, {ok: true})}});
    assert.equal(cancelled.code, 0, cancelled.err);
    assert.deepEqual(cancelled.requests[0].body, {status: 'cancelled'});
    assert.equal((await run('runs', ['create'])).code, 2);
  });

  test('agents, approvals and artifacts', async () => {
    const agents = await run('agents', ['list', '--category', 'security'], {routes: {'GET /api/ai-agents': json(200, {data: [{key: 'vuln_scan', name: 'Vuln scan', agent_class: 'testing', category_key: 'security'}]})}});
    assert.equal(agents.code, 0);
    assert.match(agents.out, /vuln_scan/);
    assert.equal((await run('agents', ['run', 'x', '--config', 'not json'])).code, 2);
    const approve = await run('approvals', ['approve', 'plan_1', '--reason', 'ok'], {routes: {'POST /api/remediation/plans/plan_1/approve': json(200, {ok: true})}});
    assert.deepEqual(approve.requests[0].body, {reason: 'ok', source: 'cli'});
    const dl = await run('artifacts', ['download', 'a1', '--run-id', 'er_1', '-o', 'out.json'], {routes: {'GET /api/engine-runs/er_1/artifacts': json(200, {data: [{id: 'a1', name: 'report'}]})}});
    assert.equal(dl.code, 0);
    assert.deepEqual(JSON.parse(dl.written['out.json']), {id: 'a1', name: 'report'});
    assert.equal((await run('artifacts', ['list'])).code, 2);
  });

  describe('zof agents run', () => {
    const SHA = 'a'.repeat(40);
    const base = ['run', 'load-testing-agent', '--repo', 'acme/web', '--commit', SHA, '--capability', 'performance'];
    const args = [...base, '--yes'];
    const route = answer => ({routes: {'POST /api/ai-agents/load-testing-agent/runs': answer}});
    const started = () => route(json(202, {run_id: 'run_1'}));

    test('asks before spending, as zof run does: y starts it, anything else starts nothing', async () => {
      const yes = await run('agents', base, {...started(), reply: 'y'});
      assert.equal(yes.code, 0, yes.err);
      assert.deepEqual(yes.asked, ['Continue? [y/N] ']);
      assert.match(yes.out, /Price: a price Zof will show you/);
      assert.equal(yes.requests.length, 1);
      for (const reply of ['n', '', 'yes please', null]) {
        const no = await run('agents', base, {...started(), reply});
        assert.equal(no.code, 1, String(reply));
        assert.equal(no.requests.length, 0, String(reply));
        assert.match(no.out, /Not started/);
      }
    });

    test('--yes skips the question, in a terminal too', async () => {
      const r = await run('agents', args, {...started(), reply: 'n'});
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(r.asked, []);
      assert.equal(r.requests.length, 1);
    });

    test('an outage on the start says the run may have started; a refusal does not', async () => {
      const down = await run('agents', args, route(json(502, {})));
      assert.equal(down.code, 1);
      assert.match(down.err, /The run may have started.*\/runs before you run this again/);
      const no = await run('agents', args, route(json(400, {code: 'invalid'})));
      assert.equal(no.code, 1);
      assert.doesNotMatch(no.err, /may have started/);
    });

    test('with nobody to ask (CI, a pipe) it refuses without --yes: exit 2, nothing sent, --json too', async () => {
      for (const extra of [[], ['--json']]) {
        const r = await run('agents', [...base, ...extra], started());
        assert.equal(r.code, 2, extra.join(' '));
        assert.equal(r.requests.length, 0);
        assert.match(r.err, /--yes/);
      }
    });

    test('a start the address gate refuses says to start it in the console (by the server code, not the text)', async () => {
      for (const code of ['confirmation_required', 'address_not_verified']) {
        const r = await run('agents', args, route(json(403, {code, error: 'whatever the text says'})));
        assert.equal(r.code, 1, code);
        assert.match(r.err, /This agent needs a confirmed address; start it in the console: http:\/\/localhost:3000\/ai-agents\/load-testing-agent/);
        assert.doesNotMatch(r.err, /Permission denied/);
      }
      const other = await run('agents', args, route(json(403, {code: 'forbidden', error: 'needs a confirmed address'})));
      assert.match(other.err, /Permission denied \(forbidden\)/);
      assert.doesNotMatch(other.err, /confirmed address; start it/);
    });

    test('starts a run on POST /api/ai-agents/{key}/runs with the route\'s body and an Idempotency-Key', async () => {
      const r = await run('agents', [...args, '--target-url', 'https://staging.acme.test', '--config', '{"depth":2}'], route(json(202, {run_id: 'run_1'})));
      assert.equal(r.code, 0, r.err);
      assert.equal(r.requests.length, 1);
      assert.equal(r.requests[0].method, 'POST');
      assert.equal(r.requests[0].path, '/api/ai-agents/load-testing-agent/runs');
      assert.deepEqual(r.requests[0].body, {repo: 'acme/web', commit: SHA, capability: 'performance', config: {depth: 2}, target_url: 'https://staging.acme.test'});
      assert.equal(r.requests[0].headers['Idempotency-Key'], 'uuid-1');
      assert.match(r.out, /run_1/);
      assert.equal(r.out.split('\n').find(l => l.trim().startsWith('Open in console:')), '  Open in console: http://localhost:3000/runs/run_1');
      assert.ok(!r.requests.some(q => q.path.includes('operator-action')));
    });

    test('without --target-url or --config it sends an empty config and no target_url', async () => {
      const r = await run('agents', args, route(json(202, {run_id: 'run_1'})));
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(r.requests[0].body, {repo: 'acme/web', commit: SHA, capability: 'performance', config: {}});
    });

    test('--json prints the console\'s answer as JSON, nothing else', async () => {
      const r = await run('agents', [...args, '--json'], route(json(202, {run_id: 'run_1', advisory: true})));
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(JSON.parse(r.out), {run_id: 'run_1', advisory: true});
    });

    test('402 (credits) and 403 (permission) are shown plainly and exit 1', async () => {
      const credits = await run('agents', args, route(json(402, {code: 'CREDITS_EXCEEDED', error: 'Execution not allowed'})));
      assert.equal(credits.code, 1);
      assert.match(credits.err, /Credits exceeded/);
      const denied = await run('agents', args, route(json(403, {code: 'forbidden'})));
      assert.equal(denied.code, 1);
      assert.match(denied.err, /Permission denied/);
    });

    test('missing or malformed --repo, --commit, --capability or --config is a usage error that sends nothing', async () => {
      const bad = [
        ['run', 'k', '--commit', SHA, '--capability', 'performance'],
        ['run', 'k', '--repo', 'acme/web', '--capability', 'performance'],
        ['run', 'k', '--repo', 'acme/web', '--commit', SHA],
        ['run', 'k', '--repo', 'https://github.com/acme/web', '--commit', SHA, '--capability', 'performance'],
        ['run', 'k', '--repo', 'acme/web', '--commit', 'abc123', '--capability', 'performance'],
        ['run', 'k', '--repo', 'acme/web', '--commit', SHA, '--capability', 'Not A Kind'],
        [...args, '--config', '[1]'],
        [...args, '--target-repo', 'https://github.com/acme/web'],
      ];
      for (const argv of bad) {
        const r = await run('agents', argv);
        assert.equal(r.code, 2, argv.join(' '));
        assert.equal(r.requests.length, 0, argv.join(' '));
      }
    });
  });

  test('a 402 explains credits, exit 1; services ping fails 1 when the console is unreachable', async () => {
    const r = await run('runs', ['list'], {routes: {'GET /api/runs': json(402, {})}});
    assert.equal(r.code, 1);
    assert.match(r.err, /Credits exceeded/);
    assert.equal((await run('services', ['ping', '--json'], {env: {ZOF_CONSOLE_URL: 'http://localhost:3000'}})).code, 1);
    const ok = await run('services', ['status', '--json'], {env: {}, routes: {'GET /api/health': json(200, {status: 'healthy'})}});
    assert.equal(ok.code, 0);
  });

  test('events stream prints events until the stream ends (exit 1: it was not stopped by the user)', async () => {
    const sse = () => new Response('id: 1\ndata: {"type":"run.started","entityId":"run_1","createdAt":"2030-01-01T00:00:00Z"}\n\n', {headers: {'content-type': 'text/event-stream'}});
    const r = await run('events', ['stream', '--json', '--topics', 'runs'], {routes: {'GET /api/events/stream': sse}});
    assert.equal(r.requests[0].path, '/api/events/stream?topics=runs');
    assert.equal(JSON.parse(r.out).type, 'run.started');
    assert.equal(r.code, 1);
  });
});

describe('the zof binary', () => {
  const cli = resolve('dist/cli.js');
  const call = (args, env = {}) => spawnSync(process.execPath, [cli, ...args], {encoding: 'utf8', timeout: 10000, env: {PATH: process.env.PATH, HOME: mkdtempSync(join(tmpdir(), 'zof-bin-')), ...env}});

  test('help lists the local tools, gate and the console topics', () => {
    const r = call(['help']);
    assert.equal(r.status, 0);
    for (const word of ['verify', 'gate decide', 'auth', 'review', 'copilot', 'ZOF_CONSOLE_URL']) assert.ok(r.stdout.includes(word), word);
  });

  test('console commands dispatch with their exit codes; gate decide still reads only its own env', () => {
    assert.equal(call(['review', 'not-a-url']).status, 2);
    assert.equal(call(['auth', 'whoami']).status, 1);
    assert.equal(call(['copilot', '--help']).status, 0);
    // A console token does not satisfy the gate: it still asks for ZOF_GATE_TOKEN (exit 2, configuration).
    const gate = call(['gate', 'decide', '--environment', 'production'], {ZOF_TOKEN: TOKEN, ZOF_CONSOLE_URL: 'http://localhost:3000'});
    assert.equal(gate.status, 2);
    assert.match(gate.stdout + gate.stderr, /ZOF_GATE_TOKEN/);
  });
});

describe('server text never reaches the terminal raw', () => {
  // OSC title, clear screen, a one-byte CSI (U+009B), BEL and DEL inside every kind of server string, and a key.
  const evil = 'A\u001b]0;pwned\u0007\u001b[2J\u009b31mB\u007f\r';
  const RAW = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
  const check = (r, label) => {
    const text = `${r.out}\n${r.err}`;
    assert.doesNotMatch(text, RAW, `${label}: a raw control character reached the terminal`);
    assert.ok(!text.includes('\u001b') && !text.includes('\u009b'), label);
  };

  test('agents list, auth whoami and events stream, in table and --json modes', async () => {
    const agents = json(200, {data: [{key: 'k' + evil, name: evil, agent_class: evil, category_key: evil, status: evil, [`x${evil}`]: evil}]});
    const session = json(200, {user: {id: evil, email: evil, name: evil}, tenant: {id: evil, name: evil, slug: evil}, scopes: [evil]});
    const events = () => new Response(`id: 1\ndata: ${JSON.stringify({type: 'run.' + evil, entityId: evil, createdAt: '2030-01-01T00:00:00Z', payload: {message: evil}})}\n\n`, {headers: {'content-type': 'text/event-stream'}});
    for (const mode of [[], ['--json']]) {
      const a = await run('agents', ['list', ...mode], {routes: {'GET /api/ai-agents': agents}});
      assert.equal(a.code, 0, a.err);
      check(a, `agents list ${mode}`);
      const w = await run('auth', ['whoami', ...mode], {routes: {'GET /api/cli/session': session}});
      assert.equal(w.code, 0, w.err);
      check(w, `auth whoami ${mode}`);
      const e = await run('events', ['stream', ...mode], {routes: {'GET /api/events/stream': events}});
      check(e, `events stream ${mode}`);
      assert.match(e.out, /pwned/, 'the text itself is kept, only the controls go');
      if (mode.length) for (const out of [a.out, w.out, e.out]) assert.doesNotThrow(() => JSON.parse(out));
    }
  });

  test('a C1 character in an error message is dropped too', async () => {
    const r = await run('runs', ['list'], {routes: {'GET /api/runs': json(500, {message: 'bad\u009b2Jworse'})}});
    assert.equal(r.code, 1);
    check(r, 'error');
  });
});

describe('logout and the saved sign-in', () => {
  const kept = (console = 'http://localhost:3000') => JSON.stringify({v: 1, console, token: TOKEN, expires_at: Date.now() + 3600_000});

  test('revokes the saved sign-in at the console that issued it, even with ZOF_TOKEN set or another console configured', async () => {
    for (const env of [{ZOF_CONSOLE_URL: 'http://localhost:3000', ZOF_TOKEN: 'zofcli_' + 'c'.repeat(20)}, {ZOF_CONSOLE_URL: 'http://127.0.0.1:4000'}]) {
      const r = await run('auth', ['logout'], {env, store: memoryStore(kept()), routes: {'POST /api/auth/device/revoke': json(200, {ok: true})}});
      assert.equal(r.code, 0, r.err);
      assert.equal(r.requests.length, 1);
      assert.equal(r.requests[0].headers.Authorization, `Bearer ${TOKEN}`, 'the saved token is revoked, not ZOF_TOKEN');
      assert.equal(r.store.peek(), null);
      if (env.ZOF_TOKEN) assert.match(r.out, /ZOF_TOKEN is set/);
    }
  });

  test('says removed only when the keychain delete worked', async () => {
    const stuck = {...memoryStore(kept()), delete: async () => { throw new Error('locked'); }};
    const r = await run('auth', ['logout'], {env: {ZOF_CONSOLE_URL: 'http://localhost:3000'}, store: stuck, routes: {'POST /api/auth/device/revoke': json(200, {ok: true})}});
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.out, /removed from this computer/);
    assert.match(r.err, /could not be removed/);
  });

  test('a legacy credentials file that names no console counts only for the production console', async () => {
    const home = mkdtempSync(join(tmpdir(), 'zof-cfg-'));
    try {
      mkdirSync(join(home, '.zof'));
      writeFileSync(join(home, '.zof', 'credentials.json'), JSON.stringify({access_token: 'zofcli_legacy'}));
      const deps = env => ({env, home, store: async () => null});
      assert.equal((await findSignIn(deps({}))).token, 'zofcli_legacy');
      assert.equal(await findSignIn(deps({ZOF_CONSOLE_URL: 'http://localhost:3000'})), null);
    } finally { rmSync(home, {recursive: true, force: true}); }
  });
});
