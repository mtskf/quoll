// Companion extension of the restart rig. Reports the pid of the extension host it
// runs in, so that the rig can stop exactly that process.
const { appendFileSync } = require("node:fs");
const { join } = require("node:path");

exports.activate = () => {
  appendFileSync(join(process.env.QUOLL_RIG_DIR, "hosts.log"), `${process.pid}\n`);
};
