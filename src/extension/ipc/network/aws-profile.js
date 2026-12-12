// Only the SDK reads profile files, executes credential_process commands
// and validates their output. Return only the fields needed for signing.
const { fromIni } = require('@aws-sdk/credential-providers');

process.once('message', async (options) => {
  try {
    const { accessKeyId, secretAccessKey, sessionToken } = await fromIni(options)();
    process.send({ accessKeyId, secretAccessKey, sessionToken });
  } catch {
    // Provider errors can contain commands and credentials.
    process.exitCode = 1;
  }
});
