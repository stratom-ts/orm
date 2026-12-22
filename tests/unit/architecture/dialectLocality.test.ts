import ts from '@typescript/typescript6'
import { readFileSync, readdirSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { describe, expect, expectTypeOf, it } from 'vitest'

import { postgresDialect } from '@/dialects/postgres'
import { productionDialects } from '@/dialects/resolve'
import { sqliteDialect } from '@/dialects/sqlite'
import type { table } from '@/schemas/actions/table'
import type {
  ReferenceMetadata,
  TableMetadata,
  TableOptions,
} from '@/schemas/actions/types'

const members = [
  { code: 'postgres', name: 'PostgreSQL', dialect: postgresDialect },
  { code: 'sqlite', name: 'SQLite', dialect: sqliteDialect },
]

const ROOT = process.cwd()
const CORE_PATHS = [
  'src/client',
  'src/defineTable.ts',
  'src/ddl',
  'src/migrations',
  'src/operations',
  'src/query',
  'src/schemas',
]

const SHARED_EXECUTION_PATHS = [
  'src/query',
  'src/ddl',
  'src/migrations',
  'src/operations',
]

/**
 * Recursively collects TypeScript source paths for architecture checks.
 *
 * @param path - Repository-relative file or directory to inspect recursively.
 *
 * @returns TypeScript file paths collected recursively from the requested location.
 */
function sourceFiles(path: string): string[] {
  const absolute = join(ROOT, path)

  if (absolute.endsWith('.ts')) return [absolute]

  return readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const child = join(absolute, entry.name)
    return entry.isDirectory()
      ? sourceFiles(relative(ROOT, child))
      : entry.name.endsWith('.ts')
        ? [child]
        : []
  })
}

const coreFiles = CORE_PATHS.flatMap(sourceFiles)
const sharedExecutionFiles = SHARED_EXECUTION_PATHS.flatMap(sourceFiles)
const sharedDriverClassificationFiles = [
  ...sharedExecutionFiles,
  ...sourceFiles('src/client'),
  ...sourceFiles('src/utils/error.ts'),
]

const nativeDriverCode =
  /\b(?:SQLITE_(?:CONSTRAINT|BUSY|LOCKED)[A-Z_]*|23505|23503|23502|23514|40P01|40001|08(?:[0-9A-Z]{3})?|57P0[123]|ECONNRESET|EPIPE|ETIMEDOUT|2067|1555|787|1299|275|errcode|extendedErrcode|sqliteCode)\b/

const DIALECT_BARREL_RUNTIME_ALLOWLIST = new Set(['resolveDialect'])

type ImportBinding = {
  imported: string
  module: string
}

/** Parses source into a TypeScript syntax tree for architecture checks. */
function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )
}

/** Maps each local named import to its original symbol and source module. */
function namedImportBindings(source: ts.SourceFile): Map<string, ImportBinding> {
  const imports = new Map<string, ImportBinding>()

  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue
    if (!ts.isStringLiteral(statement.moduleSpecifier)) continue

    const bindings = statement.importClause?.namedBindings

    if (!bindings || !ts.isNamedImports(bindings)) continue

    for (const element of bindings.elements) {
      imports.set(element.name.text, {
        imported: element.propertyName?.text ?? element.name.text,
        module: statement.moduleSpecifier.text,
      })
    }
  }

  return imports
}

/**
 * Collects syntax nodes in depth-first order, including the root node.
 *
 * @param source - Source syntax tree or text being inspected by the architecture check.
 *
 * @returns Syntax nodes in depth-first order, including the root node.
 */
function descendants(source: ts.Node): ts.Node[] {
  const nodes: ts.Node[] = []

  /** Collects source syntax nodes in depth-first order. */
  const visit = (node: ts.Node) => {
    nodes.push(node)
    node.forEachChild(visit)
  }

  visit(source)
  return nodes
}

