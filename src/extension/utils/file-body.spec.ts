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
