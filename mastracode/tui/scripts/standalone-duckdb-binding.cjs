// Replaces `@duckdb/node-bindings` in the standalone executable (see
// build-standalone.mjs): loads the binding from the `duckdb/` directory beside
// the executable, where its shared library sits next to it. `process.dlopen`
// rather than `require`, which an ahead-of-time build refuses for files on disk.
const { dirname, join } = require('node:path');

const binding = { exports: {} };
process.dlopen(binding, join(dirname(process.execPath), 'duckdb', 'duckdb.node'));
module.exports = binding.exports;