/** Finds calls to a contract runner, including locally renamed imports. */
function registrations(profile: string, runner: string) {
  return sourceFiles(profile).flatMap((file) => {
    const source = parse(file)
    const imports = namedImportBindings(source)

    if (![...imports.values()].some(({ imported }) => imported === runner)) return []

    return descendants(source).flatMap((node) => {
      if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return []

      const binding = imports.get(node.expression.text)

      if (binding?.imported !== runner) return []

      const argument = node.arguments[0]
      const member = ts.isStringLiteralLike(argument)
        ? argument.text
        : imports.get(argument.getText())

      const shardModules = node.arguments
        .slice(2)
        .flatMap(descendants)
        .flatMap((part) => {
          const shard = ts.isIdentifier(part) && imports.get(part.text)
          return shard ? [resolve(file, '..', shard.module)] : []
        })

      return [
        {
          file,
          member,
          ...(shardModules.length ? { shardModules: new Set(shardModules) } : {}),
          module: resolve(file, '..', binding.module),
          topLevel:
            ts.isExpressionStatement(node.parent) && ts.isSourceFile(node.parent.parent),
        },
      ]
    })
  })
}

/** Resolves a relative test dependency and reports whether it enters integration. */
function integrationModuleReference(
  source: ts.SourceFile,
  module: string,
): string | undefined {
  if (!module.startsWith('.')) return undefined

  const integrationRoot = join(ROOT, 'tests/integration')
  const absolute = resolve(source.fileName, '..', module)
  const pathFromIntegration = relative(integrationRoot, absolute)
  const insideIntegration =
    pathFromIntegration === '' ||
    (pathFromIntegration !== '..' &&
      !pathFromIntegration.startsWith(`..${sep}`) &&
      !isAbsolute(pathFromIntegration))

  return insideIntegration ? pathFromIntegration : undefined
}

/** Checks whether an import clause contains a runtime binding. */
function hasRuntimeImportBinding(clause: ts.ImportClause): boolean {
  if (clause.name) return true

  const bindings = clause.namedBindings

  if (!bindings) return false
  if (!ts.isNamedImports(bindings)) return true

  return bindings.elements.some((element) => !element.isTypeOnly)
}

/** Reads a literal module specifier from an import or export declaration. */
function moduleSpecifier(node: ts.Node): ts.StringLiteral | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    return node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
      ? node.moduleSpecifier
      : undefined
  }

  return undefined
}

/** Finds a module imported with at least one runtime binding or for side effects. */
function runtimeImportReference(statement: ts.ImportDeclaration): string[] {
  const clause = statement.importClause

  if (clause?.isTypeOnly || (clause && !hasRuntimeImportBinding(clause))) return []

  const module = moduleSpecifier(statement)?.text
  return module ? [module] : []
}

/** Finds a runtime re-export module, ignoring clauses that only re-export types. */
function runtimeExportReference(statement: ts.ExportDeclaration): string[] {
  if (statement.isTypeOnly) return []

  const clause = statement.exportClause

  if (
    clause &&
    ts.isNamedExports(clause) &&
    clause.elements.length > 0 &&
    clause.elements.every((element) => element.isTypeOnly)
  ) {
    return []
  }

  const module = moduleSpecifier(statement)?.text
  return module ? [module] : []
}

/** Finds one static runtime import or re-export module. */
function runtimeStaticModuleReference(statement: ts.Statement): string[] {
  if (ts.isImportDeclaration(statement)) return runtimeImportReference(statement)
  if (ts.isExportDeclaration(statement)) return runtimeExportReference(statement)

  return []
}

/** Finds a string-literal dynamic import module. */
function dynamicImportReference(node: ts.Node): string[] {
  if (!ts.isCallExpression(node) || node.expression.kind !== ts.SyntaxKind.ImportKeyword)
    return []

  const argument = node.arguments[0]
  return ts.isStringLiteralLike(argument) ? [argument.text] : []
}

/** Finds runtime module dependencies, including re-exports and dynamic imports. */
function runtimeModuleReferences(source: ts.SourceFile): string[] {
  const staticReferences = source.statements.flatMap(runtimeStaticModuleReference)
  return staticReferences.concat(descendants(source).flatMap(dynamicImportReference))
}

/** Reads an identifier or string property name without interpreting computed keys. */
function propertyName(node: ts.PropertyName): string | undefined {
  return ts.isIdentifier(node) || ts.isStringLiteral(node) ? node.text : undefined
}

