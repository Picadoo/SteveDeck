const routes = new Map();
const waiting = new WeakMap();
const NORMAL_GAP = 1500;
const THROTTLED_GAP = 5000;
const LOGIN_WAIT = 5000;

function routeKey(instance) {
    const { host, port } = instance.config;
    const proxy = instance._connectionProxy;
    return JSON.stringify([
        String(host).toLowerCase(), Number(port) || 25565,
        proxy ? String(proxy.host).toLowerCase() : '', proxy?.port || 0,
    ]);
}

function arm(key, route, delay = route.gap) {
    clearTimeout(route.timer);
    const timer = setTimeout(() => {
        if (route.timer !== timer) return;
        for (const [instance, ticket] of route.pending) {
            route.pending.delete(instance);
            waiting.delete(instance);
            if (start(instance, ticket, key, route)) return;
        }
        routes.delete(key);
    }, delay);
    route.timer = timer;
    if (!route.pending.size) timer.unref?.();
    routes.set(key, route);
    return timer;
}

function waitForLogin(instance, key, route, previousBot, attempt) {
    const slot = arm(key, route, Math.max(LOGIN_WAIT, route.gap));
    const epoch = instance._epoch;
    const current = () => routes.get(key) === route && route.timer === slot;
    let bot;
    const release = () => {
        bot?.removeListener('login', release);
        bot?.removeListener('end', release);
        if (current()) arm(key, route);
    };
    const watch = () => {
        if (!current()) return;
        if (instance._epoch !== epoch || !instance.bot?.once || instance.bot === previousBot) {
            release();
            return;
        }
        bot = instance.bot;
        bot.once('login', release);
        bot.once('end', release);
    };
    if (instance.bot && instance.bot !== previousBot) watch();
    else if (attempt?.then) attempt.then(watch, release);
    else release();
}

function start(instance, ticket, key, route) {
    if (instance.reconnectTimer !== ticket) return false;
    instance.reconnectTimer = null;
    instance._reconnectMode = null;
    if (instance.destroyed || instance.isExplicitlyQuitting || instance._fatalReason ||
        instance.config.settings?.autoReconnect === false) return false;
    const previous = instance.bot;
    const attempt = instance.init();
    waitForLogin(instance, key, route, previous, attempt);
    return true;
}

function cancelReconnect(instance) {
    if (instance.reconnectTimer) clearTimeout(instance.reconnectTimer);
    instance.reconnectTimer = null;
    instance._reconnectMode = null;
    const route = waiting.get(instance);
    if (!route) return;
    waiting.delete(instance);
    route.pending.delete(instance);
    if (!route.pending.size) route.timer.unref?.();
}

function cancelAutomaticReconnect(instance) {
    if (instance._reconnectMode !== 'retry' && instance._reconnectMode !== 'maintenance') return;
    cancelReconnect(instance);
    instance.reconnectAttempts = 0;
    instance.reconnectBackoff = 1;
}

function scheduleReconnect(instance, delayMs, mode = 'retry') {
    cancelReconnect(instance);
    instance._reconnectMode = mode;
    const ticket = setTimeout(() => {
        if (instance.reconnectTimer !== ticket) return;
        const key = routeKey(instance);
        const route = routes.get(key);
        if (!route) {
            start(instance, ticket, key, { pending: new Map(), gap: NORMAL_GAP });
            return;
        }
        route.pending.set(instance, ticket);
        waiting.set(instance, route);
        route.timer.ref?.();
    }, delayMs);
    instance.reconnectTimer = ticket;
}

function noteThrottle(instance, text) {
    if (!/\bconnection throttled\b/i.test(text)) return;
    const key = routeKey(instance);
    const route = routes.get(key) || { pending: new Map() };
    route.gap = THROTTLED_GAP;
    arm(key, route);
}

module.exports = { cancelReconnect, cancelAutomaticReconnect, scheduleReconnect, noteThrottle };
