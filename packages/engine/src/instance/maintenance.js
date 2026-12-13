const { performance } = require('node:perf_hooks');
const logger = require('../utils/logger');

const SLOT_MS = 100;
const SLOTS = 10;
const CYCLE_MS = SLOT_MS * SLOTS;
const MAX_BATCH = 12;
const BUDGET_MS = 4;

function createMaintenanceScheduler({
    now = () => performance.now(),
    schedule = (callback, delay) => setTimeout(callback, delay),
    cancel = timer => clearTimeout(timer),
    onError = (name, error) => logger.error(`后台检查 ${name} 失败`, error?.message || error),
} = {}) {
    const sessions = new Map();
    const buckets = new Map();
    let origin = 0;
    let slot = 0;
    let timer = null;
    let deadline = Infinity;
    let draining = false;

    function arm() {
        if (draining) return;
        let first = Infinity;
        for (const due of buckets.keys()) if (due < first) first = due;
        if (first === deadline) return;
        if (timer !== null) cancel(timer);
        deadline = first;
        timer = first === Infinity ? null : schedule(drain, Math.max(1, Math.ceil(first - now())));
        timer?.unref?.();
    }

    function enqueue(job) {
        let bucket = buckets.get(job.due);
        if (!bucket) {
            bucket = new Set();
            buckets.set(job.due, bucket);
        }
        bucket.add(job);
    }

    function remove(job) {
        const { session, name, due } = job;
        if (session.jobs.get(name) !== job) return;
        session.jobs.delete(name);
        if (!session.jobs.size) sessions.delete(session.instance);
        const bucket = buckets.get(due);
        if (bucket?.delete(job) && !bucket.size) buckets.delete(due);
    }

    function stop(instance) {
        const session = sessions.get(instance);
        if (!session) return;
        for (const job of session.jobs.values()) remove(job);
        arm();
    }

    function run(job) {
        const { session, name } = job;
        const { instance, bot, epoch } = session;
        if (instance.bot !== bot || instance._epoch !== epoch || instance.destroyed || instance._cleaningUp) {
            stop(instance);
            return;
        }
        if (job.busy) return;
        try {
            const result = job.callback();
            if (result && typeof result.then === 'function') {
                job.busy = true;
                Promise.resolve(result).catch(error => onError(name, error)).finally(() => { job.busy = false; });
            }
        } catch (error) {
            onError(name, error);
        }
    }

    function drain() {
        timer = null;
        const due = deadline;
        deadline = Infinity;
        const start = now();
        const bucket = buckets.get(due);
        draining = true;
        try {
            if (!bucket || start < due) return;
            let count = 0;
            for (const job of bucket) {
                bucket.delete(job);
                const late = now() - due;
                job.due += job.period + (late < SLOT_MS ? 0 : Math.ceil(late / CYCLE_MS) * CYCLE_MS);
                enqueue(job);
                run(job);
                if (++count >= MAX_BATCH || now() - start >= BUDGET_MS) break;
            }
            if (!bucket.size) buckets.delete(due);
        } finally {
            draining = false;
            arm();
        }
    }

    function every(instance, name, period, callback) {
        if (!Number.isSafeInteger(period) || period < CYCLE_MS || period % CYCLE_MS !== 0) {
            throw new RangeError('后台检查周期必须是整秒');
        }
        if (instance.destroyed || instance._cleaningUp) return () => {};
        const { bot, _epoch: epoch } = instance;
        let session = sessions.get(instance);
        if (session && (session.bot !== bot || session.epoch !== epoch)) {
            stop(instance);
            session = undefined;
        }
        const current = now();
        if (!session) {
            if (!sessions.size) {
                origin = Math.ceil(current);
                slot = 0;
            }
            session = { instance, bot, epoch, phase: origin + slot * SLOT_MS, jobs: new Map() };
            slot = (slot + 3) % SLOTS;
        }
        const previous = session.jobs.get(name);
        if (previous) remove(previous);
        const aligned = session.phase + Math.ceil((current - session.phase) / CYCLE_MS) * CYCLE_MS;
        const job = { session, name, period, callback, due: aligned + period, busy: false };
        session.jobs.set(name, job);
        sessions.set(instance, session);
        enqueue(job);
        arm();
        return () => {
            remove(job);
            arm();
        };
    }

    return { every, stop };
}

module.exports = { createMaintenanceScheduler, maintenance: createMaintenanceScheduler() };
