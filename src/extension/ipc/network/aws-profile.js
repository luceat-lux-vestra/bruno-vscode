// Only the SDK reads profile files, executes credential_process commands
// and validates their output. Network-backed profiles use the host transport.
const { execFile } = require('child_process');
const { isAbsolute, join } = require('path');

// The parent normally stops the worker tree. If its IPC channel disappears
// unexpectedly, the detached worker must stop its own tree instead.
const stopTree = () => {
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot;
    if (root && isAbsolute(root)) {
      execFile(join(root, 'System32', 'taskkill.exe'), ['/PID', String(process.pid), '/T', '/F'], {
        windowsHide: true, timeout: 5000
      }, () => { process.exitCode = 1; });
    } else {
      process.exitCode = 1;
    }
  } else {
    try {
      process.kill(-process.pid, 'SIGKILL');
    } catch {
      process.exitCode = 1;
    }
  }
};
process.once('disconnect', stopTree);

const { fromIni } = require('@aws-sdk/credential-providers');
const { Readable } = require('node:stream');

// A detached Node worker does not inherit VS Code's HTTP proxy support.
// Keep profile resolution (including credential_process) in this worker,
// but send signed Smithy requests through the extension host, one at a time.
// Node system-error classifications recognized by Smithy's retry policy.
// Keep this boundary limited to known codes; never forward raw errors.
const retryableProfileCodes = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN']);
let pending = false;
const requestHandler = {
  metadata: { handlerProtocol: 'http/1.1' },
  handle(request) {
    return new Promise((resolve, reject) => {
      const body = request.body;
      const bytes = typeof body === 'string' ? Buffer.byteLength(body) : body?.byteLength;
      if (pending || !process.connected || (body != null && (bytes == null || bytes > 1024 * 1024))) {
        reject(new Error('AWS host transport unavailable'));

        return;
      }
      pending = true;
      const receive = (reply) => {
        pending = false;
        if (!reply?.response) {
          reject(Object.assign(new Error('AWS host request failed'), {
            name: reply?.errorName || 'Error',
            ...(retryableProfileCodes.has(reply?.errorCode) && { code: reply.errorCode })
          }));

          return;
        }
        const { body, ...response } = reply.response;
        resolve({ response: { ...response, body: Readable.from([body]) } });
      };
      process.once('message', receive);
      process.send({ kind: 'http', request }, (error) => {
        if (error) {
          process.off('message', receive);
          pending = false;
          reject(error);
        }
      });
    });
  }
};

process.once('message', async (options) => {
  let result;
  try {
    const { accessKeyId, secretAccessKey, sessionToken } = await fromIni({
      ...options,
      clientConfig: { requestHandler },
      parentClientConfig: { requestHandler }
    })();
    result = { accessKeyId, secretAccessKey, sessionToken };
  } catch {
    // Provider errors can contain commands and credentials.
    result = 'provider-error';
  }
  if (!process.connected) {
    return;
  }
  process.send(result, (error) => {
    if (error) {
      stopTree();

      return;
    }
    // A completed provider is no longer an active credential command.
    process.removeListener('disconnect', stopTree);
    if (process.connected) {
      process.disconnect();
    }
  });
});
