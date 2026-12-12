// Shared across the host and the isolated PAC worker.
const isPacResourceError = (error) =>
  ['EMFILE', 'ENFILE', 'ENOMEM', 'EAI_MEMORY', 'EAGAIN', 'ENOBUFS', 'EADDRNOTAVAIL', 'EBUSY', 'ERR_WORKER_INIT_FAILED', 'ERR_WORKER_OUT_OF_MEMORY']
    .includes(error?.code || '');

module.exports = { isPacResourceError };