/** Formats the source path and one-based line number of an architecture violation. */
function location(source: ts.SourceFile, node: ts.Node): string {
  const point = source.getLineAndCharacterOfPosition(node.getStart(source))
  return `${relative(ROOT, source.fileName)}:${point.line + 1}`
}

/**
 * Tests for concrete dialect import in the inspected source node.
 *
 * @param specifier - Literal module specifier inspected for forbidden dependencies.
 *
 * @returns True when the import selects a concrete dialect implementation.
 */
function isConcreteDialectImport(specifier: string): boolean {
  const normalized = specifier.replaceAll('\\', '/')
  const marker = '/dialects/'
  const offset = normalized.indexOf(marker)

  if (offset === -1) return false

  const module = normalized.slice(offset + marker.length)
  return !['catalog', 'resolve', 'types'].includes(module)
}

/** Tests for dialect barrel in the inspected source node. */
function isDialectBarrel(specifier: string): boolean {
  return specifier.replaceAll('\\', '/').endsWith('/dialects')
}

/** Tests for db0 module specifier in the inspected source node. */
function isDb0ModuleSpecifier(specifier: string): boolean {
  const normalized = specifier.replaceAll('\\', '/')
  return normalized === 'db0' || normalized.startsWith('db0/')
}

/**
 * Finds a runtime barrel import or export outside the allowed API surface.
 *
 * @param node - AST node or dependency-graph node being processed.
 *
 * @returns A runtime barrel import or export outside the allowed API surface.
 */
function nonAllowlistedBarrelRuntimeMember(node: ts.Node): string | undefined {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause

    if (!clause) return '*'
    if (clause.isTypeOnly) return undefined
    if (clause.name) return clause.name.text

    const bindings = clause.namedBindings

    if (!bindings) return undefined
    if (ts.isNamespaceImport(bindings)) return bindings.name.text

    return bindings.elements.find(
      (element) =>
        !element.isTypeOnly &&
        !DIALECT_BARREL_RUNTIME_ALLOWLIST.has(
          (element.propertyName ?? element.name).text,
        ),
    )?.name.text
  }

  if (!ts.isExportDeclaration(node) || node.isTypeOnly) return undefined

  const exports = node.exportClause

  if (!exports) return '*'
  if (ts.isNamespaceExport(exports)) return exports.name.text

  return exports.elements.find(
    (element) =>
      !element.isTypeOnly &&
      !DIALECT_BARREL_RUNTIME_ALLOWLIST.has((element.propertyName ?? element.name).text),
  )?.name.text
}

/**
 * Finds concrete dialect reference evidence in the source syntax tree.
 *
 * @param node - AST node or dependency-graph node being processed.
 *
 * @returns Concrete dialect reference evidence in the source syntax tree.
 */
function concreteDialectReference(node: ts.Node): string | undefined {
  const specifier = moduleSpecifier(node)

  if (specifier) {
    if (isConcreteDialectImport(specifier.text)) return specifier.text
    if (isDialectBarrel(specifier.text)) return nonAllowlistedBarrelRuntimeMember(node)
  }

  if (
    ts.isCallExpression(node) &&
    node.expression.kind === ts.SyntaxKind.ImportKeyword &&
    node.arguments.length === 1 &&
    ts.isStringLiteral(node.arguments[0]) &&
    (isConcreteDialectImport(node.arguments[0].text) ||
      isDialectBarrel(node.arguments[0].text))
  ) {
    return node.arguments[0].text
  }

  return undefined
}

/**
 * Finds the identifier at the root of a wrapped member or call expression.
 *
 * @param node - AST node or dependency-graph node being processed.
 *
 * @returns The identifier at the root of a wrapped member or call expression.
 */
function rootIdentifier(node: ts.Expression): string | undefined {
  if (ts.isIdentifier(node)) return node.text
  if (ts.isParenthesizedExpression(node)) return rootIdentifier(node.expression)

  if (
    ts.isPropertyAccessExpression(node) ||
    ts.isElementAccessExpression(node) ||
    ts.isCallExpression(node)
  ) {
    return rootIdentifier(node.expression)
  }

  return undefined
}

