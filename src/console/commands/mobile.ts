import {openAsBlob} from 'node:fs';
import {stat} from 'node:fs/promises';
import {basename, extname} from 'node:path';
import {ApiClient, ApiError, consoleOrigin, stripControl} from '../api.js';
import {UsageError} from '../args.js';
import {required, seg, type Command, type Ctx} from '../context.js';
import {formatJson} from '../output.js';

const route = '/api/v1/mobile-tests';
const checking = new Set(['queued', 'preparing', 'running', 'reporting']);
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

async function waitForMobileTest(ctx: Ctx, client: ApiClient, runId: string): Promise<Summary> {
  const pollMs = 3000;
  let retries = 0;
  for (;;) {
    let result: Summary;
    try {
      result = await client.get(`${route}/${seg(runId)}`);
    } catch (error) {
      // Only a read is safe to retry after a lost reply.
      if (!(error instanceof ApiError) || !error.transient || retries >= 3) throw error;
      retries++;
      await ctx.deps.sleep(Math.max(pollMs, (error.retryAfterS ?? 0) * 1000));
      continue;
    }
    if (result?.runId !== runId) throw new Error('The console returned a different run.');
    if (!checking.has(result.status)) return result;
    retries = 0;
    await ctx.deps.sleep(pollMs);
  }
}

export const mobileTest: Command = {
  usage: 'zof mobile test <app.apk|app.aab> [--goal "..."]... [--wait] [--fail-on-issues] [--json]',
  summary: 'Upload an Android build and print its console link. --fail-on-issues waits and exits 1 for findings. A check that could not finish exits 2.',
  args: ['app'],
  flags: {goal: {kind: 'strings'}, wait: {kind: 'bool'}, 'fail-on-issues': {kind: 'bool'}},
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
      const result = await waitForMobileTest(ctx, client, run.runId);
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
