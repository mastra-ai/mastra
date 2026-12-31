import path, { basename, join } from 'node:path';
import { generate } from '@babel/generator';
import { parse } from '@babel/parser';
import * as t from '@babel/types';
import { rollup } from 'rollup';
import type { SourceMapInput } from 'rollup';
import {
  collectCreateStepFactoryBindings,
  collectImportedNames,
  collectInlineCreateSteps,
  createExportedStepStatement,
  getCreateStepCallFromExpression,
  getCreateStepId,
  getObjectPropertyName,
  getStepNameFromCall,
  hasCreateWorkflowCall,
  isCreateStepCall,
  isStrippedExternalModule,
  isTemporalHelperModule,
  isWorkflowHelperDestructure,
  nodeReferencesName,
  parserPlugins,
  pruneUnusedTopLevelBindings,
  walk,
} from './shared';

export interface TemporalActivityBinding {
  exportName: string;
  stepId: string;
}

export interface BuildTemporalActivitiesModuleResult {
  outputPath: string;
  activityBindings: TemporalActivityBinding[];
}

export function collectTemporalActivityBindings(sourceText: string, filePath: string): TemporalActivityBinding[] {
  const ast = parse(sourceText, {
    sourceType: 'module',
    plugins: parserPlugins,
    sourceFilename: filePath,
  });

  const bindings: TemporalActivityBinding[] = [];
  const seenNames = new Set<string>();
  const stepFactoryBindings = collectCreateStepFactoryBindings(ast.program);

  const addBinding = (call: t.CallExpression, exportName = getStepNameFromCall(call)): void => {
    const stepId = getCreateStepId(call);

    if (!exportName || !stepId || seenNames.has(exportName)) {
      return;
    }

    seenNames.add(exportName);
    bindings.push({ exportName, stepId });
  };

  const collectInlineBindings = (node: t.Node): void => {
    walk(node, current => {
      if (!isCreateStepCall(current)) {
        return;
      }

      addBinding(current);
      return false;
    });
  };

  for (const statement of ast.program.body) {
    if (
      t.isVariableDeclaration(statement) ||
      (t.isExportNamedDeclaration(statement) && t.isVariableDeclaration(statement.declaration))
    ) {
      const declarationStatement = t.isVariableDeclaration(statement)
        ? statement
        : (statement.declaration as t.VariableDeclaration);

      for (const declaration of declarationStatement.declarations) {
        if (!declaration.init) {
          continue;
        }

        const createStepCall = getCreateStepCallFromExpression(declaration.init, stepFactoryBindings);
        if (createStepCall) {
          addBinding(createStepCall, t.isIdentifier(declaration.id) ? declaration.id.name : undefined);
          continue;
        }

        if (hasCreateWorkflowCall(declaration.init)) {
          collectInlineBindings(declaration.init);
        }
      }

      continue;
    }

    if (hasCreateWorkflowCall(statement)) {
      collectInlineBindings(statement);
    }
  }

  return bindings;
}

function normalizeImportPath(importPath: string, extension: string): string {
  const normalizedPath = importPath.split(path.sep).join('/');
  const pathWithExtension =
    extension === '.mjs' || extension === '.cjs' ? normalizedPath : normalizedPath.replace(/\.[cm]?[jt]sx?$/, '');

  return pathWithExtension.startsWith('.') ? pathWithExtension : `./${pathWithExtension}`;
}

function rebaseModulePath(modulePath: string, sourceFilePath: string, outputFilePath: string): string {
  if (!modulePath.startsWith('.')) {
    return modulePath;
  }

  const resolvedPath = path.resolve(path.dirname(sourceFilePath), modulePath);
  const relativePath = path.relative(path.dirname(outputFilePath), resolvedPath);
  return normalizeImportPath(relativePath, path.extname(resolvedPath));
}

