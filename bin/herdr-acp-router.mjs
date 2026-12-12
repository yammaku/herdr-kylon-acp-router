#!/usr/bin/env node
import { createAcpServer } from '../src/acp-server.mjs';

const args = process.argv.slice(2);
let configPath;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--config' && args[i + 1]) {
    configPath = args[i + 1];
    i++;
  } else if (args[i] === '--target' && args[i + 1]) {
    process.env.HERDR_DEFAULT_TARGET = args[i + 1];
    i++;
  }
}

const server = createAcpServer({ configPath });
server.start();
