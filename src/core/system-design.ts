import { createHash } from 'node:crypto';
import path from 'node:path';
import { loadFilePlan } from './file-workflow.js';
import { planInventoryBuild, reviewInventoryPlan } from './inventory-build.js';
import { readLocalJson } from './project-knowledge.js';
import { secretLines } from './quality-review.js';

function object(value: unknown, location: string, names: string[]) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== names.length ||
    !names.every((name) => Object.hasOwn(value, name))
  )
    throw new Error(
      `${location} requires exactly these fields: ${names.join(', ')}.`,
    );
  return value as Record<string, unknown>;
}

function text(value: unknown, location: string) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    Buffer.byteLength(value) > 512 ||
    /\p{C}/u.test(value) ||
    secretLines(value).length
  )
    throw new Error(
      `Use nonblank, secret-free text of up to 512 bytes for ${location}.`,
    );
  return value.trim();
}

function id(value: unknown, location: string) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/u.test(value))
    throw new Error(`Use a lowercase identifier for ${location}.`);
  return value;
}

function list<T>(
  value: unknown,
  location: string,
  parse: (item: unknown, location: string) => T,
  min = 1,
) {
  if (!Array.isArray(value) || value.length < min || value.length > 24)
    throw new Error(`Provide ${min} to 24 entries for ${location}.`);
  return value.map((item: unknown, index) =>
    parse(item, `${location}[${index}]`),
  );
}

function indexBy<T extends { id: string }>(entries: T[], location: string) {
  const map = new Map(entries.map((entry) => [entry.id, entry]));
  if (map.size !== entries.length)
    throw new Error(`Duplicate identifier in ${location}.`);
  return map;
}

function reference<T>(map: Map<string, T>, key: string, location: string) {
  const item = map.get(key);
  if (!item) throw new Error(`Unknown ${location} reference: ${key}.`);
  return item;
}

function links<T>(map: Map<string, T>, keys: string[], location: string) {
  if (new Set(keys).size !== keys.length)
    throw new Error(`Duplicate reference in ${location}.`);
  return keys.map((key) => reference(map, key, location));
}

