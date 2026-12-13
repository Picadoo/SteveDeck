function worldKey(packet) {
    const state = packet?.worldState ?? packet;
    const name = state?.worldName ?? state?.name;
    const dimension = state?.dimension;
    return {
        name: typeof name === 'string' ? name : null,
        dimension: typeof dimension === 'string' || Number.isInteger(dimension) ? dimension : null,
    };
}

function clearPreviousWorld(bot) {
    const self = bot.entity;
    if (!self || !bot.entities) return;
    const vehicle = bot.vehicle;
    bot.vehicle = null;
    self.vehicle = null;
    if (Array.isArray(self.passengers)) self.passengers.length = 0;
    for (const entity of Object.values(bot.entities)) {
        if (!entity || entity === self || bot.entities[entity.id] !== entity) continue;
        entity.isValid = false;
        delete bot.entities[entity.id];
        const player = entity.username && bot.players?.[entity.username];
        if (player?.entity === entity) player.entity = null;
    }
    if (vehicle) {
        try { bot.emit('dismount', vehicle); } catch {}
    }
}

function watchWorldEntities(bot) {
    const client = bot._client;
    if (typeof client?.on !== 'function') return;
    let previous;
    const onLogin = packet => { previous = worldKey(packet); };
    const onRespawn = packet => {
        const next = worldKey(packet);
        if (next.name === null && next.dimension === null) return;
        const changed = (previous?.name != null && next.name != null && previous.name !== next.name) ||
            (previous?.dimension != null && next.dimension != null && previous.dimension !== next.dimension);
        previous = changed ? next : {
            name: next.name ?? previous?.name,
            dimension: next.dimension ?? previous?.dimension,
        };
        if (changed) clearPreviousWorld(bot);
    };
    client.on('login', onLogin);
    client.on('respawn', onRespawn);
    return () => {
        client.removeListener('login', onLogin);
        client.removeListener('respawn', onRespawn);
    };
}

module.exports = { watchWorldEntities };
