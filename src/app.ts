import { Command } from 'commander';
import { once } from 'node:events';

import { collectDiagnostics } from './core/diagnostics.js';
import { EIP_VERSION } from './core/version.js';
import { discoverFiles } from './core/file-discovery.js';
import { searchRepository } from './core/repository-search.js';
import { detectTechnologies } from './core/technology-detection.js';
import { analyzeRepository } from './core/repository-analysis.js';
import { collectRepositoryPrompt } from './core/repository-context.js';
import { registerWorkflowCommand } from './workflow-command.js';
import { registerGithubCommand } from './github-command.js';
import { registerCatalogCommand } from './catalog-command.js';
import { registerOrchestrateCommand } from './orchestrate-command.js';
import { registerDashboardCommand } from './dashboard-command.js';
import { registerIdentityCommand } from './identity-command.js';
import { registerUsageCommand } from './usage-command.js';
import { registerChatCommand } from './chat-command.js';
import { registerMeshCommand } from './mesh-command.js';
import { registerBuildCommand } from './build-command.js';
import { registerDesignCommand } from './design-command.js';
import { registerExtensionsCommand } from './extensions-command.js';
import { registerPilotCommand } from './pilot-command.js';
import { registerKnowledgeCommand } from './knowledge-command.js';
import { OLLAMA_TIMEOUT_MS, ollamaModelProvider } from './core/ollama.js';
import {
  DEFAULT_OUTPUT_TOKENS,
  MAX_OUTPUT_TOKENS,
} from './core/model-provider.js';

interface OutputOptions {
  json?: boolean;
}

interface AnalyzeOptions extends OutputOptions {
  query?: string;
}

interface AskOptions extends OutputOptions {
  model: string;
  maxTokens: string;
  stream?: boolean;
  repo?: string;
}

function printRepositoryEvidence(
  repository: Awaited<ReturnType<typeof collectRepositoryPrompt>>['repository'],
): void {
  const {
    root,
    complete,
    contextLimited,
    fileCount,
    technologies,
    files,
    warnings,
    warningCount,
  } = repository;
  console.log('Repository: ' + JSON.stringify(root));
  console.log('Files discovered: ' + fileCount);
  for (const { technology, manifest } of technologies) {
    console.log(
      'Technology evidence: ' +
        JSON.stringify(technology) +
        ' — ' +
        JSON.stringify(manifest),
    );
  }
  if (files.length)
    console.log(
      'Sample paths: ' + files.map((file) => JSON.stringify(file)).join(', '),
    );
  if (contextLimited)
    console.log('The model received a sample of the repository evidence.');
  if (!complete) {
    console.error(
      'Repository scan incomplete (' + warningCount + ' warnings).',
    );
    for (const warning of warnings) {
      console.error(
        '  ' + warning.phase + ': ' + JSON.stringify(warning.message),
      );
    }
    process.exitCode = 1;
  }
}

function terminalText(text: string): string {
  return Array.from(text)
    .filter((character) => {
      const point = character.codePointAt(0) ?? 0;
      return (
        character === '\n' ||
        character === '\t' ||
        (point >= 32 && (point < 127 || point >= 160))
      );
    })
    .join('');
}

function printJsonResult(result: { complete: boolean }): void {
  console.log(JSON.stringify(result));
  if (!result.complete) process.exitCode = 1;
}

