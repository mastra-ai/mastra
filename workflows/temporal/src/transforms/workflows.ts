import { readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { basename, join } from 'node:path';
import { generate } from '@babel/generator';
import { parse } from '@babel/parser';
import * as t from '@babel/types';
import { rollup } from 'rollup';
import { toWorkflowType } from '../utils';
import {
  collectCreateStepFactoryBindings,
  collectImportedNames,
  getCreateStepCallFromExpression,
  getCreateStepId,
  getObjectPropertyName,
  isCreateWorkflowCall,
  isIdentifierNamed,
  isStrippedExternalModule,
  isTemporalHelperModule,
  isWorkflowHelperDestructure,
  nodeReferencesName,
  parseModule,
  parserPlugins,
  pruneUnusedTopLevelBindings,
} from './shared';

/**
 * Temporal workflow types must be static so the loader can deterministically map
 * a source workflow to the runtime export name used by the worker.
 */
function getWorkflowIdMetadata(
  workflowConfig: t.ObjectExpression,
  workflowName: string,
  filePath: string,
): { expression: t.Expression; workflowId: string } {
  for (const property of workflowConfig.properties) {
    if (!t.isObjectProperty(property) || getObjectPropertyName(property) !== 'id') {
      continue;
    }

    if (!t.isExpression(property.value)) {
      break;
    }

    if (t.isStringLiteral(property.value)) {
      return {
        expression: t.cloneNode(property.value, true),
        workflowId: property.value.value,
      };
    }

    if (t.isTemplateLiteral(property.value) && property.value.expressions.length === 0) {
      return {
        expression: t.cloneNode(property.value, true),
        workflowId: property.value.quasis[0]?.value.cooked ?? '',
      };
    }

    throw new Error(`Workflow id must be a static string for ${workflowName} in ${filePath}`);
  }

  throw new Error(`Unable to determine workflow id for ${workflowName} in ${filePath}`);
}

type StaticProperty = { readable: true; value?: t.Node } | { readable: false };

function getStaticKey(property: t.ObjectProperty | t.ObjectMethod): string | null {
  if (property.computed && t.isTemplateLiteral(property.key) && property.key.expressions.length === 0) {
    return property.key.quasis[0]?.value.cooked ?? null;
  }

  if (property.computed && t.isStringLiteral(property.key)) {
    return property.key.value;
  }

  return getObjectPropertyName(property);
}

function isDynamicKey(property: t.ObjectProperty | t.ObjectMethod): boolean {
  return (
    property.computed &&
    !t.isStringLiteral(property.key) &&
    !(t.isTemplateLiteral(property.key) && property.key.expressions.length === 0)
  );
}

// A later property overrides an earlier one, so a spread or `[key]` hides `name` only when it
// comes after the last `name` written out in source.
function findStaticProperty(object: t.ObjectExpression, name: string): StaticProperty {
  let found: StaticProperty = { readable: true };

  for (const property of object.properties) {
    if (t.isSpreadElement(property) || isDynamicKey(property)) {
      found = { readable: false };
      continue;
    }

    if (getStaticKey(property) === name) {
      found = t.isObjectProperty(property) ? { readable: true, value: property.value } : { readable: false };
    }
  }

  return found;
}

function getStaticString(node: t.Node | undefined): string | undefined {
  if (t.isStringLiteral(node)) {
    return node.value;
  }

  if (t.isTemplateLiteral(node) && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }

  return undefined;
}

/**
 * Reads a `.sleep()`/`.sleepUntil()` options id at build time, from an object literal or a local
 * `const` holding one. The runtime only uses the id, and forwarding the options expression could
 * reference bindings the generated module does not keep (such as imports from other modules), so
 * an id that cannot be read here falls back to the generated id.
 */
function getStaticTimerId(node: t.Node | undefined, timerIdBindings: Map<string, string>): string | undefined {
  if (t.isIdentifier(node)) {
    return timerIdBindings.get(node.name);
  }

  if (!t.isObjectExpression(node)) {
    return undefined;
  }

  const id = findStaticProperty(node, 'id');
  return id.readable ? getStaticString(id.value) : undefined;
}

function collectTimerIdBindings(program: t.Program): Map<string, string> {
  const timerIdBindings = new Map<string, string>();

  for (const statement of program.body) {
    const declarationStatement = getVariableDeclarationFromStatement(statement);
    if (declarationStatement?.kind !== 'const') {
      continue;
    }

    for (const declaration of declarationStatement.declarations) {
      if (!t.isIdentifier(declaration.id) || !t.isObjectExpression(declaration.init)) {
        continue;
      }

      const id = getStaticTimerId(declaration.init, timerIdBindings);
      if (id !== undefined) {
        timerIdBindings.set(declaration.id.name, id);
      }
    }
  }

  return timerIdBindings;
}

/**
 * Read at build time so runs started outside `TemporalRun` (Schedules, the Temporal CLI) use the
 * workflow's setting too. `TemporalRun` also sends the setting, which covers `options` the build
 * cannot read.
 */
function getWorkflowValidateInputs(
  workflowConfig: t.ObjectExpression,
  workflowName: string,
  filePath: string,
): boolean | undefined {
  const options = findStaticProperty(workflowConfig, 'options');
  if (options.readable && !options.value) {
    return undefined;
  }

  if (options.readable && t.isObjectExpression(options.value)) {
    const validateInputs = findStaticProperty(options.value, 'validateInputs');
    if (validateInputs.readable && !validateInputs.value) {
      return undefined;
    }

    if (validateInputs.readable && t.isBooleanLiteral(validateInputs.value)) {
      return validateInputs.value.value;
    }
  }

  console.warn(
    `[@mastra/temporal] Could not read options.validateInputs of ${workflowName} in ${filePath} at build time. ` +
      'Runs started with run.start() or run.startAsync() use the workflow setting. ' +
      'Runs started another way, such as from a Temporal Schedule, check step input.',
  );
  return undefined;
}

/**
 * The helper runtime lives in its own `.mjs` module so it can be linted and unit-tested
 * like normal code. We parse that file directly here instead of using `Function#toString()`,
 * which keeps fixture output stable under Vitest/Vite instrumentation.
 */
function createTemporalWorkflowHelperStatements(): t.Statement[] {
  const temporalWorkflowRuntimeSource = readFileSync(
    new URL('./temporal-workflow-runtime.mjs', import.meta.url),
    'utf8',
  );

  const helperProgram = parse(temporalWorkflowRuntimeSource, {
    sourceType: 'module',
    plugins: parserPlugins,
  }).program.body;

  return helperProgram.flatMap(statement => {
    if (t.isExportNamedDeclaration(statement) && statement.declaration) {
      return [statement.declaration];
    }

    return [statement];
  });
}

function getTemporalWorkflowRuntimeOptions(program: t.Program): t.ObjectExpression | undefined {
  for (const statement of program.body) {
    const declarationStatement = t.isVariableDeclaration(statement)
      ? statement
      : t.isExportNamedDeclaration(statement) && t.isVariableDeclaration(statement.declaration)
        ? statement.declaration
        : null;

    if (!declarationStatement) {
      continue;
    }

    for (const declaration of declarationStatement.declarations) {
      if (!isWorkflowHelperDestructure(declaration) || !t.isCallExpression(declaration.init)) {
        continue;
      }

      const [temporalParams] = declaration.init.arguments;
      if (!temporalParams || !t.isObjectExpression(temporalParams)) {
        continue;
      }

      const runtimeProperties = new Map<string, t.ObjectProperty>();
      const collectRuntimeProperties = (params: t.ObjectExpression): void => {
        for (const property of params.properties) {
          if (t.isSpreadElement(property)) {
            if (!t.isObjectExpression(property.argument)) {
              continue;
            }
            collectRuntimeProperties(property.argument);
            continue;
          }
          if (!t.isObjectProperty(property) || !t.isExpression(property.value)) {
            continue;
          }
          const name = getObjectPropertyName(property);
          if (name === 'startToCloseTimeout' || name === 'retry') {
            runtimeProperties.set(name, t.objectProperty(t.identifier(name), t.cloneNode(property.value, true)));
          }
        }
      };
      collectRuntimeProperties(temporalParams);
      if (runtimeProperties.size > 0) {
        return t.objectExpression([...runtimeProperties.values()]);
      }
    }
  }
}

/**
 * Walks a chained workflow expression like `createWorkflow(...).then(...).commit()`
 * back to its root `createWorkflow(...)` call while preserving method order.
 */
function parseWorkflowChain(
  node: t.Node,
): { createWorkflowCall: t.CallExpression; methods: { name: string; args: t.Node[] }[] } | null {
  const methods: { name: string; args: t.Node[] }[] = [];
  let current: t.Node = node;

  // Example:
  //   createWorkflow(...).then(stepA).sleep(1000).commit()
  // is peeled from the outside in, producing:
  //   [then(stepA), sleep(1000), commit()]
  while (t.isCallExpression(current) && t.isMemberExpression(current.callee) && !current.callee.computed) {
    if (!t.isIdentifier(current.callee.property)) {
      return null;
    }

    methods.unshift({
      name: current.callee.property.name,
      args: current.arguments as t.Node[],
    });
    current = current.callee.object;
  }

  if (!isCreateWorkflowCall(current)) {
    return null;
  }

  return {
    createWorkflowCall: current,
    methods,
  };
}

/**
 * Maps local `const someStep = createStep({ id: 'some-step' })` bindings to their
 * runtime ids so later chain rewriting can replace identifier references with ids.
 */
function collectStepBindings(program: t.Program): Map<string, string> {
  const stepBindings = new Map<string, string>();
  const stepFactoryBindings = collectCreateStepFactoryBindings(program);

  for (const [factoryName, createStepCall] of stepFactoryBindings) {
    const stepId = getCreateStepId(createStepCall);
    if (stepId) {
      stepBindings.set(factoryName, stepId);
    }
  }

  for (const statement of program.body) {
    if (
      !t.isVariableDeclaration(statement) &&
      !(t.isExportNamedDeclaration(statement) && t.isVariableDeclaration(statement.declaration))
    ) {
      continue;
    }

    const declarationStatement = t.isVariableDeclaration(statement)
      ? statement
      : (statement.declaration as t.VariableDeclaration);

    for (const declaration of declarationStatement.declarations) {
      if (!t.isIdentifier(declaration.id) || !declaration.init) {
        continue;
      }

      const createStepCall = getCreateStepCallFromExpression(declaration.init, stepFactoryBindings);
      const stepId = getCreateStepId(createStepCall);
      if (stepId) {
        stepBindings.set(declaration.id.name, stepId);
      }
    }
  }

  return stepBindings;
}

// The Temporal workflow type the child runs as, and the Mastra workflow id its step records use.
type WorkflowBinding = { workflowType: string; workflowId: string };

function collectWorkflowBindings(program: t.Program, filePath: string): Map<string, WorkflowBinding> {
  const workflowBindings = new Map<string, WorkflowBinding>();

  for (const statement of program.body) {
    if (
      !t.isVariableDeclaration(statement) &&
      !(t.isExportNamedDeclaration(statement) && t.isVariableDeclaration(statement.declaration))
    ) {
      continue;
    }

    const declarationStatement = t.isVariableDeclaration(statement)
      ? statement
      : (statement.declaration as t.VariableDeclaration);

    for (const declaration of declarationStatement.declarations) {
      if (!t.isIdentifier(declaration.id) || !declaration.init) {
        continue;
      }

      const workflowChain = parseWorkflowChain(declaration.init);
      const [workflowConfig] = workflowChain?.createWorkflowCall.arguments ?? [];
      if (!workflowChain || !workflowConfig || !t.isObjectExpression(workflowConfig)) {
        continue;
      }

      const { workflowId } = getWorkflowIdMetadata(workflowConfig, declaration.id.name, filePath);
      workflowBindings.set(declaration.id.name, { workflowType: toWorkflowType(workflowId), workflowId });
    }
  }

  return workflowBindings;
}

/**
 * Accepts the few AST node shapes we allow as "step references" in workflow chains
 * and normalizes them to a single step id string.
 */
function getWorkflowStepName(node: t.Node | null | undefined, stepBindings: Map<string, string>): string | null {
  if (!node) {
    return null;
  }

  if (t.isIdentifier(node)) {
    return stepBindings.get(node.name) ?? node.name;
  }

  if (t.isStringLiteral(node)) {
    return node.value;
  }

  if (t.isCallExpression(node) && t.isIdentifier(node.callee)) {
    return stepBindings.get(node.callee.name) ?? getCreateStepId(node);
  }

  return getCreateStepId(node);
}

/** A nested workflow as the entry the runtime starts as a child Workflow; null for anything else. */
function getChildWorkflowEntry(
  node: t.Node | null | undefined,
  workflowBindings: Map<string, WorkflowBinding>,
): t.ObjectExpression | null {
  const binding = t.isIdentifier(node) ? workflowBindings.get(node.name) : undefined;
  if (!binding) {
    return null;
  }
  return t.objectExpression([
    t.objectProperty(t.identifier('type'), t.stringLiteral('childWorkflow')),
    t.objectProperty(t.identifier('workflowType'), t.stringLiteral(binding.workflowType)),
    t.objectProperty(t.identifier('id'), t.stringLiteral(binding.workflowId)),
  ]);
}

/**
 * Normalizes fluent workflow builder calls into the simpler Temporal runtime shape.
 *
 * Most step references collapse down to step ids so the generated workflow can call
 * activities by id instead of keeping the original `createStep` definitions around.
 */
function rewriteChainMethod(
  method: { name: string; args: t.Node[] },
  filePath: string,
  workflowName: string,
  workflowId: string,
  mappingOrdinal: number,
  stepBindings: Map<string, string>,
  workflowBindings: Map<string, WorkflowBinding>,
  timerIdBindings: Map<string, string>,
): { name: string; args: t.Expression[] } {
  const argNode = (index: number): t.Node | undefined => method.args[index];
  const rewritten = (args: t.Expression[], name = method.name) => ({ name, args });
  // Appends `{ id }` when the builder options name a static id, so the runtime keeps it.
  const withOptions = (first: t.Expression) => {
    const id = getStaticTimerId(method.args[1], timerIdBindings);
    return rewritten(
      id === undefined
        ? [first]
        : [first, t.objectExpression([t.objectProperty(t.identifier('id'), t.stringLiteral(id))])],
    );
  };

  // A step becomes its id, a nested workflow its child Workflow entry.
  const targetOf = (node: t.Node | null | undefined): t.Expression | null => {
    const child = getChildWorkflowEntry(node, workflowBindings);
    if (child) {
      return child;
    }
    const stepName = getWorkflowStepName(node, stepBindings);
    return stepName ? t.stringLiteral(stepName) : null;
  };

  // Each case translates an AST representation of a builder call into the exact
  // argument list expected by our lightweight runtime helper.
  switch (method.name) {
    case 'then': {
      const arg = argNode(0);
      if (t.isIdentifier(arg)) {
        const binding = workflowBindings.get(arg.name);
        if (binding) {
          return rewritten(
            [t.stringLiteral(binding.workflowType), t.stringLiteral(binding.workflowId)],
            'thenWorkflow',
          );
        }
      }

      const name = getWorkflowStepName(arg, stepBindings);
      if (!name) {
        throw new Error(
          `.then() in ${workflowName} (${filePath}) must take a step or workflow identifier (inline createStep calls are not supported)`,
        );
      }
      return rewritten([t.stringLiteral(name)]);
    }

    case 'sleep': {
      const arg = argNode(0);
      if (t.isNumericLiteral(arg)) {
        return withOptions(t.cloneNode(arg, true));
      }
      const name = getWorkflowStepName(arg, stepBindings);
      if (!name) {
        throw new Error(`.sleep() in ${workflowName} (${filePath}) must be a numeric literal or an identifier`);
      }
      return withOptions(t.stringLiteral(name));
    }

    case 'sleepUntil': {
      const arg = argNode(0);
      if (t.isNewExpression(arg) && t.isIdentifier(arg.callee) && arg.callee.name === 'Date') {
        return withOptions(t.cloneNode(arg, true));
      }
      if (t.isStringLiteral(arg) || t.isNumericLiteral(arg)) {
        return withOptions(t.cloneNode(arg, true));
      }
      const name = getWorkflowStepName(arg, stepBindings);
      if (!name) {
        throw new Error(
          `.sleepUntil() in ${workflowName} (${filePath}) must be a Date, string/number literal, or an identifier`,
        );
      }
      // A bare identifier is emitted as `{ fn: name }` so the runtime invokes it as a deadline
      // activity. Emitting the bare name broke identifiers whose value parses as a date (e.g.
      // "jan1"): the runtime read them as a literal deadline instead of an activity.
      return withOptions(t.objectExpression([t.objectProperty(t.identifier('fn'), t.stringLiteral(name))]));
    }

    case 'parallel': {
      const arg = argNode(0);
      if (!t.isArrayExpression(arg)) {
        throw new Error(`.parallel() in ${workflowName} (${filePath}) requires an array literal argument`);
      }
      const entries = arg.elements.map(element => {
        const child = getChildWorkflowEntry(element, workflowBindings);
        if (child) {
          return child;
        }

        const stepId = getWorkflowStepName(element, stepBindings);
        if (!stepId) {
          throw new Error(`Unable to determine step names inside .parallel() in ${workflowName} (${filePath})`);
        }

        return t.objectExpression([
          t.objectProperty(t.identifier('type'), t.stringLiteral('step')),
          t.objectProperty(
            t.identifier('step'),
            t.objectExpression([t.objectProperty(t.identifier('id'), t.stringLiteral(stepId))]),
          ),
        ]);
      });
      return rewritten([t.arrayExpression(entries)]);
    }

    case 'branch': {
      const arg = argNode(0);
      if (!t.isArrayExpression(arg)) {
        throw new Error(
          `.branch() in ${workflowName} (${filePath}) requires an array literal of [condition, step] pairs`,
        );
      }
      const pairs = arg.elements.map(pair => {
        if (!t.isArrayExpression(pair) || pair.elements.length !== 2) {
          throw new Error(
            `.branch() pair in ${workflowName} (${filePath}) must be a 2-element array [condition, step]`,
          );
        }
        const condName = getWorkflowStepName(pair.elements[0], stepBindings);
        const target = targetOf(pair.elements[1]);
        if (!condName || !target) {
          throw new Error(`.branch() condition and step in ${workflowName} (${filePath}) must be identifiers`);
        }
        return t.arrayExpression([t.stringLiteral(condName), target]);
      });
      return rewritten([t.arrayExpression(pairs)]);
    }

    case 'dowhile':
    case 'dountil': {
      const target = targetOf(argNode(0));
      const condName = getWorkflowStepName(argNode(1), stepBindings);
      if (!target || !condName) {
        throw new Error(`.${method.name}() in ${workflowName} (${filePath}) must take (step, condition) identifiers`);
      }
      return rewritten([target, t.stringLiteral(condName)]);
    }

    case 'foreach': {
      const target = targetOf(argNode(0));
      if (!target) {
        throw new Error(`.foreach() in ${workflowName} (${filePath}) must take a step or workflow identifier`);
      }
      const args: t.Expression[] = [target];
      const optsArg = method.args[1];
      if (optsArg && t.isExpression(optsArg)) {
        args.push(t.cloneNode(optsArg, true));
      }
      return rewritten(args);
    }

    case 'map': {
      const callback = argNode(0);
      if (t.isObjectExpression(callback)) {
        throw new Error(
          `.map() in ${workflowName} (${filePath}) does not yet support declarative object mappings; use a callback mapping`,
        );
      }
      if (!t.isArrowFunctionExpression(callback) && !t.isFunctionExpression(callback) && !t.isIdentifier(callback)) {
        throw new Error(
          `.map() in ${workflowName} (${filePath}) requires an inline function or a statically declared function identifier`,
        );
      }
      const args: t.Expression[] = [t.stringLiteral(`mapping_${workflowId}_${mappingOrdinal}`)];
      const optsArg = method.args[1];
      if (optsArg && t.isExpression(optsArg)) {
        args.push(t.cloneNode(optsArg, true));
      }
      return rewritten(args);
    }

    case 'commit':
      return rewritten([]);

    default:
      throw new Error(`Unsupported workflow chain method .${method.name}() in ${workflowName} (${filePath})`);
  }
}

function getExportedName(node: t.Identifier | t.StringLiteral): string {
  return t.isIdentifier(node) ? node.name : node.value;
}

/**
 * Materializes one transformed workflow export.
 *
 * Instead of preserving the original `const workflow = createWorkflow(...)` shape,
 * we emit a deterministic exported function whose name matches Temporal's runtime
 * lookup and whose body delegates into the injected helper runtime.
 */
function createTemporalWorkflowStatements(
  exportName: string,
  workflowId: t.Expression,
  workflowIdValue: string,
  methods: { name: string; args: t.Node[] }[],
  filePath: string,
  includeCommit: boolean,
  stepBindings: Map<string, string>,
  workflowBindings: Map<string, WorkflowBinding>,
  timerIdBindings: Map<string, string>,
  runtimeOptions?: t.ObjectExpression,
  validateInputs?: boolean,
): t.Statement[] {
  // Start from `createWorkflow(<static id>)` and rebuild the chain one call at a time
  // using normalized arguments from `rewriteChainMethod`.
  const createWorkflowArgs = [t.cloneNode(workflowId, true)];
  const optionProperties = runtimeOptions ? runtimeOptions.properties.map(property => t.cloneNode(property, true)) : [];

  if (validateInputs !== undefined) {
    optionProperties.push(t.objectProperty(t.identifier('validateInputs'), t.booleanLiteral(validateInputs)));
  }

  if (optionProperties.length > 0) {
    createWorkflowArgs.push(t.objectExpression(optionProperties));
  }

  let expression: t.Expression = t.callExpression(t.identifier('createWorkflow'), createWorkflowArgs);
  let mappingOrdinal = 0;

  for (const method of methods) {
    const rewrittenMethod = rewriteChainMethod(
      method,
      filePath,
      exportName,
      workflowIdValue,
      mappingOrdinal,
      stepBindings,
      workflowBindings,
      timerIdBindings,
    );
    if (method.name === 'map') {
      mappingOrdinal += 1;
    }
    expression = t.callExpression(
      t.memberExpression(expression, t.identifier(rewrittenMethod.name)),
      rewrittenMethod.args,
    );
  }

  if (includeCommit && !methods.some(m => m.name === 'commit')) {
    expression = t.callExpression(t.memberExpression(expression, t.identifier('commit')), []);
  }

  const argsParam = t.identifier('args');
  // Temporal loads workflows by exported symbol name, so we wrap the rebuilt graph
  // in a named exported function instead of leaving the original builder object.
  const lambda = t.arrowFunctionExpression(
    [argsParam],
    t.blockStatement([t.returnStatement(t.callExpression(expression, [t.identifier('args')]))]),
  );

  const declaration = t.variableDeclaration('const', [t.variableDeclarator(t.identifier(exportName), lambda)]);

  return [t.exportNamedDeclaration(declaration)];
}

export interface BuildTemporalWorkflowOptions {
  /** Reserved for future loader options. */
}

export interface TemporalWorkflowExport {
  exportName: string;
  workflowId: string;
}

export interface BuildTemporalWorkflowModuleResult {
  code: string;
  workflows: TemporalWorkflowExport[];
}

function getTemporalWorkflowExportFromDeclaration(
  declaration: t.VariableDeclarator,
  filePath: string,
): TemporalWorkflowExport | null {
  if (!t.isIdentifier(declaration.id) || !declaration.init) {
    return null;
  }

  const workflowChain = parseWorkflowChain(declaration.init);
  if (!workflowChain) {
    return null;
  }

  const [workflowConfig] = workflowChain.createWorkflowCall.arguments;
  if (!workflowConfig || !t.isObjectExpression(workflowConfig)) {
    throw new Error(`Unable to determine workflow config for ${declaration.id.name} in ${filePath}`);
  }

  const { workflowId } = getWorkflowIdMetadata(workflowConfig, declaration.id.name, filePath);
  return {
    exportName: toWorkflowType(workflowId),
    workflowId,
  };
}

function getVariableDeclarationFromStatement(statement: t.Statement): t.VariableDeclaration | null {
  if (t.isVariableDeclaration(statement)) {
    return statement;
  }

  if (t.isExportNamedDeclaration(statement) && t.isVariableDeclaration(statement.declaration)) {
    return statement.declaration;
  }

  return null;
}

function getCommittedWorkflowName(statement: t.Statement): string | null {
  if (!t.isExpressionStatement(statement)) {
    return null;
  }

  const { expression } = statement;
  if (
    !t.isCallExpression(expression) ||
    !t.isMemberExpression(expression.callee) ||
    expression.callee.computed ||
    !isIdentifierNamed(expression.callee.property, 'commit') ||
    !t.isIdentifier(expression.callee.object)
  ) {
    return null;
  }

  return expression.callee.object.name;
}

const nodeBuiltinModules = new Set(builtinModules.flatMap(moduleName => [moduleName, `node:${moduleName}`]));

function isNodeBuiltinModule(moduleId: string): boolean {
  return nodeBuiltinModules.has(moduleId);
}

interface WorkflowTransformState {
  statements: t.Statement[];
  workflowNames: Set<string>;
  committedWorkflowNames: Set<string>;
  inlineExportedWorkflowNames: Set<string>;
  strippedNames: Set<string>;
  stepBindings: Map<string, string>;
  workflowBindings: Map<string, WorkflowBinding>;
  timerIdBindings: Map<string, string>;
  workflowExports: TemporalWorkflowExport[];
  runtimeOptions?: t.ObjectExpression;
}

function createWorkflowTransformState(program: t.Program, filePath: string): WorkflowTransformState {
  return {
    statements: [...createTemporalWorkflowHelperStatements()],
    workflowNames: new Set<string>(),
    committedWorkflowNames: new Set<string>(),
    inlineExportedWorkflowNames: new Set<string>(),
    strippedNames: new Set<string>(),
    stepBindings: collectStepBindings(program),
    workflowBindings: collectWorkflowBindings(program, filePath),
    timerIdBindings: collectTimerIdBindings(program),
    workflowExports: [],
    runtimeOptions: getTemporalWorkflowRuntimeOptions(program),
  };
}

function collectWorkflowDeclarationMetadata(statement: t.Statement, state: WorkflowTransformState): void {
  const declarationStatement = getVariableDeclarationFromStatement(statement);
  if (!declarationStatement) {
    return;
  }

  for (const declaration of declarationStatement.declarations) {
    if (!t.isIdentifier(declaration.id) || !declaration.init) {
      continue;
    }

    if (!parseWorkflowChain(declaration.init)) {
      continue;
    }

    state.workflowNames.add(declaration.id.name);
    if (t.isExportNamedDeclaration(statement)) {
      state.inlineExportedWorkflowNames.add(declaration.id.name);
    }
  }
}

function collectWorkflowExportMetadata(statement: t.Statement, state: WorkflowTransformState): void {
  if (t.isExportNamedDeclaration(statement) && statement.declaration == null && statement.source == null) {
    for (const specifier of statement.specifiers) {
      if (!t.isExportSpecifier(specifier) || !t.isIdentifier(specifier.local)) {
        continue;
      }

      if (!state.workflowNames.has(specifier.local.name)) {
        continue;
      }

      if (getExportedName(specifier.exported) === specifier.local.name) {
        state.inlineExportedWorkflowNames.add(specifier.local.name);
      }
    }
  }
}

function collectWorkflowTransformMetadata(program: t.Program, state: WorkflowTransformState): void {
  for (const statement of program.body) {
    collectWorkflowDeclarationMetadata(statement, state);

    const committedWorkflowName = getCommittedWorkflowName(statement);
    if (committedWorkflowName) {
      state.committedWorkflowNames.add(committedWorkflowName);
    }

    collectWorkflowExportMetadata(statement, state);
  }
}

function rewriteWorkflowImportDeclaration(statement: t.ImportDeclaration, state: WorkflowTransformState): void {
  if (statement.source.value === '@mastra/core/workflows') {
    const retainedSpecifiers = statement.specifiers.filter(
      specifier =>
        !(
          t.isImportSpecifier(specifier) &&
          t.isIdentifier(specifier.imported) &&
          (specifier.imported.name === 'createWorkflow' || specifier.imported.name === 'createStep')
        ),
    );

    if (retainedSpecifiers.length > 0) {
      state.statements.push(t.importDeclaration(retainedSpecifiers, t.stringLiteral(statement.source.value)));
    }
    return;
  }

  if (isTemporalHelperModule(statement.source.value) || isStrippedExternalModule(statement.source.value)) {
    for (const name of collectImportedNames(statement)) {
      state.strippedNames.add(name);
    }
    return;
  }

  state.statements.push(statement);
}

function getNormalizedWorkflowBindingName(name: string, state: WorkflowTransformState): string | null {
  if (!state.workflowNames.has(name)) {
    return null;
  }

  return state.workflowBindings.get(name)?.workflowType ?? name;
}

function rewriteWorkflowNamedExport(statement: t.ExportNamedDeclaration, state: WorkflowTransformState): void {
  if (statement.source != null) {
    return;
  }

  const retainedSpecifiers = statement.specifiers.flatMap(specifier => {
    if (!t.isExportSpecifier(specifier) || !t.isIdentifier(specifier.local)) {
      return [];
    }

    const normalizedLocalName = getNormalizedWorkflowBindingName(specifier.local.name, state);
    if (!normalizedLocalName || getExportedName(specifier.exported) === specifier.local.name) {
      return [];
    }

    return [t.exportSpecifier(t.identifier(normalizedLocalName), t.cloneNode(specifier.exported))];
  });

  if (retainedSpecifiers.length > 0) {
    state.statements.push(t.exportNamedDeclaration(null, retainedSpecifiers));
  }
}

function rewriteWorkflowVariableDeclaration(
  statement: t.Statement,
  filePath: string,
  state: WorkflowTransformState,
): void {
  const declarationStatement = getVariableDeclarationFromStatement(statement);
  if (!declarationStatement) {
    return;
  }

  const declarations: t.VariableDeclarator[] = [];

  for (const declaration of declarationStatement.declarations) {
    if (isWorkflowHelperDestructure(declaration)) {
      continue;
    }

    if (t.isIdentifier(declaration.id) && state.stepBindings.has(declaration.id.name)) {
      state.strippedNames.add(declaration.id.name);
      continue;
    }

    if (!t.isIdentifier(declaration.id) || !declaration.init) {
      declarations.push(declaration);
      continue;
    }

    // If this initializer is a workflow builder chain, convert it into a new
    // exported runtime function. Otherwise keep it as-is unless it only exists
    // to support stripped `createStep` code.
    const workflowChain = parseWorkflowChain(declaration.init);
    if (!workflowChain && nodeReferencesName(declaration.init, state.strippedNames)) {
      state.strippedNames.add(declaration.id.name);
      continue;
    }

    if (!workflowChain) {
      declarations.push(declaration);
      continue;
    }

    const [workflowConfig] = workflowChain.createWorkflowCall.arguments;
    if (!workflowConfig || !t.isObjectExpression(workflowConfig)) {
      throw new Error(`Unable to determine workflow config for ${declaration.id.name} in ${filePath}`);
    }

    const { expression: workflowId, workflowId: workflowIdValue } = getWorkflowIdMetadata(
      workflowConfig,
      declaration.id.name,
      filePath,
    );
    const workflowExport = getTemporalWorkflowExportFromDeclaration(declaration, filePath);
    if (!workflowExport) {
      throw new Error(`Unable to determine workflow export for ${declaration.id.name} in ${filePath}`);
    }

    // The source binding name is irrelevant at runtime. Temporal looks up the
    // workflow by type, so we derive the exported symbol from the static id.
    const { exportName } = workflowExport;

    state.workflowExports.push(workflowExport);
    state.statements.push(
      ...createTemporalWorkflowStatements(
        exportName,
        workflowId,
        workflowIdValue,
        workflowChain.methods,
        filePath,
        state.committedWorkflowNames.has(declaration.id.name),
        state.stepBindings,
        state.workflowBindings,
        state.timerIdBindings,
        state.runtimeOptions,
        getWorkflowValidateInputs(workflowConfig, declaration.id.name, filePath),
      ),
    );
  }

  if (declarations.length > 0) {
    const cloned = declarations.map(declaration => t.cloneNode(declaration, true));
    state.statements.push(t.variableDeclaration(declarationStatement.kind, cloned));
  }
}

function rewriteWorkflowStatement(statement: t.Statement, filePath: string, state: WorkflowTransformState): void {
  if (t.isImportDeclaration(statement)) {
    rewriteWorkflowImportDeclaration(statement, state);
    return;
  }

  if (getCommittedWorkflowName(statement)) {
    return;
  }

  if (t.isExportNamedDeclaration(statement)) {
    if (statement.declaration == null) {
      rewriteWorkflowNamedExport(statement, state);
      return;
    }

    if (t.isVariableDeclaration(statement.declaration)) {
      rewriteWorkflowVariableDeclaration(statement, filePath, state);
      return;
    }

    state.statements.push(statement.declaration);
    return;
  }

  if (t.isExportDefaultDeclaration(statement) && t.isIdentifier(statement.declaration)) {
    const normalizedLocalName = getNormalizedWorkflowBindingName(statement.declaration.name, state);
    if (normalizedLocalName) {
      state.statements.push(t.exportDefaultDeclaration(t.identifier(normalizedLocalName)));
    }
    return;
  }

  if (getVariableDeclarationFromStatement(statement)) {
    rewriteWorkflowVariableDeclaration(statement, filePath, state);
    return;
  }

  state.statements.push(statement);
}

async function finalizeWorkflowModule(state: WorkflowTransformState): Promise<BuildTemporalWorkflowModuleResult> {
  const transformedSource = generate(t.file(t.program(pruneUnusedTopLevelBindings(state.statements), [], 'module')), {
    sourceMaps: true,
  });

  return {
    ...transformedSource,
    workflows: state.workflowExports,
  };
}

/**
 * Transforms a user-authored workflow module into a Temporal-friendly module:
 * - strips Mastra/Temporal setup that cannot run in the workflow sandbox
 * - rewrites fluent workflow chains into deterministic exported functions
 * - returns registry metadata so the entry module can re-export the right names
 */
export async function buildTemporalWorkflowModule(
  entryFile: string,
  outputDirectory: string,
  outputFileName: string,
): Promise<{ outputPath: string }> {
  const bundle = await rollup({
    input: entryFile,
    treeshake: 'smallest',
    logLevel: 'silent',
    plugins: [
      {
        name: 'temporal-workflow-transform',
        transform(code, id) {
          const ast = parseModule(id, code);
          const state = createWorkflowTransformState(ast.program, id);
          collectWorkflowTransformMetadata(ast.program, state);
          for (const statement of ast.program.body) {
            // We rewrite only the top-level workflow declarations/exports and keep unrelated
            // module code intact unless it becomes dead after step/workflow stripping.
            rewriteWorkflowStatement(statement, id, state);
          }

          return finalizeWorkflowModule(state);
        },
      },
    ],
  });

  try {
    const baseName = basename(outputFileName);
    const outputOptions = {
      dir: outputDirectory,
      entryFileNames: outputFileName,
      chunkFileNames: `${baseName}-[hash].mjs`,
      format: 'esm' as const,
      sourcemap: 'inline' as const,
    };
    const generated = await bundle.generate(outputOptions);
    const forbiddenImport = generated.output
      .filter(output => output.type === 'chunk')
      .flatMap(chunk => [...chunk.imports, ...chunk.dynamicImports])
      .find(isNodeBuiltinModule);

    if (forbiddenImport) {
      throw new Error(
        `Temporal workflow bundle cannot depend on Node.js builtin '${forbiddenImport}'. ` +
          'Move the dependency into an activity or remove it from workflow initialization.',
      );
    }

    const { output } = await bundle.write(outputOptions);

    return {
      outputPath: join(outputDirectory, output.find(chunk => chunk.type === 'chunk' && chunk.isEntry)!.fileName),
    };
  } finally {
    await bundle.close();
  }
}
