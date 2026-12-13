const test = require('node:test');
const assert = require('node:assert/strict');
const { entityList } = require('../src/utils/entityList');

test('高编号实体列表顺序与 Object.values 相同，不保留已离开的实体或复用旧快照', () => {
    const entities = Object.create({ 5: { id: 5 } });
    Object.defineProperty(entities, 6, { value: { id: 6 } });
    entities[Symbol('extra')] = { id: 7 };
    const verify = () => {
        const expected = Object.values(entities);
        const result = entityList(entities);
        assert.equal(result.length, expected.length);
        for (let index = 0; index < expected.length; index++) assert.equal(result[index], expected[index]);
        return result;
    };
    verify();
    for (let index = 64; index > 0; index--) {
        const id = 900001 + 47 * index;
        entities[id] = { id };
    }
    const first = verify();
    const second = verify();
    const previous = first[1];
    delete entities[first[0].id];
    entities[previous.id] = { id: previous.id };
    const next = verify();
    assert.notEqual(next[0], previous);
    assert.equal(second[1], previous);
    next.pop();
    verify();
    for (const id of Object.keys(entities)) delete entities[id];
    verify();
    entities[1] = { id: 1 };
    entities[2] = null;
    verify();
    verify();
});

test('跨服换表、同表反复增删和替换实体时，每次只枚举一遍当前表', () => {
    let scans = 0;
    const tables = [Object.create(null), {}].map(table => new Proxy(table, {
        ownKeys(target) { scans++; return Reflect.ownKeys(target); },
    }));
    let seed = 20261213;
    for (let iteration = 0; iteration < 500; iteration++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const table = tables[seed % 2];
        const id = (seed % 3 ? 0 : 900000) + ((seed >>> 8) % 100);
        if ((seed & 4) === 0) delete table[id];
        else table[id] = { id, iteration };
        const before = scans;
        const result = entityList(table);
        assert.equal(scans, before + 1);
        assert.deepEqual(result, Object.values(table));
    }
});
