const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const path = require('node:path');

const bundled = createRequire(path.resolve('package.json'));
assert.equal(path.basename(process.execPath), 'stevedeck-preview-engine.exe');
assert.equal(bundled('./dist/viewer/chunkPacker').viewerPackBackend, 'rust');
assert.equal(bundled('./dist/utils/blockSearch').createBlockSearch(process.env.STEVEDECK_BLOCK_SCAN).backend, 'rust');
const section = new Uint32Array(1 + 16 + 512);
section.set([4, 37]);
const addon = bundled('./native/block-scan/win32-x64.node');
assert.equal(addon.packSection(section.buffer), section.buffer);
assert.deepEqual([...section.subarray(0, 2)], [1, 37]);
console.log('Preview runtime loaded both Rust backends and packed a uniform section');
