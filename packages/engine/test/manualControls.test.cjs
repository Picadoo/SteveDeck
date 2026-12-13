require("tsx/cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { botManager } = require("../src/botManager.ts");
const { registerModuleHandlers } = require("../src/api/moduleHandlers.ts");

function setup(context, rawMoveEnabled = false) {
  const inputs = [];
  const inst = {
    bot: { entity: {}, setControlState: (key, state) => inputs.push({ [key]: state }) },
    rawMoveEnabled,
    setRawControl: states => inputs.push(states),
    clearPathfinderGoal: context.mock.fn(),
  };
  context.mock.method(botManager, "getInstance", () => inst);
  function connect(id) {
    const socket = Object.assign(new EventEmitter(), { id });
    registerModuleHandlers({}, socket);
    const send = (args, action = "control") => new Promise(resolve => {
      socket.emit("module:action", { id: "local", module: "move", action, args }, resolve);
    });
    return { send, disconnect: () => socket.emit("disconnect") };
  }
  return { inst, inputs, connect };
}

for (const raw of [false, true]) {
  test(`交互页退出和迟到的松键不会中断新任务或启动移动，raw=${raw}`, async context => {
    const { inst, inputs, connect } = setup(context, raw);
    const { send } = connect("first");
    assert.equal((await send({ sneak: false, sprint: false })).ok, true);
    await send({});
    assert.equal(inst.clearPathfinderGoal.mock.callCount(), 0);
    assert.deepEqual(inputs, []);
    await send({ forward: true });
    assert.equal(inst._manualControlActive, true);
    await send({}, "stop");
    const count = inst.clearPathfinderGoal.mock.callCount();
    inputs.length = 0;
    await send({ forward: false });
    assert.equal(inst.clearPathfinderGoal.mock.callCount(), count);
    assert.deepEqual(inputs, []);
    assert.equal(inst._manualControlActive, false);
  });
}

test("同一按键按归属释放，旁观端的松键不能写入其他控制端的状态", async context => {
  const { inst, inputs, connect } = setup(context);
  const first = connect("first");
  const second = connect("second");
  await first.send({ forward: true, left: false });
  await second.send({ forward: false });
  assert.deepEqual(inputs, [{ forward: true }]);
  await second.send({ forward: true });
  await first.send({ forward: false });
  assert.equal(inputs.at(-1).forward, true);
  assert.equal(inst._manualControlActive, true);
  second.disconnect();
  assert.deepEqual(inputs.at(-1), { forward: false });
  assert.equal(inst._manualControlActive, false);
});
