import {createInterface} from 'node:readline/promises';

/** One line from the person at the terminal, or null when they cancel (Ctrl-C) or close it (Ctrl-D). */
export async function askLine(question: string): Promise<string | null> {
  const rl = createInterface({input: process.stdin, output: process.stderr});
  const stop = new AbortController();
  rl.once('SIGINT', () => stop.abort());
  // Older Node 22 never settles a question whose prompt closed, and the process would then end with exit 0.
  const closed = new Promise<null>(resolve => rl.once('close', () => resolve(null)));
  let answer: string | null = null;
  try { answer = await Promise.race([rl.question(question, {signal: stop.signal}), closed]); } catch { /* cancelled */ } finally { rl.close(); }
  if (answer === null) process.stderr.write('\n');
  return answer;
}
