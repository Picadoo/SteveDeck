const sparseTables = new WeakSet();

function entityList(entities) {
    const usingKeys = sparseTables.has(entities);
    const values = usingKeys ? Object.keys(entities) : Object.values(entities);
    if (usingKeys) {
        for (let index = 0; index < values.length; index++) values[index] = entities[values[index]];
    }
    const highest = values[values.length - 1]?.id;
    const sparse = typeof highest === 'number' && highest > 4096 && highest > 8 * values.length;
    if (sparse && !usingKeys) sparseTables.add(entities);
    if (!sparse && usingKeys) sparseTables.delete(entities);
    return values;
}

module.exports = { entityList };
