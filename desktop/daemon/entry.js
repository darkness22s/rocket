'use strict';
// Entry point for the packaged daemon. It starts the same local API as `rocket serve`.
const { startServer } = require('../../src/server');
startServer(Number(process.env.VMCTL_PORT || 7878));