function parseWorkflowChain(
  node: t.Node,
): { createWorkflowCall: t.CallExpression; methods: { name: string; args: t.Node[] }[] } | null {
  const methods: { name: string; args: t.Node[] }[] = [];
  let current = node;

  while (t.isCallExpression(current) && t.isMemberExpression(current.callee) && !current.callee.computed) {
    if (!t.isIdentifier(current.callee.property)) {
      return null;
    }
    methods.unshift({ name: current.callee.property.name, args: current.arguments as t.Node[] });
    current = current.callee.object;
  }

  if (!t.isCallExpression(current) || !t.isIdentifier(current.callee, { name: 'createWorkflow' })) {
    return null;
  }

  return { createWorkflowCall: current, methods };
}

function getStaticWorkflowId(call: t.CallExpression, filePath: string): string {
  const [config] = call.arguments;
  if (!t.isObjectExpression(config)) {
    throw new Error(`Unable to determine workflow config in ${filePath}`);
  }

  for (const property of config.properties) {
    if (!t.isObjectProperty(property) || getObjectPropertyName(property) !== 'id') {
      continue;
    }
    if (t.isStringLiteral(property.value)) {
      return property.value.value;
    }
    if (t.isTemplateLiteral(property.value) && property.value.expressions.length === 0) {
      return property.value.quasis[0]?.value.cooked ?? '';
    }
  }

  throw new Error(`Workflow id must be a static string in ${filePath}`);
}

function toExportName(id: string): string {
  return id
    .replace(/[^a-zA-Z0-9]+(.)/g, (_match, char: string) => char.toUpperCase())
    .replace(/^[^a-zA-Z_$]+/, '')
    .replace(/^(.)/, (char: string) => char.toLowerCase());
}

function collectStaticFunctionBindings(program: t.Program): Set<string> {
  const bindings = new Set<string>();
  for (const statement of program.body) {
    const declaration = t.isExportNamedDeclaration(statement) ? statement.declaration : statement;
    if (t.isFunctionDeclaration(declaration) && declaration.id) {
      bindings.add(declaration.id.name);
      continue;
    }
    if (!t.isVariableDeclaration(declaration) || declaration.kind !== 'const') {
      continue;
    }
    for (const declarator of declaration.declarations) {
      if (
        t.isIdentifier(declarator.id) &&
        (t.isArrowFunctionExpression(declarator.init) || t.isFunctionExpression(declarator.init))
      ) {
        bindings.add(declarator.id.name);
      }
    }
  }
  return bindings;
}

function collectTopLevelBindingNames(program: t.Program): Set<string> {
  const bindings = new Set<string>();
  for (const statement of program.body) {
    for (const name of Object.keys(t.getBindingIdentifiers(statement))) {
      bindings.add(name);
    }
  }
  return bindings;
}

