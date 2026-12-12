import { describe, expect, it, vi } from 'vitest';
import { createTimeoutProbeQueue } from '../utils/timeout-probe-queue';
import { createRequestChanges } from './request-changes';

describe('request watcher backpressure', () => {
  it('coalesces edits while saturated, rereads the latest contents and forgets deleted files', async () => {
    const queue = createTimeoutProbeQueue();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const probe = queue.enqueue('x'.repeat(17 * 1024 * 1024), () => held);
    const files = new Map([['keep.bru', 'first'], ['delete.bru', 'old']]);
    const updates: string[] = [];
    const read = vi.fn(async (path: string, current: () => boolean) => {
      const source = files.get(path)!;
      const value = await queue.enqueue(source, async () => source);
      if (current()) {
        updates.push(value);
      }
    });
    const changes = createRequestChanges(read, queue.afterPending);
    try {
      await changes.change('keep.bru');
      await changes.change('delete.bru');
      files.set('keep.bru', 'latest');
      await changes.change('keep.bru');
      changes.invalidate('delete.bru');
      files.delete('delete.bru');
      expect(read).toHaveBeenCalledTimes(2);
      release();
      await probe;
      await vi.waitFor(() => expect(updates).toEqual(['latest']));
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      release();
      changes.dispose();
      await probe;
    }
  });

  it.each(['edit', 'delete', 'dispose'])('discards a stale parse after %s', async (action) => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const updates: string[] = [];
    let value = 'old';
    const changes = createRequestChanges(async (_path, current) => {
      const snapshot = value;
      if (snapshot === 'old') {
        await held;
      }
      if (current()) {
        updates.push(snapshot);
      }
    }, async () => {});
    const older = changes.change('request.bru');
    try {
      if (action === 'edit') {
        value = 'new';
        await changes.change('request.bru');
      } else if (action === 'delete') {
        changes.invalidate('request.bru');
      } else {
        changes.dispose();
      }
    } finally {
      finish();
      await older;
      changes.dispose();
    }
    expect(updates).toEqual(action === 'edit' ? ['new'] : []);
  });

  it('bounds repeated saturation and allows a later change to succeed', async () => {
    const busy = Object.assign(new Error('busy'), { code: 'BRUNO_TIMEOUT_PROBE_BUSY' });
    const read = vi.fn<() => Promise<void>>().mockRejectedValue(busy);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const changes = createRequestChanges(read, async () => {});
    try {
      await changes.change('request.bru');
      await vi.waitFor(() => expect(log).toHaveBeenCalledOnce());
      expect(read).toHaveBeenCalledTimes(4);
      read.mockResolvedValue(undefined);
      await changes.change('request.bru');
      expect(read).toHaveBeenCalledTimes(5);
    } finally {
      changes.dispose();
      log.mockRestore();
    }
  });
});