export function createProgram(signal?: AbortSignal): Command {
  const program = new Command()
    .name('eip')
    .description('Engineering Intelligence Platform')
    .version(EIP_VERSION);

  program
    .command('doctor')
    .description('Check EIP development environment and dependencies')
    .action(async () => {
      console.log('\nEngineering Intelligence Platform — Doctor\n');

      const results = await collectDiagnostics();

      for (const result of results) {
        const icon =
          result.status === 'pass' ? '✔' : result.status === 'fail' ? '✖' : '⚠';

        console.log(`${icon} ${result.name}: ${result.details}`);
      }

      const hasRequiredFailure = results.some(
        (result) => result.required && result.status === 'fail',
      );

      console.log(
        hasRequiredFailure
          ? '\nDiagnostics completed with errors.'
          : '\nDiagnostics completed.',
      );

      if (hasRequiredFailure) {
        process.exitCode = 1;
      }
    });

  program
    .command('models')
    .description('List models in the local Ollama catalog')
    .option('--json', 'Print the result as JSON')
    .action(async (options: OutputOptions) => {
      try {
        const models = await ollamaModelProvider.listModels(signal);
        if (options.json) {
          console.log(JSON.stringify({ models }));
        } else if (models.length === 0) {
          console.log('No models found in the local Ollama catalog.');
        } else {
          for (const model of models) console.log(JSON.stringify(model));
        }
      } catch (error) {
        if (error instanceof Error && error.name === 'TimeoutError') {
          console.error(
            `Model listing failed: Local Ollama API timed out after ${OLLAMA_TIMEOUT_MS / 1000} seconds.`,
          );
        } else if (error instanceof TypeError) {
          console.error(
            'Model listing failed: Could not read the Ollama API at 127.0.0.1:11434. Check that Ollama is running.',
          );
        } else {
          const message =
            error instanceof Error ? error.message : String(error);
          console.error(`Model listing failed: ${message}`);
        }
        process.exitCode = 1;
      }
    });

  program
    .command('ask <prompt>')
    .description('Generate text with a verified local Ollama model')
    .requiredOption('--model <tag>', 'Local model tag (qwen3.5:2b)')
    .option(
      '--max-tokens <count>',
      'Output token limit (1 to ' + MAX_OUTPUT_TOKENS + ')',
      String(DEFAULT_OUTPUT_TOKENS),
    )
    .option('--stream', 'Write text as it arrives')
    .option('--json', 'Print the completed result and usage as JSON')
    .option('--repo <path>', 'Include read-only evidence from this directory')
    .action(async (prompt: string, options: AskOptions) => {
      let started = false;
      try {
        if (options.stream && options.json) {
          throw new Error('Use either --stream or --json.');
        }
        const maxTokens = /^[0-9]+$/.test(options.maxTokens)
          ? Number(options.maxTokens)
          : NaN;
        const implicitScan =
          /^scan my repo(?:sitory)?(?: and give me details)?[.!]?$/i.test(
            prompt.trim(),
          );
        const context =
          options.repo !== undefined || implicitScan
            ? await collectRepositoryPrompt(
                options.repo ?? process.cwd(),
                prompt,
                signal,
              )
            : undefined;
        const result = await ollamaModelProvider.generate({
          model: options.model,
          prompt: context?.prompt ?? prompt,
          maxTokens,
          signal,
          onText: options.stream
            ? async (text, outputSignal) => {
                outputSignal.throwIfAborted();
                started = true;
                if (!process.stdout.write(terminalText(text))) {
                  await once(process.stdout, 'drain', { signal: outputSignal });
                }
              }
            : undefined,
        });
        if (options.stream) {
          console.log();
        } else {
          console.log(
            options.json
              ? JSON.stringify(
                  context
                    ? { ...result, repository: context.repository }
                    : result,
                )
              : terminalText(result.text),
          );
        }
        if (context) {
          if (!options.json) printRepositoryEvidence(context.repository);
          if (!context.repository.complete) process.exitCode = 1;
        }
        if (!options.json && result.finishReason === 'length') {
          console.error('Model output reached the configured limit.');
        }
      } catch (error) {
        if (started) process.stdout.write('\n');
        if (signal?.aborted) {
          console.error(
            'Model request cancelled. Any streamed output is partial.',
          );
          process.exitCode = 130;
        } else {
          const message =
            error instanceof Error ? error.message : String(error);
          const prefix = started
            ? 'Model stream incomplete'
            : 'Model request failed';
          console.error(prefix + ': ' + message);
          process.exitCode = 1;
        }
      }
    });

  program
    .command('scan [path]')
    .description('List repository files while respecting ignore rules')
    .option('--json', 'Print the result as JSON')
    .action(async (inputPath: string | undefined, options: OutputOptions) => {
      try {
        const result = await discoverFiles(inputPath ?? process.cwd(), {
          signal,
        });

        if (options.json) {
          printJsonResult({
            ...result,
            complete: result.warnings.length === 0,
          });
          return;
        }

        console.log(`\nRepository scan: ${result.root}\n`);

        if (result.files.length === 0) {
          console.log('No files found.');
        } else {
          for (const file of result.files) {
            console.log(`  ${file}`);
          }
        }

        console.log(`\nFiles discovered: ${result.files.length}`);

        if (result.warnings.length > 0) {
          console.warn('\nWarnings:');

          for (const warning of result.warnings) {
            console.warn(`  ${warning}`);
          }

          // A partial scan should be visible to scripts and automation.
          process.exitCode = 1;
        }
      } catch (error) {
        signal?.throwIfAborted();
        const message = error instanceof Error ? error.message : String(error);

        console.error(`\nScan failed: ${message}`);
        process.exitCode = 1;
      }
    });

  program
    .command('search <query> [path]')
    .description('Search repository files for a text query')
    .option('--json', 'Print the result as JSON')
    .action(
      async (
        query: string,
        inputPath: string | undefined,
        options: OutputOptions,
      ) => {
        try {
          const result = await searchRepository(
            inputPath ?? process.cwd(),
            query,
            { signal },
          );

          if (options.json) {
            printJsonResult(result);
            return;
          }

          console.log(
            `\nSearch results for "${result.query}" in ${result.root}\n`,
          );

          if (result.matches.length === 0) {
            console.log('No matches found.');
          } else {
            for (const match of result.matches) {
              console.log(
                `${match.path}:${match.line}:${match.column} - ${match.text}`,
              );
            }
          }

          console.log(`\nFiles searched: ${result.filesSearched}`);

          if (!result.complete) {
            console.warn('\nWarning: Search is incomplete.');
            if (result.truncated)
              console.warn(' - Results were truncated (max matches reached).');
            if (result.filesOmitted > 0)
              console.warn(
                ` - ${result.filesOmitted} files were omitted (max files reached).`,
              );
            for (const warning of result.warnings) {
              console.warn(` - ${warning}`);
            }
            process.exitCode = 1;
          }
        } catch (error) {
          signal?.throwIfAborted();
          const message =
            error instanceof Error ? error.message : String(error);
          console.error(`\nSearch failed: ${message}`);
          process.exitCode = 1;
        }
      },
    );

  program
    .command('detect [path]')
    .description('Detect technologies from repository manifests')
    .option('--json', 'Print the result as JSON')
    .action(async (inputPath: string | undefined, options: OutputOptions) => {
      try {
        const result = await detectTechnologies(inputPath ?? process.cwd(), {
          signal,
        });

        if (options.json) {
          printJsonResult({
            ...result,
            complete: result.warnings.length === 0,
          });
          return;
        }

        console.log(`\nTechnology detection: ${JSON.stringify(result.root)}\n`);

        if (result.signals.length === 0) {
          console.log('No supported technology manifests found.');
        }
        for (const signal of result.signals) {
          const source =
            signal.sourcePresent === null
              ? ''
              : signal.sourcePresent
                ? ' (source files found)'
                : ' (no matching source files found)';
          console.log(
            `  ${signal.technology}: ${JSON.stringify(signal.manifest)}${source}`,
          );
        }

        if (result.warnings.length > 0) {
          console.warn('\nTechnology detection is incomplete:');
          for (const warning of result.warnings) {
            console.warn(`  ${JSON.stringify(warning)}`);
          }
          process.exitCode = 1;
        }
      } catch (error) {
        signal?.throwIfAborted();
        const message = error instanceof Error ? error.message : String(error);
        console.error(
          `\nTechnology detection failed: ${JSON.stringify(message)}`,
        );
        process.exitCode = 1;
      }
    });

  program
    .command('analyze [path]')
    .description(
      'Summarize repository structure, technologies, and optional text matches',
    )
    .option('--json', 'Print the result as JSON')
    .option('--query <text>', 'Find literal text in discovered files')
    .action(async (inputPath: string | undefined, options: AnalyzeOptions) => {
      try {
        const result = await analyzeRepository(inputPath ?? process.cwd(), {
          signal,
          ...(options.query === undefined ? {} : { query: options.query }),
        });
        if (options.json) {
          printJsonResult(result);
          return;
        }

        console.log(`\nRepository analysis: ${JSON.stringify(result.root)}\n`);
        console.log(`Files discovered: ${result.structure.fileCount}`);
        for (const directory of result.structure.topLevelDirectories) {
          console.log(
            `  ${JSON.stringify(directory.path)}: ${directory.fileCount} files`,
          );
        }
        console.log(`Technology signals: ${result.signals.length}`);
        for (const { technology, manifest } of result.signals) {
          console.log(`  ${technology}: ${JSON.stringify(manifest)}`);
        }
        if (result.search) {
          console.log(`Search matches: ${result.search.matches.length}`);
          for (const { path, line, column, text } of result.search.matches) {
            console.log(
              `  ${JSON.stringify(path)}:${line}:${column} - ${JSON.stringify(text)}`,
            );
          }
        }
        if (!result.complete) {
          console.warn('\nRepository analysis is incomplete:');
          for (const warning of result.warnings) {
            console.warn(
              `  ${warning.phase}: ${JSON.stringify(warning.message)}`,
            );
          }
          process.exitCode = 1;
        }
      } catch (error) {
        signal?.throwIfAborted();
        const message = error instanceof Error ? error.message : String(error);
        console.error(
          `\nRepository analysis failed: ${JSON.stringify(message)}`,
        );
        process.exitCode = 1;
      }
    });

  registerWorkflowCommand(program, signal);
  registerGithubCommand(program, signal);
  registerKnowledgeCommand(program, signal);
  registerCatalogCommand(program);
  registerOrchestrateCommand(program, signal);
  registerDashboardCommand(program);
  registerIdentityCommand(program);
  registerUsageCommand(program, signal);
  registerChatCommand(program);
  registerMeshCommand(program, signal);
  registerBuildCommand(program, signal);
  registerDesignCommand(program, signal);
  registerExtensionsCommand(program, signal);
  registerPilotCommand(program, signal);
  program
    .command('quality [path]')
    .description(
      'Review local source and dependency metadata without executing project code',
    )
    .option(
      '--advisories <path>',
      'Local npm advisory snapshot with exact affected versions',
    )
    .action(
      async (root: string | undefined, options: { advisories?: string }) => {
        const { reviewRepository } = await import('./core/quality-review.js');
        const result = await reviewRepository(root ?? process.cwd(), {
          ...options,
          signal,
        });
        console.log(JSON.stringify(result));
        if (!result.complete || result.findings.length > 0)
          process.exitCode = 1;
      },
    );
  return program;
}
