'use strict';

const pkg = require('./package.json');

module.exports = function startPlugin(RED) {
  RED.plugins.registerPlugin('redkern-presence', {
    type: 'redkern-presence',
    version: pkg.version
  });
  const runtime = require('./lib/runtime.js');
  return runtime.start(RED);
};
