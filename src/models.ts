import { spawn } from 'node:child_process';
import { resolveFmBin } from './config.js';
import { transportGetAvailableModels } from './transport.js';
import type { FmModel, ModelAvailability, QuotaStatus, QuotaUsage } from './types.js';

interface FmCommandResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

function runFmCommand(args: string[]): Promise<FmCommandResult> {
  const fmBin = resolveFmBin();
  const child = spawn(fmBin, args);
  let stdout = '';
  let stderr = '';

  child.stdout.on('data', (d: Buffer) => {
    stdout += d.toString();
  });
  child.stderr.on('data', (d: Buffer) => {
    stderr += d.toString();
  });

  return new Promise((resolve, reject) => {
    // spawn reports a missing or unexecutable binary asynchronously via
    // 'error'; without a listener Node treats it as an uncaught exception
    // and kills the process instead of rejecting the caller.
    child.on('error', (err) => {
      reject(new Error(`failed to spawn ${fmBin}: ${err.message}`));
    });
    child.on('close', (code) => {
      resolve({ stdout: stdout.trim(), stderr: stderr.trim(), code });
    });
  });
}

/** Report availability from Terminal-hosted fm serve. */
export async function getAvailableModels(model?: FmModel): Promise<ModelAvailability[]> {
  return transportGetAvailableModels(model);
}

/**
 * Report per-model quota usage from `fm quota-usage`.
 *
 * The CLI exits non-zero when PCC is unavailable but still prints a status for
 * each model, so parseable output wins over the exit code. An error is thrown
 * only when there is nothing to report.
 */
export async function getQuotaUsage(model?: FmModel): Promise<QuotaUsage[]> {
  const args = ['quota-usage'];
  if (model) args.push('--model', model);
  const result = await runFmCommand(args);
  const usage = parseQuotaUsage(result.stdout);
  if (usage.length > 0) return usage;
  throw new Error(
    result.stderr || result.stdout || `fm exited with code ${result.code ?? 'unknown'}`,
  );
}

function parseQuotaUsage(output: string): QuotaUsage[] {
  const results: QuotaUsage[] = [];
  for (const line of output.split('\n')) {
    const match = line.match(/^\s*(system|pcc):\s*(.+)$/i);
    if (match) {
      const usage = stripAnsi(match[2]).trim();
      results.push({
        model: match[1].toLowerCase() as FmModel,
        usage,
        status: quotaStatus(usage),
      });
    }
  }
  return results;
}

/** `fm` colorizes status text when attached to a TTY-like stream. */
function stripAnsi(value: string): string {
  return value.replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '');
}

function quotaStatus(usage: string): QuotaStatus {
  const value = usage.toLowerCase();
  if (value.startsWith('unavailable')) return 'unavailable';
  if (value.startsWith('not applicable')) return 'not-applicable';
  return 'available';
}
