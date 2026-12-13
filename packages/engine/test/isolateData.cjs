const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const parent = fs.realpathSync(os.tmpdir());
const inherited = process.env.STEVEDECK_TEST_ROOT;
if (!process.env.NODE_TEST_CONTEXT || !inherited || path.dirname(inherited) !== parent ||
    !path.basename(inherited).startsWith("stevedeck-tests-")) {
  const root = fs.mkdtempSync(path.join(parent, "stevedeck-tests-"));
  process.env.STEVEDECK_TEST_ROOT = root;
  process.env.MCBOT_DATA_DIR = root;
  process.once("exit", () => {
    if (path.dirname(root) === parent && fs.existsSync(root) && fs.realpathSync(root) === root) {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
} else {
  process.env.MCBOT_DATA_DIR = path.join(inherited, `test-${process.pid}`);
}
