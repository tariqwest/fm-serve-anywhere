import { spawn } from 'child_process';
import type { TokenCountOptions, TokenCountResult } from './types.js';

export async function countTokens(prompt: string, options: TokenCountOptions = {}): Promise<TokenCountResult> {
  // fm rejects blank prompts ("Missing prompt") and, when stdin is an
  // inherited non-pipe handle, blocks reading it forever. An empty reply is
  // zero tokens; with instructions, fm counts the framed request on its own.
  if (prompt.trim() === '') {
    if (!options.instructions) return { count: 0 };
    prompt = '';
  }
  const viaStdin = prompt.startsWith('-');
  const args = buildTokenCountArgs(prompt, options, viaStdin);
  const child = spawn('fm', args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';

  child.stdin!.on('error', () => {});
  child.stdin!.end(viaStdin ? prompt : undefined);

  child.stdout!.on('data', (d: Buffer) => { stdout += d.toString(); });
  child.stderr!.on('data', (d: Buffer) => { stderr += d.toString(); });

  return new Promise((resolve, reject) => {
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || `fm exited with code ${code}`));
      } else {
        try {
          const count = parseTokenCount(stdout.trim());
          resolve({ count });
        } catch (err) {
          reject(err);
        }
      }
    });
  });
}

function buildTokenCountArgs(prompt: string, opts: TokenCountOptions, viaStdin: boolean): string[] {
  const args = ['count-tokens'];
  // Values ride the `--option=value` equals form: ArgumentParser treats the
  // value as part of the option token, so dash-leading instructions (e.g.
  // bulleted system prompts) and dash-leading paths parse as values.
  if (opts.instructions) args.push(`--instructions=${opts.instructions}`);
  if (opts.image) args.push(`--image=${opts.image}`);
  if (opts.transcript) args.push(`--transcript=${opts.transcript}`);
  args.push('--quiet');
  // fm parses the positional prompt with Swift ArgumentParser, so a
  // dash-leading prompt must not go through argv at all: it is piped to
  // stdin, which fm reads when no positional prompt is given. `--` still
  // terminates option parsing for every other prompt.
  if (!viaStdin) args.push('--', prompt);
  return args;
}

function parseTokenCount(output: string): number {
  if (!/^\d+$/.test(output)) throw new Error(`Failed to parse token count: "${output}"`);
  return Number(output);
}
