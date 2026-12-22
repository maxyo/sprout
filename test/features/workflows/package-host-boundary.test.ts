import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import ts from 'typescript';

type ModuleBoundary = Readonly<{
    file: string;
    allowsImport(source: string): boolean;
}>;

const MODULE_BOUNDARIES: readonly ModuleBoundary[] = [
    {
        file: 'src/app/runtime.module.ts',
        allowsImport: (source) =>
            source === '../features/integrations'
            || !isIntegrationImport(source),
    },
    {
        file: 'src/features/integrations/integrations.module.ts',
        allowsImport: (source) =>
            !source.startsWith('.') || source === './core' || source === './packages',
    },
    {
        file: 'src/features/mcp/mcp.module.ts',
        allowsImport: (source) => !isIntegrationImport(source),
    },
    {
        file: 'src/features/workflows/tools/workflow-host-tools.module.ts',
        allowsImport: (source) => !isIntegrationImport(source),
    },
];

for (const boundary of MODULE_BOUNDARIES) {
    void test(`${boundary.file} has no static provider host imports`, () => {
        const source = readFileSync(path.resolve(boundary.file), 'utf8');
        const forbiddenImports = staticImportSources(boundary.file, source)
            .filter((importSource) => !boundary.allowsImport(importSource));

        assert.deepEqual(
            forbiddenImports,
            [],
            `${boundary.file} must resolve provider modules and groups through package runtime`,
        );
        assert.equal(
            source.includes('SYSTEM_WORKFLOW_FUNCTION_PROVIDERS'),
            false,
            `${boundary.file} must not restore the legacy system provider list`,
        );
        assert.equal(
            source.includes('dynamic-integration-loader'),
            false,
            `${boundary.file} must not restore the legacy dynamic Nest module loader`,
        );
    });
}

function isIntegrationImport(source: string): boolean {
    return /(?:^|\/)integrations(?:\/|$)/u.test(source);
}

function staticImportSources(file: string, source: string): readonly string[] {
    const sourceFile = ts.createSourceFile(
        file,
        source,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
    );
    const imports: string[] = [];

    for (const statement of sourceFile.statements) {
        if (
            ts.isImportDeclaration(statement)
            || ts.isExportDeclaration(statement)
        ) {
            if (
                statement.moduleSpecifier !== undefined
                && ts.isStringLiteralLike(statement.moduleSpecifier)
            ) {
                imports.push(statement.moduleSpecifier.text);
            }
            continue;
        }
        if (
            ts.isImportEqualsDeclaration(statement)
            && ts.isExternalModuleReference(statement.moduleReference)
            && statement.moduleReference.expression !== undefined
            && ts.isStringLiteralLike(statement.moduleReference.expression)
        ) {
            imports.push(statement.moduleReference.expression.text);
        }
    }

    return imports;
}