export function inspectSystemDesign(value: unknown) {
  const draft = object(value, 'Design', [
    'version',
    'title',
    'goals',
    'constraints',
    'assumptions',
    'questions',
    'requirements',
    'zones',
    'components',
    'interfaces',
    'schemas',
    'decisions',
    'traces',
    'implementation',
  ]);
  if (draft.version !== 1) throw new Error('Unsupported design version.');
  const goals = list(draft.goals, 'goals', (value, at) => {
    const item = object(value, at, ['id', 'statement']);
    return { id: id(item.id, at), statement: text(item.statement, at) };
  });
  const requirements = list(draft.requirements, 'requirements', (value, at) => {
    const item = object(value, at, ['id', 'goal', 'statement']);
    return {
      id: id(item.id, at),
      goal: id(item.goal, at),
      statement: text(item.statement, at),
    };
  });
  const zones = list(draft.zones, 'zones', (value, at) => {
    const item = object(value, at, ['id', 'boundary']);
    return { id: id(item.id, at), boundary: text(item.boundary, at) };
  });
  const components = list(draft.components, 'components', (value, at) => {
    const item = object(value, at, ['id', 'zone', 'responsibility']);
    return {
      id: id(item.id, at),
      zone: id(item.zone, at),
      responsibility: text(item.responsibility, at),
    };
  });
  const interfaces = list(draft.interfaces, 'interfaces', (value, at) => {
    const item = object(value, at, [
      'id',
      'from',
      'to',
      'operation',
      'request',
      'response',
      'control',
    ]);
    return {
      id: id(item.id, at),
      from: id(item.from, at),
      to: id(item.to, at),
      operation: text(item.operation, at),
      request: text(item.request, at),
      response: text(item.response, at),
      control: item.control === null ? null : text(item.control, at),
    };
  });
  const schemas = list(draft.schemas, 'schemas', (value, at) => {
    const item = object(value, at, ['id', 'component', 'fields']);
    const fields = list(item.fields, `${at}.fields`, (value, fieldPath) => {
      const field = object(value, fieldPath, ['id', 'type', 'rule']);
      return {
        id: id(field.id, fieldPath),
        type: text(field.type, fieldPath),
        rule: text(field.rule, fieldPath),
      };
    });
    indexBy(fields, `${at}.fields`);
    return { id: id(item.id, at), component: id(item.component, at), fields };
  });
  const decisions = list(draft.decisions, 'decisions', (value, at) => {
    const item = object(value, at, [
      'id',
      'selected',
      'reason',
      'alternatives',
    ]);
    const alternatives = list(
      item.alternatives,
      `${at}.alternatives`,
      (value, alternativePath) => {
        const option = object(value, alternativePath, [
          'id',
          'benefit',
          'cost',
        ]);
        return {
          id: id(option.id, alternativePath),
          benefit: text(option.benefit, alternativePath),
          cost: text(option.cost, alternativePath),
        };
      },
      2,
    );
    const selected = id(item.selected, at);
    reference(
      indexBy(alternatives, `${at}.alternatives`),
      selected,
      'selected alternative',
    );
    return {
      id: id(item.id, at),
      selected,
      reason: text(item.reason, at),
      alternatives,
    };
  });
  const traces = list(draft.traces, 'traces', (value, at) => {
    const item = object(value, at, [
      'requirement',
      'interfaces',
      'schemas',
      'decisions',
    ]);
    return {
      id: id(item.requirement, at),
      interfaces: list(item.interfaces, at, id),
      schemas: list(item.schemas, at, id),
      decisions: list(item.decisions, at, id),
    };
  });
  const implementation = list(
    draft.implementation,
    'implementation',
    (value, at) => {
      const item = object(value, at, ['requirement', 'request', 'checks']);
      const checks = list(item.checks, `${at}.checks`, (value, checkPath) => {
        const check = object(value, checkPath, ['quantity', 'expected']);
        if (
          typeof check.quantity !== 'number' ||
          !Number.isSafeInteger(check.quantity) ||
          check.quantity < 0 ||
          check.quantity > 1_000_000_000 ||
          (check.expected !== 'low' && check.expected !== 'normal')
        )
          throw new Error(`Invalid inventory acceptance case at ${checkPath}.`);
        return { quantity: check.quantity, expected: check.expected };
      });
      if (
        new Set(checks.map(({ quantity }) => quantity)).size !== checks.length
      )
        throw new Error(`Duplicate inventory quantity at ${at}.`);
      return {
        id: id(item.requirement, at),
        request: text(item.request, at),
        checks,
      };
    },
  );

  const goalIndex = indexBy(goals, 'goals');
  const requirementsIndex = indexBy(requirements, 'requirements');
  const zoneIndex = indexBy(zones, 'zones');
  const componentIndex = indexBy(components, 'components');
  const interfaceIndex = indexBy(interfaces, 'interfaces');
  const schemaIndex = indexBy(schemas, 'schemas');
  const decisionIndex = indexBy(decisions, 'decisions');
  const traceIndex = indexBy(traces, 'traces');
  indexBy(implementation, 'implementation');
  for (const req of requirements) {
    reference(goalIndex, req.goal, 'goal');
    reference(traceIndex, req.id, 'requirement trace');
  }
  for (const item of components) reference(zoneIndex, item.zone, 'trust zone');
  for (const item of schemas)
    reference(componentIndex, item.component, 'schema component');
  for (const flow of interfaces) {
    const from = reference(componentIndex, flow.from, 'interface source');
    const to = reference(componentIndex, flow.to, 'interface destination');
    if (from === to)
      throw new Error(`Interface ${flow.id} must connect distinct components.`);
    if (from.zone !== to.zone && !flow.control)
      throw new Error(
        `Interface ${flow.id} crosses a trust boundary without a control.`,
      );
  }
  for (const trace of traces) {
    reference(requirementsIndex, trace.id, 'traced requirement');
    const flows = links(interfaceIndex, trace.interfaces, 'trace interface');
    for (const schema of links(schemaIndex, trace.schemas, 'trace schema')) {
      if (
        !flows.some(
          (flow) =>
            flow.from === schema.component || flow.to === schema.component,
        )
      )
        throw new Error(
          `Schema ${schema.id} is disconnected from the interfaces for ${trace.id}.`,
        );
    }
    links(decisionIndex, trace.decisions, 'trace decision');
  }
  for (const item of implementation)
    reference(requirementsIndex, item.id, 'implementation requirement');

  const design = {
    version: 1,
    title: text(draft.title, 'title'),
    goals,
    constraints: list(draft.constraints, 'constraints', text),
    assumptions: list(draft.assumptions, 'assumptions', text, 0),
    questions: list(draft.questions, 'questions', text, 0),
    requirements,
    zones,
    components,
    interfaces,
    schemas,
    decisions,
    traces,
    implementation,
  };
  const diagram = ['flowchart LR'];
  const safeName = (value: string) => value.replaceAll('-', '_');
  for (const zone of zones) {
    diagram.push(`  subgraph zone_${safeName(zone.id)} ["${zone.id}"]`);
    for (const component of components.filter(
      (entry) => entry.zone === zone.id,
    ))
      diagram.push(`    node_${safeName(component.id)}["${component.id}"]`);
    diagram.push('  end');
  }
  for (const flow of interfaces)
    diagram.push(
      `  node_${safeName(flow.from)} -->|${flow.id}| node_${safeName(flow.to)}`,
    );
  return {
    design,
    designDigest: createHash('sha256')
      .update(JSON.stringify(design))
      .digest('hex'),
    diagram: diagram.join('\n') + '\n',
  };
}

