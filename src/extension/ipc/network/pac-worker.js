// Separate worker invocations own either a shared cache-fill download or
// one request's synchronous QuickJS evaluation. Neither runs in the VS Code
// extension host's patched HTTP(S) transport.
const { parentPort, workerData } = require('worker_threads');

async function download() {
  const axios = require('axios');
  const https = require('https');
  const { source, trust, timeout } = workerData;
  // HTTP sources can redirect to HTTPS; supply trust for every HTTPS hop.
  // The caller passes only CA and verification settings, never origin mTLS.
  const agent = new https.Agent(trust);
  let script = null;
  try {
    const response = await axios.get(source, {
      timeout, proxy: false, responseType: 'text', maxRedirects: 3, httpsAgent: agent
    });
    if (typeof response.data === 'string') script = response.data;
  } catch {
    // Preserve the shared resolver's ordinary download failure -> DIRECT policy.
  } finally {
    agent.destroy();
  }
  parentPort.postMessage(script);
}

async function resolve() {
  const { getPacResolver } = require('@usebruno/requests');
  if (typeof getPacResolver !== 'function') throw new Error('PAC resolver API is unavailable');
  try {
    const { script, requestUrl } = workerData;
    // The shared resolver reads its input through Axios (including data URLs).
    // Supply the cached script inline: no second network fetch, temporary file,
    // or duplicate implementation of the shared QuickJS/PAC evaluator.
    const pacSource = 'data:application/x-ns-proxy-autoconfig;base64,' + Buffer.from(script, 'utf8').toString('base64');
    const resolver = await getPacResolver({ pacSource });
    const directives = await resolver.resolve(requestUrl);
    // Return only the selected directive, without constructing a proxy agent.
    parentPort.postMessage(directives?.[0] || null);
  } catch {
    // Preserve the shared resolver's ordinary PAC failure -> DIRECT policy.
    parentPort.postMessage(null);
  }
}

void (workerData.operation === 'download' ? download() : resolve());
