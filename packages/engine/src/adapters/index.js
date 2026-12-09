// 扩展装配入口；核心模块不直接依赖任何具体服务器包。
// 公开框架不附带任何服务器适配。部署方的私有适配放在 adapters/local/<id>/index.js（被 Git 忽略），
// 这里自动发现并注册。
const fs = require('fs');
const path = require('path');
const registry = require('./registry');

const localDir = path.join(__dirname, 'local');
if (fs.existsSync(localDir)) {
    for (const entry of fs.readdirSync(localDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
        if (!fs.existsSync(path.join(localDir, entry.name, 'index.js'))) continue;
        registry.registerAdapter(require(path.join(localDir, entry.name)));
    }
}

module.exports = registry;
