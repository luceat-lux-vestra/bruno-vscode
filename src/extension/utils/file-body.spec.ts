import { describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import { readFileBody } from './file-body';

describe('file body cancellation', () => {
  it('does not start reading when cancellation occurs during stat', async () => {
    const controller = new AbortController();
    const stat = vi.spyOn(fs.promises, 'stat').mockImplementation(async () => {
      controller.abort();

      return { isFile: () => true } as fs.Stats;
    });
    const read = vi.spyOn(fs.promises, 'readFile');
    try {
      await expect(readFileBody([{ selected: true, filePath: 'body.txt' }], '.', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
      expect(read).not.toHaveBeenCalled();
    } finally {
      stat.mockRestore();
      read.mockRestore();
    }
  });

  it('holds aborted file body slots until stat settles and admits a later retry', async () => {
    const releases: Array<() => void> = [];
    const file = { isFile: () => true } as fs.Stats;
    const hold = () => new Promise<fs.Stats>((resolve) => releases.push(() => resolve(file)));
    const stat = vi.spyOn(fs.promises, 'stat').mockResolvedValue(file)
      .mockImplementationOnce(hold).mockImplementationOnce(hold);
    const read = vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from('body'));
    const controller = new AbortController();
    const body = (signal?: AbortSignal) => readFileBody([{ selected: true, filePath: 'body.txt' }], '.', signal);
    const pending = Promise.allSettled([body(controller.signal), body(controller.signal)]);
    try {
      controller.abort();
      await expect(body()).rejects.toMatchObject({ code: 'EBUSY' });
      expect(stat).toHaveBeenCalledTimes(2);
      releases.forEach((release) => release());
      const aborted = { status: 'rejected', reason: { name: 'AbortError' } };
      expect(await pending).toMatchObject([aborted, aborted]);
      expect(read).not.toHaveBeenCalled();
      await expect(body()).resolves.toMatchObject({ data: Buffer.from('body') });
    } finally {
      releases.forEach((release) => release());
      await pending;
      stat.mockRestore();
      read.mockRestore();
    }
  });

  it('passes the request-owned signal to the file reader', async () => {
    const controller = new AbortController();
    const stat = vi.spyOn(fs.promises, 'stat').mockResolvedValue({ isFile: () => true } as fs.Stats);
    const read = vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from('body'));
    try {
      await expect(readFileBody([{ selected: true, filePath: 'body.txt' }], '.', controller.signal)).resolves.toMatchObject({ data: Buffer.from('body') });
      expect(read).toHaveBeenCalledWith(expect.any(String), { signal: controller.signal });
    } finally {
      stat.mockRestore();
      read.mockRestore();
    }
  });
});

it('queues request-owned file reads up to capacity and drops cancelled waiters', async () => {
  const { reserveLocalReadSlot } = await import('../ipc/network/request-lifecycle');
  const first = reserveLocalReadSlot();
  const second = reserveLocalReadSlot();
  const stat = vi.spyOn(fs.promises, 'stat').mockResolvedValue({ isFile: () => true } as fs.Stats);
  const read = vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from('body'));
  const controllers = Array.from({ length: 32 }, () => new AbortController());
  const body = (signal: AbortSignal) => readFileBody([{ selected: true, filePath: 'body.txt' }], '.', signal);
  const pending = Promise.allSettled(controllers.map(({ signal }) => body(signal)));
  try {
    await expect(body(new AbortController().signal)).rejects.toMatchObject({ code: 'EBUSY' });
    controllers.forEach((controller) => controller.abort());
    expect((await pending).every((result) => result.status === 'rejected')).toBe(true);
    const waiting = body(new AbortController().signal);
    expect(stat).not.toHaveBeenCalled();
    first();
    await expect(waiting).resolves.toMatchObject({ data: Buffer.from('body') });
    expect(stat).toHaveBeenCalledOnce();
  } finally {
    controllers.forEach((controller) => controller.abort());
    first();
    second();
    await pending;
    stat.mockRestore();
    read.mockRestore();
  }
});
