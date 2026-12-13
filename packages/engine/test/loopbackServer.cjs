const { createRequire } = require('node:module');
const { Vec3 } = require('vec3');

if (!process.send) throw new Error('请通过 bench:loopback 启动模拟服');
const mineflayer = createRequire(require.resolve('mineflayer'));
const protocol = mineflayer('minecraft-protocol');
const version = '1.12.2';
const Chunk = mineflayer('prismarine-chunk')(version);
const host = '127.0.0.1';
const loginLag = Number(process.argv.find(value => value.startsWith('--login-lag='))?.split('=')[1]) || 0;
let delayNext = false;
let dropAt;
const history = [];
function record(client, event) {
    if (!dropAt || history.length >= 400) return;
    const account = /^LocalBench\d+$/.test(client.username) ? Number(client.username.slice(10)) : null;
    history.push({ at: Math.round(performance.now() - dropAt), id: client.id, account, event });
}
const peers = new Set();
const counts = { joins: 0, refused: 0, attacks: 0, moved: 0, heartbeats: 0, packets: 0 };
const attackers = new Set();
const movers = new Set();
const responding = new Set();
let lastAttempt = 0;
let timer;
let teleport = 0;

function floorPacket(nether, chunkX, chunkZ) {
    const column = new Chunk();
    const dense = process.argv.includes('--terrain');
    const top = nether ? 87 : 1;
    const position = new Vec3(0, 0, 0);
    let seed = 20261213 + chunkX * 31 + chunkZ;
    for (let height = dense ? 0 : 63; height <= 63; height++) {
        position.y = height;
        for (let index = 0; index < 256; index++) {
            position.x = index & 15;
            position.z = index >> 4;
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            const block = height === 63 ? top : height === 0 ? 7 : seed % 9 ? top : (seed >>> 8) % 5;
            column.setBlockStateId(position, block << 4);
        }
    }
    if (nether) {
        for (const section of column.sections) if (section) section.skyLight = null;
    }
    return { x: chunkX, z: chunkZ, groundUp: true, bitMap: column.getMask(), chunkData: column.dump(), blockEntities: [] };
}

const floors = [false, true].map(nether => Array.from({ length: 25 }, (_, index) =>
    floorPacket(nether, index % 5 - 2, Math.floor(index / 5) - 2)));
function world(client, dimension, initial = false) {
    if (initial) {
        client.write('login', {
            entityId: client.id + 1, gameMode: 0, dimension: 0, difficulty: 1,
            maxPlayers: 64, levelType: 'default', reducedDebugInfo: false,
        });
    } else {
        client.write('respawn', { dimension, difficulty: 1, gamemode: 0, levelType: 'default' });
    }
    for (const packet of floors[dimension === -1 ? 1 : 0]) client.write('map_chunk', packet);
    client.write('position', { x: 8, y: 64, z: 8, yaw: 0, pitch: 0, flags: 0, teleportId: ++teleport });
    client.write('update_health', { health: 20, food: 20, foodSaturation: 5 });
}

const server = protocol.createServer({
    host, port: 0, version, 'online-mode': false, maxPlayers: 64, checkTimeoutInterval: 1000,
});
server.once('listening', () => {
    const address = server.socketServer.address();
    if (address.address !== host) throw new Error('模拟服未绑定回环地址');
    process.send({ port: address.port, version });
});
server.on('connection', client => {
    record(client, 'connected');
    client.once('end', reason => record(client, ['LoginTimeout', 'KeepAliveTimeout'].includes(reason) ? reason : 'end'));
    if (!delayNext) return;
    delayNext = false;
    client.socket.pause();
    const timer = setTimeout(() => client.socket.resume(), loginLag);
    client.once('end', () => clearTimeout(timer));
});
server.on('playerJoin', client => {
    const now = performance.now();
    if (lastAttempt) {
        const gap = now - lastAttempt;
        lastAttempt = now;
        counts.minGapMs = Math.min(counts.minGapMs ?? Infinity, Math.round(gap));
        if (gap < 1200) {
            counts.refused++;
            record(client, 'refused');
            client.end('Connection throttled! Please wait before reconnecting.');
            return;
        }
    }
    counts.joins++;
    record(client, 'joined');
    peers.add(client);
    client.once('end', () => peers.delete(client));
    client.on('keep_alive', () => {
        counts.heartbeats++;
        responding.add(client.username);
    });
    client.on('use_entity', packet => {
        if (packet.mouse === 1 && packet.target >= 10000) {
            counts.attacks++;
            attackers.add(client.username);
        }
    });
    client.on('packet', (packet, meta) => {
        if ((meta.name === 'position' || meta.name === 'position_look') && Math.abs(packet.z - 8) > 0.2) {
            counts.moved++;
            movers.add(client.username);
        }
    });
    world(client, 0, true);
});

function crowd() {
    const clients = [...peers];
    for (let index = 0; index < 64; index++) {
        const entityId = 10000 + index;
        server.writeToClients(clients, 'spawn_entity_living', {
            entityId, entityUUID: `00000000-0000-4000-8000-${String(entityId).padStart(12, '0')}`,
            type: 54, x: 8 + (index & 7), y: 64, z: 10 + (index >> 3),
            yaw: 0, pitch: 0, headPitch: 0, velocity: { x: 0, y: 0, z: 0 }, metadata: [],
        });
    }
    let frame = 0;
    timer = setInterval(() => {
        const current = [...peers];
        for (let index = 0; index < 16; index++) {
            const offset = (frame * 16 + index) % 64;
            server.writeToClients(current, 'entity_teleport', {
                entityId: 10000 + offset, x: 8 + (offset & 7) + ((frame >> 2) & 1) * 0.25,
                y: 64, z: 10 + (offset >> 3), yaw: 0, pitch: 0, onGround: true,
            });
        }
        counts.packets += 16 * current.length;
        frame++;
    }, 100);
}

process.on('message', command => {
    if (command !== 'stats' && command !== 'stall') clearInterval(timer);
    if (command === 'reset') {
        attackers.clear();
        movers.clear();
        responding.clear();
        counts.attacks = counts.moved = counts.heartbeats = counts.packets = 0;
    }
    if (command === 'crowd') crowd();
    if (command === 'stall') {
        const sockets = [...peers].map(client => client.socket);
        for (const socket of sockets) socket.cork();
        setTimeout(() => {
            for (const socket of sockets) socket.uncork();
        }, 1200);
    }
    if (command === 'nether' || command === 'overworld') {
        for (const client of peers) world(client, command === 'nether' ? -1 : 0);
    }
    if (command === 'drop') {
        history.length = 0;
        counts.minGapMs = null;
        delayNext = loginLag > 0;
        dropAt = lastAttempt = performance.now();
        for (const client of peers) client.socket.destroy();
    }
    process.send({ ...counts, online: peers.size, attackers: attackers.size, movers: movers.size, responding: responding.size,
        history: command === 'history' ? history : undefined });
});
process.once('disconnect', () => {
    clearInterval(timer);
    server.close();
});