function createMappingActivityStatements(
  workflowExpression: t.Expression,
  filePath: string,
  staticFunctionBindings: Set<string>,
  usedExportNames: Set<string>,
  requestContextClassName: string,
  addBinding: (exportName: string, stepId: string) => void,
): t.Statement[] {
  const chain = parseWorkflowChain(workflowExpression);
  if (!chain) {
    return [];
  }

  const workflowId = getStaticWorkflowId(chain.createWorkflowCall, filePath);
  const statements: t.Statement[] = [];
  let mappingOrdinal = 0;

  for (const method of chain.methods) {
    if (method.name !== 'map') {
      continue;
    }

    const [callback] = method.args;
    if (t.isObjectExpression(callback)) {
      throw new Error(
        `.map() in workflow ${workflowId} (${filePath}) does not yet support declarative object mappings`,
      );
    }
    if (
      !t.isArrowFunctionExpression(callback) &&
      !t.isFunctionExpression(callback) &&
      !(t.isIdentifier(callback) && staticFunctionBindings.has(callback.name))
    ) {
      throw new Error(
        `.map() in workflow ${workflowId} (${filePath}) requires an inline function or a statically declared function identifier`,
      );
    }

    const mappingId = `mapping_${workflowId}_${mappingOrdinal++}`;
    const baseExportName = toExportName(mappingId);
    let exportName = baseExportName;
    let exportSuffix = 1;
    while (usedExportNames.has(exportName)) {
      exportName = `${baseExportName}${exportSuffix++}`;
    }
    usedExportNames.add(exportName);
    const contextNames = ['requestContext', 'runId', 'resourceId', 'workflowId', 'tracingContext'];
    const params = t.objectPattern([
      t.objectProperty(t.identifier('inputData'), t.identifier('inputData'), false, true),
      t.objectProperty(t.identifier('initData'), t.identifier('initData'), false, true),
      ...contextNames.map(name => t.objectProperty(t.identifier(name), t.identifier(name), false, true)),
    ]);
    const callbackContext = t.objectExpression([
      t.objectProperty(t.identifier('inputData'), t.identifier('inputData'), false, true),
      t.objectProperty(t.identifier('getInitData'), t.arrowFunctionExpression([], t.identifier('initData'))),
      t.objectProperty(
        t.identifier('requestContext'),
        t.newExpression(t.identifier(requestContextClassName), [t.identifier('requestContext')]),
      ),
      ...contextNames
        .filter(name => name !== 'requestContext')
        .map(name => t.objectProperty(t.identifier(name), t.identifier(name), false, true)),
    ]);
    // The callback stays outside the generated function, so the parameters hide no binding that it uses.
    let callbackName = `${exportName}Callback`;
    while (usedExportNames.has(callbackName)) {
      callbackName = `${callbackName}_`;
    }
    usedExportNames.add(callbackName);
    const body = t.callExpression(t.identifier(callbackName), [callbackContext]);
    // A callback given by name is read when the activity runs: its declaration can come later in the module.
    const hoistedCallback = t.isIdentifier(callback)
      ? t.arrowFunctionExpression(
          [t.identifier(callbackName)],
          t.callExpression(t.cloneNode(callback), [t.identifier(callbackName)]),
        )
      : (t.cloneNode(callback, true) as t.Expression);
    statements.push(
      t.variableDeclaration('const', [t.variableDeclarator(t.identifier(callbackName), hoistedCallback)]),
      t.exportNamedDeclaration(
        t.variableDeclaration('const', [
          t.variableDeclarator(t.identifier(exportName), t.arrowFunctionExpression([params], body, true)),
        ]),
      ),
    );
    addBinding(exportName, mappingId);
  }

  return statements;
}

function collectWorkflowBindingNames(ast: t.File): Set<string> {
  const workflowNames = new Set<string>();

  for (const statement of ast.program.body) {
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
      if (t.isIdentifier(declaration.id) && declaration.init && hasCreateWorkflowCall(declaration.init)) {
        workflowNames.add(declaration.id.name);
      }
    }
  }

  return workflowNames;
}

function isMastraDeclaration(declaration: t.VariableDeclarator): boolean {
  return t.isIdentifier(declaration.id) && declaration.id.name === 'mastra';
}

function removeStrippedReferencesFromMastraInitializer(init: t.Expression, strippedNames: Set<string>): t.Expression {
  const clonedInit = t.cloneNode(init, true);

  if (!t.isNewExpression(clonedInit) && !t.isCallExpression(clonedInit)) {
    return clonedInit;
  }

  const config = clonedInit.arguments[0];
  if (!t.isObjectExpression(config)) {
    return clonedInit;
  }

  config.properties = config.properties.filter(property => !nodeReferencesName(property, strippedNames));
  return clonedInit;
}

function createPreservedDeclaration(
  declaration: t.VariableDeclarator,
  strippedNames: Set<string>,
): t.VariableDeclarator {
  if (!isMastraDeclaration(declaration) || !declaration.init) {
    return t.cloneNode(declaration, true);
  }

  return t.variableDeclarator(
    t.cloneNode(declaration.id, true),
    removeStrippedReferencesFromMastraInitializer(declaration.init, strippedNames),
  );
}

function isMastraReExport(specifier: t.Node): boolean {
  return (
    t.isExportSpecifier(specifier) &&
    t.isIdentifier(specifier.exported, { name: 'mastra' }) &&
    t.isIdentifier(specifier.local, { name: 'mastra' })
  );
}

