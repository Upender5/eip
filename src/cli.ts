#!/usr/bin/env node

import { createProgram } from './app.js';

const controller = new AbortController();
const interrupt = () => controller.abort();
const interruptibleCommands = new Set([
  'scan',
  'search',
  'detect',
  'analyze',
  'ask',
  'quality',
]);
const program = createProgram(controller.signal);

program.hook('preAction', (_program, command) => {
  if (
    interruptibleCommands.has(command.name()) ||
    [
      'workflow',
      'github',
      'knowledge',
      'orchestrate',
      'usage',
      'mesh',
      'build',
      'design',
      'extensions',
      'pilot',
    ].includes(command.parent?.name() ?? '')
  )
    process.once('SIGINT', interrupt);
});

try {
  if (process.argv.length === 2) {
    program.outputHelp();
  } else {
    await program.parseAsync(process.argv);
  }
} catch (error) {
  if (controller.signal.aborted) {
    console.error('Repository operation cancelled.');
    process.exitCode = 130;
  } else {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`EIP failed: ${message}`);
    process.exitCode = 1;
  }
} finally {
  process.removeListener('SIGINT', interrupt);
}
