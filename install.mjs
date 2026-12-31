#!/usr/bin/env node
// Keep the original installer transfer-only, including the standalone flag.
import {cli} from './lib/install/manager.mjs';
const args = process.argv.slice(2);
if (args.length === 0 || (args.length === 1 && args[0] === '--no-shortcut')) {
  cli(['install', 'file-transfer', ...args]);
  if (!process.exitCode) console.log('Open directly: ~/.local/bin/hft');
} else {
  console.log('Usage: node install.mjs [--no-shortcut]');
  if (args.length !== 1 || !['-h', '--help'].includes(args[0])) process.exitCode = 1;
}