function hasLocalMastraBinding(ast: t.File): boolean {
  return ast.program.body.some(statement => {
    if (t.isExportNamedDeclaration(statement) && statement.source) {
      return statement.specifiers.some(isMastraReExport);
    }
    const declaration = t.isExportNamedDeclaration(statement) ? statement.declaration : statement;
    if (!t.isVariableDeclaration(declaration)) {
      return false;
    }

    return declaration.declarations.some(declarator => t.isIdentifier(declarator.id, { name: 'mastra' }));
  });
}

function createTemporalActivitiesHelperStatements(
  hasMastraBinding: boolean,
  requestContextClassName: string,
): t.Statement[] {
  const executeBody = hasMastraBinding
    ? 'return executeTemporalStep(args, { ...withRequestContext(params, args), mastra: params.mastra ?? mastra });'
    : 'return executeTemporalStep(args, withRequestContext(params, args));';

  const helperSource = `
    function withRequestContext(params, args) {
      const { requestContext, initData, mastra: _mastra, ...rest } = params;
      let suspended;
      return {
        ...rest,
        requestContext: new ${requestContextClassName}(requestContext),
        getInitData: () => initData,
        suspend: async (suspendPayload, options) => {
          const parsedSuspendPayload = await parseWithSchema(args.suspendSchema, suspendPayload, 'Suspend payload');
          suspended = {
            __temporalSuspension: true,
            suspendPayload: parsedSuspendPayload,
            ...(options?.resumeLabel !== undefined && { resumeLabel: options.resumeLabel }),
          };
        },
        __getTemporalSuspension: () => suspended,
      };
    }

    async function parseWithSchema(schema, value, label) {
      if (!schema) return value;
      if (schema['~standard']?.validate) {
        const result = await schema['~standard'].validate(value);
        if ('issues' in result && result.issues?.length) {
          throw new Error(label + ' validation failed: ' + result.issues.map(issue => issue.message).join(', '));
        }
        return result.value;
      }
      if (typeof schema.parseAsync === 'function') return schema.parseAsync(value);
      if (typeof schema.parse === 'function') return schema.parse(value);
      return value;
    }

    async function executeTemporalStep(args, context) {
      const result = await args.execute(context);
      return context.__getTemporalSuspension() ?? result;
    }

    function createStep(args) {
      return {
        inputSchema: args.inputSchema,
        requestContextSchema: args.requestContextSchema,
        suspendSchema: args.suspendSchema,
        resumeSchema: args.resumeSchema,
        execute: async (params) => {
          ${executeBody}
        },
      };
    }

    ${hasMastraBinding ? 'export const __getTemporalMastra = () => mastra;' : ''}
  `;

  return parse(helperSource, {
    sourceType: 'module',
    plugins: parserPlugins,
  }).program.body;
}

