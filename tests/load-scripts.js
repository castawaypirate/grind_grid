// Runs page scripts (common.js, goals.js, ...) in Node the way a page loads them: one shared global scope, so their
// top-level functions and variables can be reached from the tests. A page's top level only declares things and adds
// listeners, so a stub document is enough. now (ms) fixes the clock: new Date() and Date.now() give that moment.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

function fixedDate(now) {
  return class extends Date {
    constructor(...args) {
      super(...(args.length ? args : [now]));
    }
    static now() {
      return now;
    }
  };
}

function loadScripts(files, { now } = {}) {
  const sandbox = { document: { addEventListener() {} }, console };
  if (now !== undefined) sandbox.Date = fixedDate(now);
  const context = vm.createContext(sandbox);
  for (const file of files) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), context, { filename: file });
  }
  // run('expr') evaluates in the pages' scope, where let and const at a script's top level live.
  return { run: code => vm.runInContext(code, context), context };
}

// Values made in the scripts' scope have that scope's Array and Object, which deepStrictEqual tells apart from ours.
const plain = value => JSON.parse(JSON.stringify(value));

module.exports = { loadScripts, plain };