export async function loadSystemDesign(filename: string) {
  return inspectSystemDesign(
    await readLocalJson(path.resolve(filename), 65_536),
  );
}

export async function reviewSystemDesign(
  options: {
    design: string;
    requirement: string;
    plan: string;
    repo: string;
    expectDesign: string;
    approvePlan: string;
  },
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const report = await loadSystemDesign(options.design);
  if (options.expectDesign !== report.designDigest)
    throw new Error('Design digest differs from the reviewed design.');
  const requirement = report.design.requirements.find(
    ({ id }) => id === options.requirement,
  );
  const implementation = report.design.implementation.find(
    ({ id }) => id === options.requirement,
  );
  if (!requirement || !implementation)
    throw new Error('No implementation mapping for that design requirement.');
  const saved = reviewInventoryPlan(await loadFilePlan(options.plan, signal));
  if (options.approvePlan !== saved.approval)
    throw new Error('Approval differs from the reviewed implementation plan.');
  if (saved.task.requirement !== implementation.request)
    throw new Error('Implementation request differs from the design mapping.');
  const fresh = await planInventoryBuild(
    options.repo,
    implementation.request,
    signal,
  );
  if (fresh.approval !== saved.approval)
    throw new Error(
      'The repository snapshot or Git revision changed. Review a fresh plan.',
    );
  const results = implementation.checks.map((check) => {
    const result = fresh.acceptance.find(
      ({ quantity }) => quantity === check.quantity,
    );
    if (!result?.passed || result.actual !== check.expected)
      throw new Error(
        `Plan does not verify the design acceptance case for quantity ${check.quantity}.`,
      );
    return result;
  });
  const trace = report.design.traces.find(({ id }) => id === requirement.id);
  return {
    status: 'verified',
    readOnly: true,
    designDigest: report.designDigest,
    requirement,
    trace,
    diagram: report.diagram,
    implementation: {
      approval: fresh.approval,
      branch: fresh.git?.branch,
      revision: fresh.git?.head,
      diff: fresh.diff,
      findings: fresh.findings,
      acceptance: results,
    },
  };
}
