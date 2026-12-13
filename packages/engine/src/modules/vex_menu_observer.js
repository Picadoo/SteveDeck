// 已启用协议配置的 VV 菜单观察器：只读取数据，不执行下发脚本。
const { gunzipSync, gzipSync } = require('zlib');
const { getProfile } = require('./dragoncore/profiles');
const { attachDragonCore } = require('./dragoncore/runtime');
function writeObservation(id, state) {
    const { dataPath } = require('../config/paths');
    const { queueObservation } = require('../storage');
    return queueObservation(dataPath(`vex-menu-${id}.json`), state);
}
function attachVexMenuObserver(inst, client) {
    const profile = getProfile(inst.config);
    if (!profile) return;
    const core = attachDragonCore(inst, client), state = core.state;
    if (inst._vexMenuState === state) return;
    const id = inst.config.id;
    inst._vexMenuState = state;
    let timer, closed = false;
    const flush = () => {
        timer = null;
        if (inst._vexMenuState !== state || inst._dragonCore !== core) return;
        try { writeObservation(id, state).catch(() => {}); } catch {}
    };
    const scheduleFlush = () => { if (!closed && !timer) timer = setTimeout(flush, 300); };
    core.events.on('packet', scheduleFlush);
    core.events.on('reset', scheduleFlush);
    const listener = p => {
        if (p?.channel !== 'VexView' || closed || !core.active()) return;
        core.checkWorld();
        try {
            const data = JSON.parse(gunzipSync(p.data, { maxOutputLength: 524288 }).toString('utf8'));
            if (profile.vexVersion && data.packet_type === 'ver' && data.packet_sub_type === 'get' && !inst._vexVersionSent) {
                inst._vexVersionSent = true;
                client.write('custom_payload', { channel: 'VexView', data: gzipSync(Buffer.from(JSON.stringify({ packet_type: 'ver', packet_data: profile.vexVersion, packet_sub_type: '854:480' }), 'utf8')) });
            }
            if (data.packet_type === 'scorebroad') return;
            if (data.packet_type === 'hud' && /dl\.ms\.(valuestatushud|texthud)\.(food|health)/.test(String(data.packet_data))) return;
            state.packets.push({ at: Date.now(), ...data });
            if (state.packets.length > 40) state.packets.shift();
            scheduleFlush();
        } catch (_) { state.errors++; scheduleFlush(); }
    };
    client.on('custom_payload', listener);
    core.events.once('closed', () => {
        closed = true;
        client.removeListener('custom_payload', listener);
        core.events.removeListener('packet', scheduleFlush);
        core.events.removeListener('reset', scheduleFlush);
        clearTimeout(timer);
        flush();
    });
}
module.exports = { attachVexMenuObserver };
