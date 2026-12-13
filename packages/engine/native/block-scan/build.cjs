const { execFileSync } = require('node:child_process');
const { copyFileSync } = require('node:fs');
const path = require('node:path');

const library = { win32: 'stevedeck_block_scan.dll', linux: 'libstevedeck_block_scan.so' }[process.platform];
if (!library) throw new Error('Rust 扫描实验仅提供 Windows 和 Linux 本机构建');
execFileSync('cargo', ['build', '--release', '--offline', '--locked', '--target-dir', 'target'], {
    cwd: __dirname, stdio: 'inherit',
});
const destination = path.join(__dirname, `${process.platform}-${process.arch}.node`);
copyFileSync(path.join(__dirname, 'target', 'release', library), destination);
const addon = require(destination);
if (![addon, addon.packSection, addon.packWideSection, addon.deflateRaw].every(method => typeof method === 'function')) {
    throw new Error('Rust 模块加载失败');
}