/**
 * Finds db0 execution reference evidence in the source syntax tree.
 *
 * @param node - AST node or dependency-graph node being processed.
 *
 * @returns Db0 execution reference evidence in the source syntax tree.
 */
function db0ExecutionReference(node: ts.Node): string | undefined {
  const specifier = moduleSpecifier(node)

  if (specifier && isDb0ModuleSpecifier(specifier.text)) return specifier.text

  if (
    ts.isCallExpression(node) &&
    node.expression.kind === ts.SyntaxKind.ImportKeyword &&
    node.arguments.length === 1 &&
    ts.isStringLiteral(node.arguments[0]) &&
    isDb0ModuleSpecifier(node.arguments[0].text)
  ) {
    return node.arguments[0].text
  }

  const access = ts.isPropertyAccessExpression(node)
    ? node
    : ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      ? node.expression
      : undefined

  if (!access) return undefined

  const method = access.name.text

  if (!['prepare', 'bind', 'all'].includes(method)) return undefined

  const root = rootIdentifier(access.expression)

  if (root && /database|statement|prepared/i.test(root)) {
    return `${root}.${method}`
  }

  return undefined
}

/**
 * Reconstructs SQL template text with placeholders for interpolated values.
 *
 * @param node - AST node or dependency-graph node being processed.
 *
 * @returns SQL text with interpolated expressions replaced by stable placeholders.
 */
function physicalSqlText(node: ts.StringLiteralLike | ts.TemplateExpression): string {
  if (!ts.isTemplateExpression(node)) return node.text

  return [
    node.head.text,
    ...node.templateSpans.flatMap((span) => ['${value}', span.literal.text]),
  ].join('')
}

/** Tests for physical sql in the inspected source node. */
function looksLikePhysicalSql(value: string): boolean {
  return /^(?:select\s+(?:\d+|.+\s+from\s+)|insert\s+into\s+.+\s+(?:values|select)\s*|update\s+.+\s+set\s+|create\s+(?:table|schema|index)\s+|alter\s+table\s+|drop\s+(?:table|index)\s+|begin\s*$|commit\s*$|rollback(?:\s+to\s+savepoint\s+.+)?\s*$|savepoint\s+|release\s+savepoint\s+)/i.test(
    value.trim(),
  )
}

/**
 * Tests for property in the inspected source node.
 *
 * @param node - AST node or dependency-graph node being processed.
 * @param property - Property name checked against the allowed architecture surface.
 *
 * @returns True when property in the inspected source node.
 */
function containsProperty(node: ts.Node, property: string): boolean {
  return descendants(node).some(
    (candidate) =>
      ts.isPropertyAccessExpression(candidate) && candidate.name.text === property,
  )
}

/** Recognizes variables that hold column or index member collections. */
function memberCollectionName(node: ts.Expression): string | undefined {
  if (!ts.isIdentifier(node)) return undefined

  return /(?:column|index)(?:names?)?$/i.test(node.text) ||
    /(?:columns|indexes|columnnames|indexnames)/i.test(node.text)
    ? node.text
    : undefined
}

/**
 * Tests for canonical member array in the inspected source node.
 *
 * @param node - AST node or dependency-graph node being processed.
 *
 * @returns True when the syntax builds an array of canonical relation-member identifiers.
 */
function isCanonicalMemberArray(node: ts.Expression): boolean {
  if (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'memberKeys'
  ) {
    return true
  }

  return containsProperty(node, 'comparisonKey')
}

/**
 * Finds raw array comparison leak evidence in the source syntax tree.
 *
 * @param source - Source syntax tree or text being inspected by the architecture check.
 * @param node - AST node or dependency-graph node being processed.
 *
 * @returns Raw array comparison leak evidence in the source syntax tree.
 */
function rawArrayComparisonLeak(
  source: ts.SourceFile,
  node: ts.Node,
): string | undefined {
  if (
    !ts.isCallExpression(node) ||
    !ts.isIdentifier(node.expression) ||
    node.expression.text !== 'arraysEqual' ||
    !node.arguments.some((argument) => !isCanonicalMemberArray(argument))
  ) {
    return undefined
  }

  return `${location(source, node)} compares raw member arrays`
}

