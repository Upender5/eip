import type { Command } from 'commander';

export function registerDesignCommand(program: Command, signal?: AbortSignal) {
  const design = program
    .command('design')
    .description('Validate and review a local system design');

  design
    .command('inspect <spec>')
    .description(
      'Show requirements, topology, decisions, and the design digest',
    )
    .option('--diagram', 'Print only the generated Mermaid flowchart')
    .action(async (spec: string, { diagram }: { diagram?: boolean }) => {
      const { loadSystemDesign } = await import('./core/system-design.js');
      signal?.throwIfAborted();
      const report = await loadSystemDesign(spec);
      signal?.throwIfAborted();
      if (diagram) process.stdout.write(report.diagram);
      else console.log(JSON.stringify(report));
    });

  design
    .command('review <spec> <requirement>')
    .description(
      'Verify one requirement against an exact reviewed Stage 16 plan',
    )
    .requiredOption(
      '--repo <path>',
      'Original inventory fixture Git repository',
    )
    .requiredOption('--plan <path>', 'Saved Stage 16 build plan JSON')
    .requiredOption(
      '--expect-design <digest>',
      'Design digest from the inspected design',
    )
    .requiredOption('--approve-plan <digest>', 'Reviewed Stage 16 plan digest')
    .action(
      async (
        spec: string,
        requirement: string,
        options: {
          repo: string;
          plan: string;
          expectDesign: string;
          approvePlan: string;
        },
      ) => {
        const { reviewSystemDesign } = await import('./core/system-design.js');
        console.log(
          JSON.stringify(
            await reviewSystemDesign(
              { ...options, design: spec, requirement },
              signal,
            ),
          ),
        );
      },
    );
}
