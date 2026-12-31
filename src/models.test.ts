import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
}));

vi.mock('./transport.js', () => ({
  transportGetAvailableModels: vi.fn(),
}));

import { spawn } from 'node:child_process';
import { getAvailableModels, getQuotaUsage } from './models.js';
import { transportGetAvailableModels } from './transport.js';

const mockSpawn = vi.mocked(spawn);
const mockTransportGetAvailableModels = vi.mocked(transportGetAvailableModels);

function mockProcess(stdout: string, stderr = '', code = 0) {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
  };
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  mockSpawn.mockReturnValue(proc as never);
  queueMicrotask(() => {
    if (stdout) proc.stdout.emit('data', Buffer.from(stdout));
    if (stderr) proc.stderr.emit('data', Buffer.from(stderr));
    proc.emit('close', code);
  });
}

/** Node emits 'error' (no 'close') when the binary cannot be spawned at all. */
function mockSpawnError(err: Error) {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
  };
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  mockSpawn.mockReturnValue(proc as never);
  queueMicrotask(() => {
    proc.emit('error', err);
  });
}

describe('getAvailableModels', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('delegates discovery to the serve transport', async () => {
    const expected = [
      { model: 'system' as const, available: true, source: 'fm-serve' as const },
      { model: 'pcc' as const, available: false, source: 'none' as const },
    ];
    mockTransportGetAvailableModels.mockResolvedValue(expected);

    await expect(getAvailableModels()).resolves.toEqual(expected);
    expect(mockTransportGetAvailableModels).toHaveBeenCalledWith(undefined);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('forwards model filtering', async () => {
    mockTransportGetAvailableModels.mockResolvedValue([
      { model: 'pcc', available: true, source: 'fm-serve' },
    ]);

    await expect(getAvailableModels('pcc')).resolves.toEqual([
      { model: 'pcc', available: true, source: 'fm-serve' },
    ]);
    expect(mockTransportGetAvailableModels).toHaveBeenCalledWith('pcc');
  });
});

describe('getQuotaUsage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('parses quota output from the standalone CLI', async () => {
    mockProcess('System: Not applicable (on-device model)\nPCC: 10%');

    await expect(getQuotaUsage()).resolves.toEqual([
      { model: 'system', usage: 'Not applicable (on-device model)', status: 'not-applicable' },
      { model: 'pcc', usage: '10%', status: 'available' },
    ]);
    expect(mockSpawn).toHaveBeenCalledWith(
      '/usr/bin/fm',
      ['quota-usage'],
    );
  });

  it('reports unavailable models when the CLI exits non-zero but prints statuses', async () => {
    mockProcess(
      'System: Not applicable (quota only applies to PCC)\nPCC: unavailable (Private Cloud Compute is not available in this context)',
      '',
      1,
    );

    await expect(getQuotaUsage()).resolves.toEqual([
      {
        model: 'system',
        usage: 'Not applicable (quota only applies to PCC)',
        status: 'not-applicable',
      },
      {
        model: 'pcc',
        usage: 'unavailable (Private Cloud Compute is not available in this context)',
        status: 'unavailable',
      },
    ]);
  });

  it('strips ANSI styling before classifying statuses', async () => {
    mockProcess(
      'System: \u001b[38;2;255;193;7mNot applicable (quota only applies to PCC)\u001b[0m\n' +
        'PCC: \u001b[38;2;255;107;128munavailable (PCC needs Terminal)\u001b[0m',
      '',
      1,
    );

    await expect(getQuotaUsage()).resolves.toEqual([
      { model: 'system', usage: 'Not applicable (quota only applies to PCC)', status: 'not-applicable' },
      { model: 'pcc', usage: 'unavailable (PCC needs Terminal)', status: 'unavailable' },
    ]);
  });

  it('adds a model filter to quota-usage', async () => {
    mockProcess('PCC: 10%');

    await expect(getQuotaUsage('pcc')).resolves.toEqual([
      { model: 'pcc', usage: '10%', status: 'available' },
    ]);
    expect(mockSpawn).toHaveBeenCalledWith(
      '/usr/bin/fm',
      ['quota-usage', '--model', 'pcc'],
    );
  });

  it('rejects when quota-usage fails without parseable output', async () => {
    mockProcess('', 'quota unavailable', 1);
    await expect(getQuotaUsage()).rejects.toThrow('quota unavailable');
  });

  it('rejects with the exit code when the CLI prints nothing', async () => {
    mockProcess('', '', 2);
    await expect(getQuotaUsage()).rejects.toThrow('fm exited with code 2');
  });

  it('rejects instead of crashing when the fm binary is missing', async () => {
    mockSpawnError(Object.assign(new Error('spawn /usr/bin/fm ENOENT'), { code: 'ENOENT' }));
    await expect(getQuotaUsage()).rejects.toThrow('failed to spawn /usr/bin/fm');
  });

  it('rejects on a spawn permission error too', async () => {
    mockSpawnError(Object.assign(new Error('spawn /usr/bin/fm EACCES'), { code: 'EACCES' }));
    await expect(getQuotaUsage()).rejects.toThrow('failed to spawn /usr/bin/fm');
  });
});