/**
 * Finds raw collection key leak evidence in the source syntax tree.
 *
 * @param source - Source syntax tree or text being inspected by the architecture check.
 * @param node - AST node or dependency-graph node being processed.
 *
 * @returns Raw collection key leak evidence in the source syntax tree.
 */
function rawCollectionKeyLeak(source: ts.SourceFile, node: ts.Node): string | undefined {
  if (
    !ts.isCallExpression(node) ||
    !ts.isPropertyAccessExpression(node.expression) ||
    !['get', 'has', 'set', 'add'].includes(node.expression.name.text) ||
    !memberCollectionName(node.expression.expression)
  ) {
    return undefined
  }

  const argument = node.arguments.at(0)

  if (
    !argument ||
    !containsProperty(argument, 'name') ||
    containsProperty(argument, 'comparisonKey')
  ) {
    return undefined
  }

  return `${location(source, node)} keys a member collection by raw name`
}

/**
 * Finds raw collection construction leak evidence in the source syntax tree.
 *
 * @param source - Source syntax tree or text being inspected by the architecture check.
 * @param node - AST node or dependency-graph node being processed.
 *
 * @returns Raw collection construction leak evidence in the source syntax tree.
 */
function rawCollectionConstructionLeak(
  source: ts.SourceFile,
  node: ts.Node,
): string | undefined {
  if (
    !ts.isNewExpression(node) ||
    !ts.isIdentifier(node.expression) ||
    (node.expression.text !== 'Map' && node.expression.text !== 'Set') ||
    !ts.isVariableDeclaration(node.parent) ||
    !ts.isIdentifier(node.parent.name) ||
    !memberCollectionName(node.parent.name) ||
    !node.arguments?.some(
      (argument) =>
        containsProperty(argument, 'name') &&
        !containsProperty(argument, 'comparisonKey'),
    )
  ) {
    return undefined
  }

  return `${location(source, node)} constructs a member collection from raw names`
}

/**
 * Finds raw ordering leak evidence in the source syntax tree.
 *
 * @param source - Source syntax tree or text being inspected by the architecture check.
 * @param node - AST node or dependency-graph node being processed.
 *
 * @returns Raw ordering leak evidence in the source syntax tree.
 */
function rawOrderingLeak(source: ts.SourceFile, node: ts.Node): string | undefined {
  if (
    !ts.isCallExpression(node) ||
    !ts.isIdentifier(node.expression) ||
    node.expression.text !== 'compareCodeUnits' ||
    node.arguments.length !== 2 ||
    !node.arguments.every(
      (argument) =>
        ts.isPropertyAccessExpression(argument) && argument.name.text === 'name',
    )
  ) {
    return undefined
  }

  return `${location(source, node)} orders members by raw names`
}

/** Finds generic Migration expressions that use member spellings as semantic keys. */
function rawMemberComparisonLeaks(source: ts.SourceFile): string[] {
  return descendants(source).flatMap((node) => {
    const leak =
      rawArrayComparisonLeak(source, node) ??
      rawCollectionKeyLeak(source, node) ??
      rawCollectionConstructionLeak(source, node) ??
      rawOrderingLeak(source, node)

    return leak === undefined ? [] : [leak]
  })
}

/** Identifies a connector selector independently of its enclosing client module. */
function isConnectorDialect(node: ts.Node): boolean {
  return (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === 'dialect' &&
    (node.expression.getText().endsWith('.connector') ||
      node.expression.getText() === 'connector')
  )
}

describe('production dialects', () => {
  it('should cover every registered dialect in the production contracts', () => {
    expect(productionDialects).toHaveLength(members.length)
    for (const { dialect } of members) expect(productionDialects).toContain(dialect)
  })

  it('should export only each complete dialect and its session provider', async () => {
    expect(Object.keys(await import('@/dialects/postgres')).sort()).toEqual([
      'createDb0PostgresOperationSessionProvider',
      'postgresDialect',
    ])

    expect(Object.keys(await import('@/dialects/sqlite')).sort()).toEqual([
      'createDb0NodeSqliteOperationSessionProvider',
      'sqliteDialect',
    ])
  })
})

