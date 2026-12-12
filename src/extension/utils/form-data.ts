import { forEach } from 'lodash';
import FormData from 'form-data';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { reserveLocalReadSlot, withLocalReadSlot } from '../ipc/network/request-lifecycle';

export interface MultipartField {
  name: string;
  type?: 'text' | 'file' | string;
  value: string | string[] | Buffer;
  contentType?: string;
}

interface FormDataOptions {
  contentType?: string;
  filename?: string;
}

export const formatMultipartData = (multipartData: MultipartField[], boundary: string): string => {
  if (!Array.isArray(multipartData) || multipartData.length === 0) {
    return '';
  }

  const normalizeBoundary = (b: string): string => {
    const value = b || 'boundary';
    return value.replace(/^--+/, '').replace(/--+$/, '');
  };

  const getFileName = (filePath: string | Buffer): string => {
    if (Buffer.isBuffer(filePath)) {
      return 'buffer';
    }
    if (typeof filePath === 'string' && filePath.trim()) {
      return path.basename(filePath) || 'file';
    }
    return 'file';
  };

  const formatValue = (value: string | string[] | Buffer): string => {
    if (Buffer.isBuffer(value)) {
      return '[Binary Data]';
    }
    if (Array.isArray(value)) {
      return value.map((v) => String(v ?? '')).join(', ');
    }
    return String(value ?? '');
  };

  const boundaryValue = normalizeBoundary(boundary);
  const parts: string[] = [];

  multipartData.forEach((field) => {
    if (!field || !field.name) return;

    parts.push(`----${boundaryValue}`);
    parts.push('Content-Disposition: form-data');

    if (field.type === 'file') {
      if (Buffer.isBuffer(field.value)) {
        parts.push(`----${boundaryValue}`);
        parts.push('Content-Disposition: form-data');
        parts.push(`name: ${field.name}`);
        parts.push(`value: [File: buffer]`);
        parts.push('');
      } else {
        const filePaths = Array.isArray(field.value) ? field.value : (field.value ? [field.value] : ['']);
        filePaths.forEach((filePath) => {
          parts.push(`----${boundaryValue}`);
          parts.push('Content-Disposition: form-data');
          const fileName = getFileName(filePath);
          parts.push(`name: ${field.name}`);
          parts.push(`value: [File: ${fileName}]`);
          parts.push('');
        });
      }
    } else {
      const value = formatValue(field.value);
      parts.push(`name: ${field.name}`);
      parts.push(`value: ${value}`);
      parts.push('');
    }
  });

  parts.push(`----${boundaryValue}--`);
  return parts.join('\n');
};

// Only track file streams opened by this module, not caller-owned streams.
type FilePart = Readable & { path: string; start?: number; end?: number };
const ownedFileStreams = new WeakMap<FormData, FilePart[]>();

// form-data otherwise issues one concurrent stat per part and Axios
// silently ignores length errors. Measure owned files sequentially before
// dispatch and give form-data the inclusive ranges for its boundary math.
export const measureMultipartFiles = async (form: FormData, signal: AbortSignal): Promise<number | undefined> => {
  const parts = ownedFileStreams.get(form);
  if (!parts?.length) {
    return undefined;
  }
  for (const part of parts) {
    signal.throwIfAborted();
    const { size } = await withLocalReadSlot(() => fs.promises.stat(part.path));
    signal.throwIfAborted();
    part.start = 0;
    part.end = size - 1;
  }

  return new Promise<number>((resolve, reject) => {
    form.getLength((error, size) => error ? reject(error) : resolve(size));
  });
};

// FormData consumes each part sequentially. Open only when it requests
// data, reserve across actual file I/O, and wait for close before advancing
// to the next part. Preserve FormData's fs.ReadStream metadata contract
// without opening a descriptor: its length retriever checks for an own fd
// property, then uses stat(path). Null means the file is not open.
const lazyFilePart = (filePath: string): FilePart => {
  let file: fs.ReadStream | undefined;
  async function* chunks() {
    const release = reserveLocalReadSlot();
    try {
      file = fs.createReadStream(filePath);
      const closed = new Promise<void>((resolve) => file!.once('close', resolve));
      try {
        yield* file;
      } finally {
        file.destroy();
        await closed;
      }
    } finally {
      release();
    }
  }
  const part = Readable.from(chunks(), { objectMode: false, highWaterMark: 1 });
  // Destroy the native stream immediately when the outer part is abandoned;
  // async generator return() may otherwise wait on an in-flight read.
  const destroy = part.destroy;
  part.destroy = function (error?: Error): Readable {
    file?.destroy();

    return destroy.call(this, error);
  };

  return Object.assign(part, { path: filePath, fd: null });
};

/** Release owned file parts once the entire request chain is finished. */
export const releaseFormData = (data: unknown): void => {
  if (!(data instanceof FormData)) {
    return;
  }
  const streams = ownedFileStreams.get(data);
  if (!streams) {
    return;
  }
  ownedFileStreams.delete(data);
  for (const stream of streams) stream.destroy();
};

export const createFormData = (data: MultipartField[], collectionPath: string): FormData => {
  const form = new FormData();
  const streams: FilePart[] = [];
  ownedFileStreams.set(form, streams);

  try {
    forEach(data, (datum) => {
      const { name, type, value, contentType } = datum;
      const options: FormDataOptions = {};

      if (contentType) {
        options.contentType = contentType;
      }

      if (type === 'text') {
        if (Array.isArray(value)) {
          value.forEach((val) => form.append(name, val, options));
        } else {
          form.append(name, value, options);
        }

        return;
      }

      if (type === 'file') {
        const filePaths = Array.isArray(value) ? value : [];
        filePaths.forEach((filePath) => {
          let trimmedFilePath = filePath.trim();
          if (!path.isAbsolute(trimmedFilePath)) {
            trimmedFilePath = path.resolve(collectionPath, trimmedFilePath);
          }
          // Prevent path traversal outside the collection directory
          const resolvedPath = path.resolve(trimmedFilePath);
          const resolvedCollectionPath = path.resolve(collectionPath);
          if (!resolvedPath.startsWith(resolvedCollectionPath + path.sep) && resolvedPath !== resolvedCollectionPath) {
            throw new Error(`File path "${filePath}" resolves outside the collection directory`);
          }
          options.filename = path.basename(resolvedPath);
          const stream = lazyFilePart(resolvedPath);
          streams.push(stream);
          form.append(name, stream, options);
        });
      }
    });
  } catch (error) {
    // Construction can fail after an earlier file part was already opened.
    releaseFormData(form);
    throw error;
  }

  return form;
};
