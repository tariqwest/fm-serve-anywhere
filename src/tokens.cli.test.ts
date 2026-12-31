// End-to-end argument tests against a fake `fm` that parses argv the way
// Swift ArgumentParser does: dash-leading values are options, `--` ends option
// parsing, `-h/--help` prints help and exits 0, and a piped stdin is read when
// no positional prompt is given. Regression for the map-reduce fallback
// failing live with "Missing value for '-i <instructions>'" and friends.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { countTokens } from './tokens.js';

const FAKE_FM = `#!/usr/bin/env bun
const HELP = 'OVERVIEW: Count the tokens in a prompt, instructions, or transcript.\\n\\nUSAGE: fm count-tokens ...\\n';
const args = process.argv.slice(2);
if (args[0] !== 'count-tokens') { console.error('Error: unknown subcommand'); process.exit(64); }
let instructions; let prompt; let positionalOnly = false; let quiet = false;
for (let i = 1; i < args.length; i++) {
  const a = args[i];
  if (!positionalOnly && a === '--') { positionalOnly = true; continue; }
  if (!positionalOnly && (a === '-h' || a === '--help')) { console.log(HELP); process.exit(0); }
  // Equals form: the value is part of the option token, so dash-leading
  // values parse fine (verified against /usr/bin/fm).
  if (!positionalOnly && a.startsWith('--instructions=')) { instructions = a.slice('--instructions='.length); continue; }
  if (!positionalOnly && a.startsWith('--image=')) { continue; }
  if (!positionalOnly && a.startsWith('--transcript=')) { continue; }
  if (!positionalOnly && (a === '-i' || a === '--instructions')) {
    const v = args[++i];
    if (v === undefined || (!positionalOnly && v.startsWith('-'))) {
      console.error("Error: Missing value for '-i <instructions>'"); process.exit(64);
    }
    instructions = v; continue;
  }
  if (!positionalOnly && (a === '-q' || a === '--quiet')) { quiet = true; continue; }
  if (!positionalOnly && a.startsWith('-')) {
    console.error("Error: Unknown option '" + a + "'"); process.exit(64);
  }
  if (prompt !== undefined) { console.error("Error: Unexpected argument '" + a + "'"); process.exit(64); }
  prompt = a;
}
if (prompt === undefined && !process.stdin.isTTY) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  prompt = Buffer.concat(chunks).toString('utf8');
}
// The real fm rejects blank input ("Missing prompt", exit 1) whether it
// arrived as a positional or via stdin, but counts it when instructions are
// present. With an inherited non-pipe stdin and no prompt it blocks forever.
if (prompt !== undefined && prompt.trim() === '') {
  if (instructions === undefined) {
    if (process.stdin.isTTY) { await new Promise(() => {}); }
    console.error('Error: Missing prompt. Provide a positional prompt, --text, or --image option.');
    process.exit(1);
  }
  prompt = '';
}
if (prompt === undefined && instructions === undefined) { console.log(HELP); process.exit(0); }
const text = (instructions ?? '') + (prompt ?? '');
console.log(Math.max(1, Math.ceil(text.length / 4)));
`;

const EXTRACT_INSTRUCTIONS =
  'You extract facts from one excerpt of a longer conversation. List every fact that could help with the current request, one per line.';

let dir: string;
let originalPath: string | undefined;
let originalFmBin: string | undefined;
let originalFmBinPath: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'fake-fm-cli-'));
  const fm = join(dir, 'fm');
  writeFileSync(fm, FAKE_FM);
  chmodSync(fm, 0o755);
  originalPath = process.env.PATH;
  originalFmBin = process.env.FM_BIN;
  originalFmBinPath = process.env.FM_BIN_PATH;
  process.env.PATH = `${dir}:${process.env.PATH ?? ''}`;
  delete process.env.FM_BIN;
  delete process.env.FM_BIN_PATH;
});

afterAll(() => {
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  if (originalFmBin !== undefined) process.env.FM_BIN = originalFmBin;
  if (originalFmBinPath !== undefined) process.env.FM_BIN_PATH = originalFmBinPath;
  rmSync(dir, { recursive: true, force: true });
});

function expectedCount(text: string, instructions?: string): number {
  return Math.max(1, Math.ceil(((instructions ?? '') + text).length / 4));
}