describe('dialect extension locality architecture', () => {
  it('should keep concrete dialect imports outside Client, Schema, Query, Migration, and Operations', () => {
    const violations = coreFiles.flatMap((file) => {
      const source = parse(file)
      return descendants(source).flatMap((node) => {
        const reference = concreteDialectReference(node)
        return reference
          ? [`${location(source, node)} imports concrete dialect ${reference}`]
          : []
      })
    })

    expect(violations).toEqual([])
  })

  it('should keep db0 transport adaptation out of shared Query, Migration, and Operations', () => {
    const violations = sharedExecutionFiles.flatMap((file) => {
      const source = parse(file)
      return descendants(source).flatMap((node) => {
        const reference = db0ExecutionReference(node)
        return reference ? [`${location(source, node)} references ${reference}`] : []
      })
    })

    expect(violations).toEqual([])
  })

  it('should have no concrete driver codes in shared execution or error boundaries', () => {
    expect(
      sharedDriverClassificationFiles.flatMap((file) =>
        nativeDriverCode.test(readFileSync(file, 'utf8')) ? [relative(ROOT, file)] : [],
      ),
    ).toEqual([])
  })
})

it('should keep physical SQL construction inside dialect members', () => {
  const violations = coreFiles.flatMap((file) => {
    const source = parse(file)
    return descendants(source).flatMap((node) => {
      const semanticKind =
        ts.isStringLiteralLike(node) &&
        ts.isPropertyAssignment(node.parent) &&
        propertyName(node.parent.name) === 'kind'

      const literalSql =
        !semanticKind &&
        (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) &&
        looksLikePhysicalSql(physicalSqlText(node))

      const sqlProperty =
        ts.isPropertyAssignment(node) &&
        propertyName(node.name) === 'sql' &&
        (ts.isStringLiteralLike(node.initializer) ||
          ts.isTemplateExpression(node.initializer) ||
          ts.isNoSubstitutionTemplateLiteral(node.initializer))

      if (literalSql || sqlProperty) {
        return [location(source, node)]
      }

      return []
    })
  })

  expect(violations).toEqual([])
})

describe('dialect semantic locality', () => {
  it('should keep engine identifiers and namespace defaults out of executable core code', () => {
    const engineTerms = new Set(['postgresql', 'postgres', 'sqlite', 'mysql', 'public'])
    const violations = coreFiles.flatMap((file) => {
      const source = parse(file)
      return descendants(source).flatMap((node) => {
        const engineIdentifier =
          ts.isStringLiteralLike(node) && engineTerms.has(node.text.toLowerCase())

        const namespaceDefault =
          ts.isPropertyAssignment(node) &&
          ['registrationDefault', 'writableDefault'].includes(
            propertyName(node.name) ?? '',
          ) &&
          ts.isArrayLiteralExpression(node.initializer)

        return engineIdentifier || namespaceDefault
          ? [`${location(source, node)} contains engine-specific namespace policy`]
          : []
      })
    })

    expect(violations).toEqual([])
  })

  it('should require structured relation addressing on authored schema metadata', () => {
    expectTypeOf<TableMetadata>().not.toHaveProperty('schema')
    expectTypeOf<TableOptions<Record<string, never>>>().not.toHaveProperty('schema')
    expectTypeOf<Parameters<typeof table>[0]>().not.toHaveProperty('schema')
    expectTypeOf<ReferenceMetadata>().not.toHaveProperty('table')
    expectTypeOf<ReferenceMetadata>().not.toHaveProperty('key')
  })
})

it('should keep physical DDL addressing out of generic Migration and Dialect interfaces', () => {
  const migrationFiles = sourceFiles('src/ddl')
  const roleViolations = migrationFiles.flatMap((file) => {
    const source = parse(file)
    return descendants(source).flatMap((node) => {
      if (
        ts.isPropertyAssignment(node) &&
        propertyName(node.name) === 'role' &&
        ts.isStringLiteralLike(node.initializer) &&
        node.initializer.text === 'schema'
      ) {
        return [location(source, node)]
      }

      return []
    })
  })

  const sharedTypes = parse(join(ROOT, 'src/dialects/types.ts'))

  const physicalDdlTypes = descendants(sharedTypes).flatMap((node) => {
    if (
      (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) &&
      /^(?:CreateTable|CreateSchema|CreateIndex|AlterTable|AddForeignKey|AddUniqueConstraint|AlterColumn|SetNotNull|Drop)/.test(
        node.name.text,
      )
    ) {
      return [`${location(sharedTypes, node)} declares ${node.name.text}`]
    }

    return []
  })

  const migrationText = migrationFiles
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n')

  expect(roleViolations).toEqual([])
  expect(physicalDdlTypes).toEqual([])
  expect(migrationText).not.toContain('physicalRelationInput')
})

