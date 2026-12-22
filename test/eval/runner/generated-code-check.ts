import {isDeepStrictEqual} from 'node:util';
import path from 'node:path';
import ts from 'typescript';
import {executeWorkflowScriptAsync} from '../../../src/features/workflows/engine/workflow-script-runtime';
import type {EvalCheck} from './case-schema';
import type {CheckResult} from './checks';

type GeneratedCodeCheck = Extract<EvalCheck, {kind: 'generated_code_cases'}>;

export async function checkGeneratedCode(check: GeneratedCodeCheck, source: unknown): Promise<CheckResult> {
    const kind = check.kind;
    if (typeof source !== 'string' || Buffer.byteLength(source) > 100_000) {
        return {kind, ok: false, detail: 'Generated code must be a string of at most 100000 bytes.'};
    }
    try {
        const code = compileFunction(source, check.exportName);
        for (const [index, sample] of check.cases.entries()) {
            const actual = await executeWorkflowScriptAsync(
                `${code.source}\nreturn ${code.callName}(...inputs.arguments);`,
                {inputs: {arguments: sample.arguments}},
                'code',
                {timeoutMs: 250},
            );
            if (!isDeepStrictEqual(actual, sample.expected)) {
                return {kind, ok: false, detail: `Generated function disagrees with executable case ${index + 1}.`};
            }
        }
        return {kind, ok: true, detail: null};
    } catch (error) {
        return {kind, ok: false, detail: `Generated code failed compilation or execution: ${
            (error instanceof Error ? error.message : String(error)).slice(0, 1500)}`};
    }
}

function compileFunction(source: string, exportName: string): {source: string; callName: string} {
    const fileName = '/eval-generated-code.ts';
    const options: ts.CompilerOptions = {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        strict: true,
        noEmit: true,
        types: [],
        lib: ['lib.es2022.d.ts'],
        skipLibCheck: true,
    };
    const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    if (file.referencedFiles.length > 0 || file.typeReferenceDirectives.length > 0 || file.libReferenceDirectives.length > 0) {
        throw new Error('Generated function cannot add compiler references.');
    }
    const host = ts.createCompilerHost(options);
    const libraryDirectory = path.dirname(ts.getDefaultLibFilePath(options));
    const isLibrary = (name: string): boolean => path.dirname(path.resolve(name)) === libraryDirectory
        && /^lib(?:\.[a-z0-9.-]+)?\.d\.ts$/u.test(path.basename(name));
    const getSourceFile = host.getSourceFile.bind(host);
    host.getSourceFile = (name, language, onError, create) => name === fileName
        ? file : isLibrary(name) ? getSourceFile(name, language, onError, create) : undefined;
    const exists = host.fileExists.bind(host);
    const read = host.readFile.bind(host);
    host.fileExists = (name) => name === fileName || isLibrary(name) && exists(name);
    host.readFile = (name) => name === fileName ? source : isLibrary(name) ? read(name) : undefined;
    const edits: Array<{start: number; end: number}> = [];
    for (const statement of file.statements) {
        if (ts.isImportDeclaration(statement) || ts.isImportEqualsDeclaration(statement)
            || ts.isExportAssignment(statement) || ts.isExportDeclaration(statement) && statement.moduleSpecifier !== undefined) {
            throw new Error('Generated function must be self-contained without imports or default exports.');
        }
        if (ts.isExportDeclaration(statement)) edits.push({start: statement.getStart(file), end: statement.end});
        for (const modifier of ts.canHaveModifiers(statement) ? ts.getModifiers(statement) ?? [] : []) {
            if (modifier.kind === ts.SyntaxKind.ExportKeyword) edits.push({start: modifier.getStart(file), end: modifier.end});
            if (modifier.kind === ts.SyntaxKind.DefaultKeyword || modifier.kind === ts.SyntaxKind.DeclareKeyword) {
                throw new Error('Generated function must have an executable named export.');
            }
        }
    }
    const program = ts.createProgram([fileName], options, host);
    const diagnostics = ts.getPreEmitDiagnostics(program);
    if (diagnostics.length > 0) {
        throw new Error(diagnostics.slice(0, 4).map((item) => ts.flattenDiagnosticMessageText(item.messageText, ' ')).join(' '));
    }
    const checker = program.getTypeChecker();
    const module = checker.getSymbolAtLocation(file);
    const exported = module === undefined ? undefined : checker.getExportsOfModule(module).find((symbol) => symbol.name === exportName);
    if (exported === undefined) throw new Error(`Missing named export ${exportName}.`);
    const resolved = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
    if (checker.getTypeOfSymbolAtLocation(resolved, file).getCallSignatures().length === 0) {
        throw new Error(`Export ${exportName} is not callable.`);
    }
    let executable = source;
    for (const edit of edits.sort((left, right) => right.start - left.start)) {
        executable = executable.slice(0, edit.start) + executable.slice(edit.end);
    }
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(resolved.name)) throw new Error('Export has no executable local binding.');
    return {
        source: ts.transpileModule(executable, {compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None}}).outputText,
        callName: resolved.name,
    };
}
