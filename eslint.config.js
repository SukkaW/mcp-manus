'use strict';

module.exports = require('eslint-config-sukka').sukka({
  // The `@types/node` auto-detection does not enable the Node preset here (same in foxts),
  // so turn it on explicitly: this repo is a Node.js CLI / MCP server.
  node: true,
  // nyc writes coverage data next to the package it ran in.
  ignores: { customGlobs: ['**/.nyc_output/**'] }
});
