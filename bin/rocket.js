#!/usr/bin/env node
'use strict';

require('../src/cli')
  .main(process.argv.slice(2))
  .catch((e) => {
    console.error(JSON.stringify({ error: e.message }, null, 2));
    process.exit(1);
  });