// A hang must fail the test fast instead of stalling the suite (the live
// empty-prompt probe had to be killed after 190 s).
function within<T>(ms: number, promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`countTokens did not settle within ${ms}ms (hang)`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

const BLANK_TIMEOUT_MS = 3000;

describe('countTokens against an argument-parsing fm', () => {
  it('counts a plain prompt', async () => {
    const result = await countTokens('What is Swift?');
    expect(result.count).toBe(expectedCount('What is Swift?'));
  });

  it('counts a multiline prompt with instructions (map-reduce excerpt shape)', async () => {
    const prompt = 'Current request:\nWhich bay is asset FL-207 parked in?\n\nExcerpt:\nuser: Load the asset register.\n\nFacts:';
    const result = await countTokens(prompt, { instructions: EXTRACT_INSTRUCTIONS });
    expect(result.count).toBe(expectedCount(prompt, EXTRACT_INSTRUCTIONS));
  });

  it('counts a prompt whose first line starts with a dash (map-reduce summary)', async () => {
    const prompt = '- "asset": "FL-307"\n- "bay": "H17"\n- "status": "in service"';
    const result = await countTokens(prompt, { instructions: EXTRACT_INSTRUCTIONS });
    expect(result.count).toBe(expectedCount(prompt, EXTRACT_INSTRUCTIONS));
  });

  it('counts a prompt that looks like the instructions flag', async () => {
    const prompt = '-i is a flag';
    const result = await countTokens(prompt);
    expect(result.count).toBe(expectedCount(prompt));
  });

  it('counts a prompt that looks like a long option', async () => {
    const prompt = '--model pcc';
    const result = await countTokens(prompt, { instructions: EXTRACT_INSTRUCTIONS });
    expect(result.count).toBe(expectedCount(prompt, EXTRACT_INSTRUCTIONS));
  });

  it('counts a prompt that is exactly the help flag', async () => {
    const prompt = '--help';
    const result = await countTokens(prompt);
    expect(result.count).toBe(expectedCount(prompt));
  });

  it('counts a single-dash prompt', async () => {
    const prompt = '-';
    const result = await countTokens(prompt);
    expect(result.count).toBe(expectedCount(prompt));
  });

  it('counts a dash-leading multiline prompt without instructions', async () => {
    const prompt = '- first fact\n- second fact';
    const result = await countTokens(prompt);
    expect(result.count).toBe(expectedCount(prompt));
  });

  it('passes instructions through verbatim alongside a dash-leading prompt', async () => {
    const prompt = '- fact one\n- fact two';
    const result = await countTokens(prompt, { instructions: EXTRACT_INSTRUCTIONS });
    expect(result.count).toBe(expectedCount(prompt, EXTRACT_INSTRUCTIONS));
  });

  it('returns 0 for an empty prompt without hanging', async () => {
    const result = await within(BLANK_TIMEOUT_MS, countTokens(''));
    expect(result.count).toBe(0);
  });

  it('returns 0 for a whitespace-only prompt without hanging', async () => {
    const result = await within(BLANK_TIMEOUT_MS, countTokens(' \n\t'));
    expect(result.count).toBe(0);
  });

  it('counts instructions alone when the prompt is empty (real fm counts the framed request)', async () => {
    const result = await within(BLANK_TIMEOUT_MS, countTokens('', { instructions: EXTRACT_INSTRUCTIONS }));
    expect(result.count).toBe(expectedCount('', EXTRACT_INSTRUCTIONS));
  });

  it('counts instructions alone when the prompt is whitespace-only', async () => {
    const result = await within(BLANK_TIMEOUT_MS, countTokens(' \n', { instructions: EXTRACT_INSTRUCTIONS }));
    expect(result.count).toBe(expectedCount('', EXTRACT_INSTRUCTIONS));
  });

  it('counts dash-leading instructions with a plain prompt (sweep finding)', async () => {
    const instructions = '- Project ORBIT-7: list facts one per line\n- p99 latency: 812 ms';
    const result = await countTokens('What is Swift?', { instructions });
    expect(result.count).toBe(expectedCount('What is Swift?', instructions));
  });

  it('counts dash-leading instructions with a dash-leading prompt', async () => {
    const instructions = '- answer in bullets';
    const prompt = '- fact one\n- fact two';
    const result = await countTokens(prompt, { instructions });
    expect(result.count).toBe(expectedCount(prompt, instructions));
  });

  it('counts dash-leading instructions alone when the prompt is empty (framed count preserved)', async () => {
    const instructions = '- Project ORBIT-7: be terse';
    const result = await within(BLANK_TIMEOUT_MS, countTokens('', { instructions }));
    expect(result.count).toBe(expectedCount('', instructions));
  });

  it('counts instructions that look like the instructions flag', async () => {
    const instructions = '-i';
    const result = await countTokens('hello', { instructions });
    expect(result.count).toBe(expectedCount('hello', instructions));
  });

  it('counts instructions that look like the help flag', async () => {
    const instructions = '--help';
    const result = await countTokens('hello', { instructions });
    expect(result.count).toBe(expectedCount('hello', instructions));
  });

  it('counts dash-leading instructions with no prompt text at all (whitespace prompt)', async () => {
    const instructions = '- lead dash';
    const result = await within(BLANK_TIMEOUT_MS, countTokens(' \n', { instructions }));
    expect(result.count).toBe(expectedCount('', instructions));
  });
});