export async function buildTemporalActivitiesModule(
  entryFile: string,
  outputDirectory: string,
  outputFileName: string,
): Promise<BuildTemporalActivitiesModuleResult> {
  const activityBindings: TemporalActivityBinding[] = [];
  const seenActivityBindingNames = new Set<string>();
  const addGeneratedActivityBinding = (exportName: string, stepId: string): void => {
    if (seenActivityBindingNames.has(exportName)) {
      return;
    }

    seenActivityBindingNames.add(exportName);
    activityBindings.push({ exportName, stepId });
  };
  const addActivityBinding = (exportName: string, call: t.CallExpression): void => {
    const stepId = getCreateStepId(call);
    if (stepId) {
      addGeneratedActivityBinding(exportName, stepId);
    }
  };

  const bundle = await rollup({
    input: entryFile,
    treeshake: 'smallest',
    logLevel: 'silent',
    plugins: [
      {
        name: 'temporal-workflow-transform',
        transform(code, id) {
          const ast = parse(code, {
            sourceType: 'module',
            plugins: parserPlugins,
            sourceFilename: id,
          });

          const usedExportNames = collectTopLevelBindingNames(ast.program);
          let requestContextClassName = 'TemporalRequestContext';
          let requestContextSuffix = 1;
          while (usedExportNames.has(requestContextClassName)) {
            requestContextClassName = `TemporalRequestContext${requestContextSuffix++}`;
          }
          usedExportNames.add(requestContextClassName);

          const statements: t.Statement[] = [
            t.importDeclaration(
              [t.importSpecifier(t.identifier(requestContextClassName), t.identifier('RequestContext'))],
              t.stringLiteral('@mastra/core/di'),
            ),
          ];
          const seenNames = new Set<string>();
          const strippedNames = new Set<string>();
          const workflowBindingNames = collectWorkflowBindingNames(ast);
          const stepFactoryBindings = collectCreateStepFactoryBindings(ast.program);
          const staticFunctionBindings = collectStaticFunctionBindings(ast.program);
          const sourceFilePath = id;
          // Only the entry's exports become Activities. Other modules keep `mastra` for the entry to import.
          const isEntry = this.getModuleInfo(id)?.isEntry;
          const hasMastraBinding = hasLocalMastraBinding(ast);
          let helperInserted = false;

          const ensureHelperInserted = () => {
            if (helperInserted) {
              return;
            }

            statements.push(...createTemporalActivitiesHelperStatements(hasMastraBinding, requestContextClassName));
            helperInserted = true;
          };

          for (const statement of ast.program.body) {
            if (t.isImportDeclaration(statement)) {
              if (statement.source.value === '@mastra/core/workflows') {
                const retainedSpecifiers = statement.specifiers.filter(
                  specifier =>
                    !(
                      t.isImportSpecifier(specifier) &&
                      t.isIdentifier(specifier.imported) &&
                      (specifier.imported.name === 'createStep' || specifier.imported.name === 'createWorkflow')
                    ),
                );

                if (retainedSpecifiers.length > 0) {
                  statements.push(t.importDeclaration(retainedSpecifiers, t.stringLiteral(statement.source.value)));
                }
                continue;
              }

              if (isTemporalHelperModule(statement.source.value) || isStrippedExternalModule(statement.source.value)) {
                for (const name of collectImportedNames(statement)) {
                  strippedNames.add(name);
                }
                continue;
              }

              const rewrittenSource = rebaseModulePath(statement.source.value, sourceFilePath, id);
              if (rewrittenSource === statement.source.value) {
                statements.push(statement);
              } else {
                statements.push(
                  t.importDeclaration(
                    statement.specifiers.map(specifier => t.cloneNode(specifier, true)),
                    t.stringLiteral(rewrittenSource),
                  ),
                );
              }
              continue;
            }

            if (
              t.isFunctionDeclaration(statement) ||
              t.isClassDeclaration(statement) ||
              t.isTSTypeAliasDeclaration(statement) ||
              t.isTSInterfaceDeclaration(statement) ||
              t.isTSEnumDeclaration(statement)
            ) {
              ensureHelperInserted();
              statements.push(statement);
              continue;
            }

            if (t.isExpressionStatement(statement) && nodeReferencesName(statement, strippedNames)) {
              continue;
            }

            ensureHelperInserted();

            if (t.isVariableDeclaration(statement)) {
              const declarations: t.VariableDeclarator[] = [];

              for (const declaration of statement.declarations) {
                if (isWorkflowHelperDestructure(declaration)) {
                  continue;
                }

                if (
                  declaration.init &&
                  nodeReferencesName(declaration.init, strippedNames) &&
                  !isMastraDeclaration(declaration)
                ) {
                  if (t.isIdentifier(declaration.id)) {
                    strippedNames.add(declaration.id.name);
                  }
                  continue;
                }

                if (!t.isIdentifier(declaration.id) || !declaration.init) {
                  declarations.push(createPreservedDeclaration(declaration, strippedNames));
                  continue;
                }

                const createStepCall = getCreateStepCallFromExpression(declaration.init, stepFactoryBindings);
                if (createStepCall) {
                  const isFactoryCall =
                    t.isCallExpression(declaration.init) &&
                    t.isIdentifier(declaration.init.callee) &&
                    stepFactoryBindings.has(declaration.init.callee.name);

                  if (isFactoryCall) {
                    seenNames.add(declaration.id.name);
                    addActivityBinding(declaration.id.name, createStepCall);
                    statements.push(
                      t.exportNamedDeclaration(t.variableDeclaration(statement.kind, [t.cloneNode(declaration, true)])),
                    );
                    continue;
                  }

                  if (isCreateStepCall(declaration.init)) {
                    seenNames.add(declaration.id.name);
                    addActivityBinding(declaration.id.name, createStepCall);
                    statements.push(createExportedStepStatement(declaration.id.name, createStepCall));
                    continue;
                  }
                }

                if (hasCreateWorkflowCall(declaration.init)) {
                  workflowBindingNames.add(declaration.id.name);
                  strippedNames.add(declaration.id.name);
                  statements.push(
                    ...createMappingActivityStatements(
                      declaration.init,
                      sourceFilePath,
                      staticFunctionBindings,
                      usedExportNames,
                      requestContextClassName,
                      addGeneratedActivityBinding,
                    ),
                  );
                  collectInlineCreateSteps(declaration.init, seenNames, statements, addActivityBinding);
                  continue;
                }

                declarations.push(createPreservedDeclaration(declaration, strippedNames));
              }

              if (declarations.length > 0) {
                statements.push(
                  t.variableDeclaration(
                    statement.kind,
                    declarations.map(declaration => t.cloneNode(declaration, true)),
                  ),
                );
              }
              continue;
            }

            if (t.isExportNamedDeclaration(statement) && t.isVariableDeclaration(statement.declaration)) {
              const exportedDeclarations: t.VariableDeclarator[] = [];
              const localDeclarations: t.VariableDeclarator[] = [];

              for (const declaration of statement.declaration.declarations) {
                if (isWorkflowHelperDestructure(declaration)) {
                  continue;
                }

                if (
                  declaration.init &&
                  nodeReferencesName(declaration.init, strippedNames) &&
                  !isMastraDeclaration(declaration)
                ) {
                  if (t.isIdentifier(declaration.id)) {
                    strippedNames.add(declaration.id.name);
                  }
                  continue;
                }

                if (!t.isIdentifier(declaration.id) || !declaration.init) {
                  exportedDeclarations.push(createPreservedDeclaration(declaration, strippedNames));
                  continue;
                }

                const createStepCall = getCreateStepCallFromExpression(declaration.init, stepFactoryBindings);
                if (createStepCall) {
                  const isFactoryCall =
                    t.isCallExpression(declaration.init) &&
                    t.isIdentifier(declaration.init.callee) &&
                    stepFactoryBindings.has(declaration.init.callee.name);

                  if (isFactoryCall) {
                    seenNames.add(declaration.id.name);
                    addActivityBinding(declaration.id.name, createStepCall);
                    exportedDeclarations.push(createPreservedDeclaration(declaration, strippedNames));
                    continue;
                  }

                  if (isCreateStepCall(declaration.init)) {
                    seenNames.add(declaration.id.name);
                    addActivityBinding(declaration.id.name, createStepCall);
                    statements.push(createExportedStepStatement(declaration.id.name, createStepCall));
                    continue;
                  }
                }

                if (hasCreateWorkflowCall(declaration.init)) {
                  workflowBindingNames.add(declaration.id.name);
                  strippedNames.add(declaration.id.name);
                  statements.push(
                    ...createMappingActivityStatements(
                      declaration.init,
                      sourceFilePath,
                      staticFunctionBindings,
                      usedExportNames,
                      requestContextClassName,
                      addGeneratedActivityBinding,
                    ),
                  );
                  collectInlineCreateSteps(declaration.init, seenNames, statements, addActivityBinding);
                  continue;
                }

                if (declaration.id.name === 'mastra' && isEntry) {
                  localDeclarations.push(createPreservedDeclaration(declaration, strippedNames));
                  continue;
                }

                exportedDeclarations.push(createPreservedDeclaration(declaration, strippedNames));
              }

              if (localDeclarations.length > 0) {
                statements.push(
                  t.variableDeclaration(
                    statement.declaration.kind,
                    localDeclarations.map(declaration => t.cloneNode(declaration, true)),
                  ),
                );
              }

              if (exportedDeclarations.length > 0) {
                statements.push(
                  t.exportNamedDeclaration(
                    t.variableDeclaration(
                      statement.declaration.kind,
                      exportedDeclarations.map(declaration => t.cloneNode(declaration, true)),
                    ),
                  ),
                );
              }
              continue;
            }

            if (t.isExpressionStatement(statement)) {
              if (nodeReferencesName(statement, workflowBindingNames) || nodeReferencesName(statement, strippedNames)) {
                collectInlineCreateSteps(statement, seenNames, statements, addActivityBinding);
                continue;
              }

              collectInlineCreateSteps(statement, seenNames, statements, addActivityBinding);
              continue;
            }

            if (t.isExportNamedDeclaration(statement)) {
              if (
                t.isFunctionDeclaration(statement.declaration) ||
                t.isClassDeclaration(statement.declaration) ||
                t.isTSTypeAliasDeclaration(statement.declaration) ||
                t.isTSInterfaceDeclaration(statement.declaration) ||
                t.isTSEnumDeclaration(statement.declaration)
              ) {
                ensureHelperInserted();
                statements.push(statement);
                continue;
              }

              if (statement.declaration == null && statement.source == null) {
                const retainedSpecifiers = statement.specifiers.filter(
                  specifier =>
                    t.isExportSpecifier(specifier) &&
                    t.isIdentifier(specifier.local) &&
                    (specifier.local.name !== 'mastra' || !isEntry) &&
                    !workflowBindingNames.has(specifier.local.name) &&
                    !seenNames.has(specifier.local.name),
                );

                if (retainedSpecifiers.length > 0) {
                  statements.push(t.exportNamedDeclaration(null, retainedSpecifiers));
                }
                continue;
              }

              if (statement.declaration == null && statement.source) {
                if (!isEntry) {
                  const mastraSpecifiers = statement.specifiers.filter(
                    specifier =>
                      t.isExportSpecifier(specifier) && t.isIdentifier(specifier.exported, { name: 'mastra' }),
                  );
                  if (mastraSpecifiers.length > 0) {
                    statements.push(t.exportNamedDeclaration(null, mastraSpecifiers, statement.source));
                  }
                  continue;
                }

                if (statement.specifiers.some(isMastraReExport)) {
                  statements.push(
                    t.importDeclaration(
                      [t.importSpecifier(t.identifier('mastra'), t.identifier('mastra'))],
                      t.stringLiteral(rebaseModulePath(statement.source.value, sourceFilePath, id)),
                    ),
                  );
                }
                continue;
              }

              collectInlineCreateSteps(statement, seenNames, statements, addActivityBinding);
              continue;
            }

            if (t.isExportDefaultDeclaration(statement)) {
              if (t.isIdentifier(statement.declaration) && workflowBindingNames.has(statement.declaration.name)) {
                continue;
              }

              collectInlineCreateSteps(statement, seenNames, statements, addActivityBinding);
              continue;
            }

            statements.push(statement);
          }

          ensureHelperInserted();

          const transformedSource = generate(t.file(t.program(pruneUnusedTopLevelBindings(statements), [], 'module')), {
            sourceMaps: true,
          });

          return {
            code: transformedSource.code,
            map: transformedSource.map
              ? ({ ...transformedSource.map, file: transformedSource.map.file ?? undefined } as SourceMapInput)
              : undefined,
          };
        },
      },
    ],
  });

  try {
    const baseName = basename(outputFileName);
    const { output } = await bundle.write({
      dir: outputDirectory,
      entryFileNames: outputFileName,
      chunkFileNames: `${baseName}-[hash].mjs`,
      format: 'esm',
      sourcemap: 'inline',
    });

    return {
      outputPath: join(outputDirectory, output.find(chunk => chunk.type === 'chunk' && chunk.isEntry)!.fileName),
      activityBindings,
    };
  } finally {
    await bundle.close();
  }
}
