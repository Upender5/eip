import type { Command } from 'commander';
import {
  CONTEXT_TOKENS,
  DEFAULT_OUTPUT_TOKENS,
} from './core/model-provider.js';

function wholeNumber(value: string) {
  return /^\d+$/u.test(value) ? Number(value) : Number.NaN;
}

export function registerUsageCommand(program: Command, signal?: AbortSignal) {
  const usage = program
    .command('usage')
    .description('Run local generation with project context and usage limits')
    .requiredOption('--db <path>', 'Local controller identity database');
  const db = () => usage.opts<{ db: string }>().db;
  const json = (value: unknown) => console.log(JSON.stringify(value));
  const service = () => import('./core/generation-usage.js');
  const scope = (workspace: string, project: string) => ({
    workspace,
    project,
    token: process.env.EIP_IDENTITY_TOKEN,
  });

  usage
    .command('profile')
    .description('Show the verified local model profile')
    .action(async () => json(await (await service()).generationProfile(db())));
  usage
    .command('report <workspace> <project>')
    .description('Show project-scoped usage and the daily reset time')
    .action(async (workspace: string, project: string) =>
      json(
        await (
          await service()
        ).generationUsageReport(db(), scope(workspace, project)),
      ),
    );
  usage
    .command('limits <workspace>')
    .description('Set daily usage limits as the local OS operator')
    .requiredOption('--workspace-tokens <count>')
    .requiredOption('--project-tokens <count>')
    .requiredOption('--user-tokens <count>')
    .requiredOption('--model-tokens <count>')
    .requiredOption('--concurrent <count>')
    .action(
      async (
        workspace: string,
        options: {
          workspaceTokens: string;
          projectTokens: string;
          userTokens: string;
          modelTokens: string;
          concurrent: string;
        },
      ) =>
        json(
          await (
            await service()
          ).setGenerationLimits(db(), workspace, {
            workspaceTokens: wholeNumber(options.workspaceTokens),
            projectTokens: wholeNumber(options.projectTokens),
            userTokens: wholeNumber(options.userTokens),
            modelTokens: wholeNumber(options.modelTokens),
            concurrent: wholeNumber(options.concurrent),
          }),
        ),
    );
  for (const operation of ['preview', 'ask'] as const) {
    const mode = usage
      .command(operation + ' <workspace> <project> <prompt>')
      .description(
        operation === 'preview'
          ? 'Estimate context and check available usage without generating'
          : 'Generate using the project budget and print the context and usage receipt',
      )
      .option(
        '--context-tokens <count>',
        'Request context including the reply reserve',
        String(CONTEXT_TOKENS),
      )
      .option(
        '--max-tokens <count>',
        'Maximum reply tokens',
        String(DEFAULT_OUTPUT_TOKENS),
      )
      .option(
        '--evidence <text>',
        'Include optional text evidence in memory; repeat as needed',
        (value: string, previous: string[]) => [...previous, value],
        [],
      );
    if (operation === 'ask')
      mode.option(
        '--request-id <uuid>',
        'Use a single-use request ID to prevent duplicate dispatch',
      );
    mode.action(
      async (
        workspace: string,
        project: string,
        prompt: string,
        options: {
          contextTokens: string;
          maxTokens: string;
          evidence: string[];
          requestId?: string;
        },
      ) => {
        const usageService = await service();
        const request = {
          ...scope(workspace, project),
          prompt,
          evidence: options.evidence,
          contextTokens: wholeNumber(options.contextTokens),
          replyTokens: wholeNumber(options.maxTokens),
          requestId: options.requestId,
          signal,
        };
        if (operation === 'preview') {
          json(await usageService.previewGeneration(db(), request));
        } else {
          const { ollamaModelProvider } = await import('./core/ollama.js');
          json(
            await usageService.generateWithUsage(
              db(),
              request,
              ollamaModelProvider,
            ),
          );
        }
      },
    );
  }
}
