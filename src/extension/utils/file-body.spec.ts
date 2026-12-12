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
    const stat = vi.spyOn(fs.promises, 'stat').mockImplementation(() =>
      new Promise<fs.Stats>((resolve) => releases.push(() => resolve({ isFile: () => true } as fs.Stats))));
    const read = vi.spyOn(fs.promises, 'readFile').mockResolvedValue(Buffer.from('body'));
    const controller = new AbortController();
    const body = (signal?: AbortSignal) => readFileBody([{ selected: true, filePath: 'body.txt' }], '.', signal);
    try {
      const pending = [body(controller.signal), body(controller.signal)];
      controller.abort();
      await expect(body()).rejects.toMatchObject({ code: 'EBUSY' });
      expect(stat).toHaveBeenCalledTimes(2);
      releases.forEach((release) => release());
      for (const operation of pending) {
        await expect(operation).rejects.toMatchObject({ name: 'AbortError' });
      }
      expect(read).not.toHaveBeenCalled();
      stat.mockResolvedValueOnce({ isFile: () => true } as fs.Stats);
      await expect(body()).resolves.toMatchObject({ data: Buffer.from('body') });
    } finally {
      releases.forEach((release) => release());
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
