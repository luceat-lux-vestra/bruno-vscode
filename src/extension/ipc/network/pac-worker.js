// The shared PAC resolver evaluates JavaScript synchronously in QuickJS.
// A request owns this worker so cancellation cannot block the extension host
// or interrupt another request.
const fs = require('node:fs');
const { parentPort, workerData } = require('worker_threads');
const { getPacResolver } = require('@usebruno/requests');
if (typeof getPacResolver !== 'function') {
  throw new Error('PAC resolver API is unavailable');
}

async function resolve() {
  const { script, requestUrl } = workerData;
  // The shared resolver reads its input through Axios (including data URLs).
  // Supply cached text inline, without another network fetch or temporary file.
  const pacSource = 'data:application/x-ns-proxy-autoconfig;base64,' + Buffer.from(script, 'utf8').toString('base64');
  // Emscripten retries its synchronous WASM read, then discards the OS
  // error when wrapping it in RuntimeError. Observe only this worker's
  // initialization and clear a previous error if the retry succeeds.
  const readFileSync = fs.readFileSync;
  let wasmError;
  fs.readFileSync = (file, ...args) => {
    if (!String(file).endsWith('.wasm')) {
      return readFileSync(file, ...args);
    }
    wasmError = undefined;
    try {
      return readFileSync(file, ...args);
    } catch (error) {
      wasmError = error;
      throw error;
    }
  };
  let resolver;
  try {
    resolver = await getPacResolver({ pacSource });
  } catch (error) {
    parentPort.postMessage({ kind: 'initialization-failed', code: wasmError?.code || error?.code });

    return;
  } finally {
    fs.readFileSync = readFileSync;
  }
  try {
    const directives = await resolver.resolve(requestUrl);
    // Return only the selected directive, without constructing a proxy agent.
    parentPort.postMessage({ kind: 'directive', directive: directives?.[0] || null });
  } catch {
    // Per-URL resolution failure keeps the initialized script in the cache.
    parentPort.postMessage({ kind: 'resolution-failed' });
  }
}

void resolve();
