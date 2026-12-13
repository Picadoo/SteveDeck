const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { scene, strictRequest, checkedSearch } = require('./blockScanFixture.cjs');

const reference = ({ findBlocks, options }) => findBlocks(options);
const cases = ['mine', 'farm', 'absent'];
const bots = 4;
const workloads = cases.map(kind => ({
    kind, requests: Array.from({ length: bots }, (_, index) => strictRequest(scene(kind, 20261213 + index))),
}));

function batch(search, requests) {
    let checksum = 0;
    for (const request of requests) {
        const results = search(request);
        checksum += results.length + (results[0]?.x || 0);
    }
    return checksum;
}

async function profile() {
    const { Session } = require('node:inspector');
    const session = new Session();
    session.connect();
    const post = command => new Promise((resolve, reject) => {
        session.post(command, (error, result) => error ? reject(error) : resolve(result));
    });
    for (const { requests } of workloads) batch(reference, requests);
    await post('Profiler.enable');
    await post('Profiler.start');
    for (let round = 0; round < 5; round++) {
        for (const { requests } of workloads) batch(reference, requests);
    }
    const { profile } = await post('Profiler.stop');
    session.disconnect();
    const totals = new Map();
    for (const node of profile.nodes) {
        const frame = node.callFrame;
        const name = `${frame.url.split('/').pop()}:${frame.functionName || 'anonymous'}`;
        totals.set(name, (totals.get(name) || 0) + node.hitCount);
    }
    console.log('CPU samples', profile.samples.length, [...totals].sort((left, right) => right[1] - left[1]).slice(0, 10));
}

function measure() {
    const variants = { mineflayer: reference, js: checkedSearch('js'), rust: checkedSearch('rust') };
    for (const { kind, requests } of workloads) {
        const records = Object.fromEntries(Object.keys(variants).map(name => [name, []]));
        const expected = batch(reference, requests);
        const results = requests.map(reference);
        const matches = results.map(positions => positions.length);
        for (const [name, search] of Object.entries(variants)) {
            requests.forEach((request, index) => {
                assert.deepEqual(search(request), results[index], `${kind} bot ${index} ${name}`);
            });
            for (let warm = 0; warm < (search === reference ? 2 : 40); warm++) batch(search, requests);
        }
        const names = Object.keys(variants);
        for (let round = 0; round < 15; round++) {
            for (const name of names) {
                const search = variants[name];
                const repeats = search === reference && kind !== 'absent' ? 1 : 32;
                const start = performance.now();
                let checksum = 0;
                for (let repeat = 0; repeat < repeats; repeat++) checksum += batch(search, requests);
                const duration = performance.now() - start;
                assert.equal(checksum, expected * repeats);
                records[name].push(duration / repeats);
            }
            names.push(names.shift());
        }
        console.log(kind, { bots, matches, unit: 'ms per batch', samples: 15 });
        for (const [name, times] of Object.entries(records)) {
            times.sort((left, right) => left - right);
            console.log(name, 'median', times[7].toFixed(4), 'min', times[0].toFixed(4), 'max', times[14].toFixed(4));
        }
    }
}

if (process.argv.includes('--profile')) void profile();
else measure();
