import {openAsBlob} from 'node:fs';
import {stat} from 'node:fs/promises';
import {basename, extname} from 'node:path';
import {ApiClient, ApiError, consoleOrigin, stripControl} from '../api.js';
import {UsageError} from '../args.js';
import {required, seg, type Command, type Ctx} from '../context.js';
import {formatJson} from '../output.js';

const route = '/api/v1/mobile-tests';
const checking = new Set(['queued', 'building', 'preparing', 'running', 'reporting']);
const DEFAULT_TIMEOUT_S = 1800;
const MAX_TIMEOUT_S = 21600;
const READ_RETRIES = 3;
const outcomes = new Map([
  ['passed', 'No issues found'], ['failed', 'Issues found'],
  ['error', "Couldn't check"], ['cancelled', "Couldn't check"],
]);

async function buildFile(path: string): Promise<Blob> {
  if (!['.apk', '.aab'].includes(extname(path).toLowerCase())) throw new UsageError('Choose an Android .apk or .aab file.');
  try {
    if ((await stat(path)).isFile()) return await openAsBlob(path, {type: 'application/octet-stream'});
  } catch { /* Same actionable message for missing and unreadable files. */ }
  throw new UsageError('The Android build must be a readable file.');
}

interface Summary {runId: string; status: string; findings: {title: string}[]}

const stillRunning = (timeoutS: number) =>
  new Error(`The run did not finish within ${timeoutS} seconds. It may still be running; open it in Zof to see the result.`);

async function waitForMobileTest(ctx: Ctx, client: ApiClient, runId: string, timeoutS: number): Promise<Summary> {
  const pollMs = 3000;
  const {now, sleep} = ctx.deps;
  const deadline = now() + timeoutS * 1000;
  let retries = 0;
  for (;;) {
    let result: Summary;
    try {
      result = await client.get(`${route}/${seg(runId)}`, {timeout: Math.max(1, Math.min(30_000, deadline - now()))});
    } catch (error) {
      // Only a read is safe to retry after a lost reply.
      if (!(error instanceof ApiError) || !error.transient) throw error;
      if (retries >= READ_RETRIES) {
        throw new Error(`${error.message.replace(/\.$/, '')} after ${READ_RETRIES} retries. The run may still be going; open it in Zof to see the result.`);
      }
      const delay = Math.max(pollMs * 2 ** retries, (error.retryAfterS ?? 0) * 1000);
      retries++;
      if (now() + delay >= deadline) throw stillRunning(timeoutS);
      await sleep(delay);
      continue;
    }
    if (result?.runId !== runId) throw new Error('The console returned a different run.');
    if (!checking.has(result.status)) return result;
    retries = 0;
    const remaining = deadline - now();
    if (remaining <= 0) throw stillRunning(timeoutS);
    await sleep(Math.min(pollMs, remaining));
    if (now() >= deadline) throw stillRunning(timeoutS);
  }
}

export const mobileTest: Command = {
  usage: 'zof mobile test <app.apk|app.aab> [--goal "..."]... [--wait] [--fail-on-issues] [--timeout SECONDS] [--json]',
  summary: `Upload an Android build and print its console link. --fail-on-issues waits and exits 1 for findings. A check that could not finish, or a run still going after --timeout (default ${DEFAULT_TIMEOUT_S}), exits 2.`,
  args: ['app'],
  flags: {goal: {kind: 'strings'}, wait: {kind: 'bool'}, 'fail-on-issues': {kind: 'bool'}, timeout: {kind: 'int', min: 1, max: MAX_TIMEOUT_S}},
  async run(ctx, p) {
    const path = required(p, 0, 'Android build');
    const file = await buildFile(path);
    const form = new FormData();
    if (Array.isArray(p.flags.goal)) {
      for (const goal of p.flags.goal) {
        if (!goal.trim()) throw new UsageError('--goal needs a nonempty goal.');
        form.append('goal', goal);
      }
    }
    form.append('file', file, basename(path));
    const failOnIssues = p.flags['fail-on-issues'] === true;
    const wait = p.flags.wait === true || failOnIssues;
    if (p.flags.timeout !== undefined && !wait) throw new UsageError('--timeout only applies with --wait or --fail-on-issues.');
    const timeoutS = (p.flags.timeout as number | undefined) ?? DEFAULT_TIMEOUT_S;
    try {
      const key = ctx.deps.env.ZOF_API_KEY;
      const client = key ? new ApiClient({...ctx.client().settings, token: key}) : await ctx.authed();
      const started = await client.post<{runId: string; url: string}>(route, form, {timeout: 10 * 60_000});
      if (!started || typeof started.runId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(started.runId) || typeof started.url !== 'string') {
        throw new Error('The console returned an invalid run.');
      }
      // A company alias can return the canonical console link. Poll the original client, never this display URL.
      const url = new URL(started.url, consoleOrigin(client.baseUrl));
      consoleOrigin(url.origin);
      if (url.pathname !== `/mobile-tests/${started.runId}` || url.username || url.password) throw new Error('The console returned an invalid run link.');
      const run = {runId: started.runId, url: url.href};
      if (!wait) {
        ctx.o.out(ctx.json ? formatJson(run) : run.url);
        return 0;
      }

      (ctx.json ? ctx.o.err : ctx.o.out)(run.url);
      const result = await waitForMobileTest(ctx, client, run.runId, timeoutS);
      const outcome = outcomes.get(result.status);
      if (!outcome || !Array.isArray(result.findings) || result.findings.some(f => typeof f?.title !== 'string')) {
        throw new Error('The console returned an invalid mobile test summary.');
      }
      if (ctx.json) ctx.o.out(formatJson({...run, status: result.status, findings: result.findings}));
      else {
        ctx.o.out(outcome);
        for (const finding of result.findings) ctx.o.out(`  - ${stripControl(finding.title)}`);
      }
      if (result.status === 'failed') return failOnIssues ? 1 : 0;
      return result.status === 'passed' ? 0 : 2;
    } catch (error) {
      ctx.o.err(`Couldn't check: ${stripControl(error instanceof Error ? error.message : 'The console was unavailable.')}`);
      return 2;
    }
  },
};