it('should use canonical comparison keys for generic Migration member reconciliation', () => {
  const planner = [
    ...sourceFiles('src/ddl/migrationPlan.ts'),
    ...sourceFiles('src/ddl/planningCatalog.ts'),
    ...sourceFiles('src/ddl/planning'),
  ]

  const leaks = planner.flatMap((file) => rawMemberComparisonLeaks(parse(file)))
  expect(leaks).toEqual([])
})

it('should only use the connector dialect to resolve a member and avoid policy branches', () => {
  const violations = coreFiles.flatMap((file) => {
    const source = parse(file)
    return descendants(source).flatMap((node) => {
      if (
        isConnectorDialect(node) &&
        !(
          ts.isCallExpression(node.parent) &&
          node.parent.expression.getText() === 'resolveDialect'
        )
      )
        return [location(source, node)]

      const condition = ts.isConditionalExpression(node)
        ? node.condition
        : ts.isIfStatement(node) || ts.isSwitchStatement(node)
          ? node.expression
          : undefined

      if (
        condition &&
        descendants(condition).some(
          (part) =>
            isConnectorDialect(part) ||
            (ts.isPropertyAccessExpression(part) &&
              part.name.text === 'id' &&
              part.expression.getText().endsWith('dialect')),
        )
      )
        return [location(source, node)]

      return []
    })
  })

  expect(violations).toEqual([])
})

describe('dialect contract ownership', () => {
  it('should register each production member once in its unit aggregate', () => {
    const calls = registrations('tests/unit', 'registerDialectContractMember')

    for (const { code, name } of members) {
      const file = join(ROOT, 'tests/unit/dialects', `${code}ContractKit.test.ts`)
      const shards = join(ROOT, 'tests/unit/dialects', `${code}SharedShards`)

      // The kit also accepts a test-only extension and deliberately invalid inputs.
      const production = calls.filter(
        (call) =>
          call.file === file || call.member === name || call.shardModules?.has(shards),
      )

      expect(production).toEqual([
        {
          file,
          member: name,
          shardModules: new Set([shards]),
          module: join(ROOT, 'tests/unit/dialects/dialectContractKit'),
          topLevel: true,
        },
      ])
    }
  })

  it('should register each native adapter once in its integration entry', () => {
    const calls = registrations(
      'tests/integration',
      'registerDialectIntegrationScenarios',
    )

    expect(calls).toHaveLength(members.length)

    for (const { code } of members) {
      expect(calls).toContainEqual({
        file: join(ROOT, 'tests/integration', code, `${code}.test.ts`),
        module: join(ROOT, 'tests/integration/support/dialectIntegrationContract'),
        topLevel: true,
        member: {
          imported: `${code}IntegrationAdapter`,
          module: `./${code}Integration`,
        },
      })
    }
  })
})

it('should keep native connectors out of the unit profile', () => {
  const nativeModules = /^(?:pg|node:sqlite|db0\/connectors\/(?:node-sqlite|postgresql))$/
  const unitSources = [...sourceFiles('tests/unit'), ...sourceFiles('tests/helpers')]

  const violations = unitSources.flatMap((file) => {
    const source = parse(file)
    return runtimeModuleReferences(source).flatMap((module) => {
      const integrationReference = integrationModuleReference(source, module)?.replaceAll(
        '\\',
        '/',
      )

      const allowedSupport = integrationReference === 'support/dialectIntegrationContract'

      return nativeModules.test(module) ||
        (integrationReference !== undefined && !allowedSupport)
        ? [`${relative(ROOT, file)} imports ${module}`]
        : []
    })
  })

  expect(violations).toEqual([])
})
