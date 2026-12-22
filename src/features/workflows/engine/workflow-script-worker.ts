import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {getQuickJS, type QuickJSContext, type QuickJSHandle, type QuickJSWASMModule} from 'quickjs-emscripten';
import {z} from 'zod';
import {WORKFLOW_SCRIPT_HELPERS_SOURCE} from './workflow-script-helpers';
import {stableJson} from './common';
import {
    WORKFLOW_SCRIPT_MAX_DEPTH,
    WORKFLOW_SCRIPT_MAX_JSON_BYTES,
    WorkflowScriptError,
    WorkflowScriptRequestSchema,
    parseWorkflowScriptScope,
    parseWorkflowScriptJson,
    type WorkflowScriptRequest,
    type WorkflowScriptResponse,
} from './workflow-script-runtime';

const MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const STACK_LIMIT_BYTES = 512 * 1024;

const JSON_SERIALIZER_SOURCE = `(() => {
    const getPrototypeOf = Object.getPrototypeOf;
    const descriptorsOf = Object.getOwnPropertyDescriptors;
    const ownKeys = Reflect.ownKeys;
    const isArray = Array.isArray;
    const isFinite = Number.isFinite;
    const objectPrototype = Object.prototype;
    const arrayPrototype = Array.prototype;
    const stringify = JSON.stringify;
    const create = Object.create;
    const defineProperty = Object.defineProperty;
    const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
    const ErrorClass = Error;
    const SetClass = Set;
    return function serialize(value) {
        const ancestors = new SetClass();
        function invalid(reason) { throw new ErrorClass('WORKFLOW_JSON: ' + reason); }
        function visit(current, depth) {
            if (depth > ${WORKFLOW_SCRIPT_MAX_DEPTH}) invalid('JSON nesting exceeds the workflow script limit.');
            if (current === null || typeof current === 'string' || typeof current === 'boolean') return current;
            if (typeof current === 'number' && isFinite(current)) return current;
            if (typeof current !== 'object' || current === null) invalid('Expected finite JSON data, not undefined or functions.');
            const prototype = getPrototypeOf(current);
            const array = isArray(current);
            if (array ? prototype !== arrayPrototype : prototype !== objectPrototype && prototype !== null) {
                invalid('Class instances and custom prototypes are forbidden.');
            }
            if (ancestors.has(current)) invalid('Cyclic JSON is forbidden.');
            ancestors.add(current);
            const descriptors = descriptorsOf(current);
            const keys = ownKeys(descriptors);
            const snapshot = array ? [] : create(null);
            if (array && keys.length !== current.length + 1) invalid('Sparse arrays or extra array properties are forbidden.');
            for (const key of keys) {
                if (typeof key !== 'string' || forbidden.has(key)) invalid('Forbidden JSON property.');
                if (array && key === 'length') continue;
                if (array && (!/^(0|[1-9]\\d*)$/.test(key) || Number(key) >= current.length)) invalid('Extra array property.');
                const descriptor = descriptors[key];
                if (!('value' in descriptor) || !descriptor.enumerable) invalid('Accessors and hidden properties are forbidden.');
                defineProperty(snapshot, key, {value: visit(descriptor.value, depth + 1), enumerable: true});
            }
            ancestors.delete(current);
            return snapshot;
        }
        return stringify(visit(value, 0));
    };
})()`;

const HARDEN_GLOBALS_SOURCE = `(() => {
    const constructors = [Function, Object.getPrototypeOf(async function() {}).constructor,
        Object.getPrototypeOf(function*() {}).constructor,
        Object.getPrototypeOf(async function*() {}).constructor];
    for (const constructor of constructors) {
        Object.defineProperty(constructor.prototype, 'constructor', {value: undefined, writable: false, configurable: false});
    }
    delete Object.prototype.__proto__;
    Object.defineProperty(Math, 'random', {value: undefined, writable: false, configurable: false});
    for (const name of ['Date', 'performance', 'Temporal', 'Promise', 'WeakRef', 'FinalizationRegistry',
        'SharedArrayBuffer', 'Atomics', 'WebAssembly', 'eval', 'Function', 'process', 'require', 'module',
        'exports', 'Buffer', 'fetch', 'console', 'setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask']) {
        Object.defineProperty(globalThis, name, {value: undefined, writable: false, configurable: false});
    }
    delete globalThis.__sproutSha256;
    delete globalThis.__sproutTruncateUtf8;
    delete globalThis.__sproutSerializeJson;
    delete globalThis.__sproutCanonicalJson;
    for (const name of Object.getOwnPropertyNames(globalThis)) {
        const value = globalThis[name];
        if (typeof value === 'function') {
            if (value.prototype) Object.freeze(value.prototype);
            Object.freeze(value);
        }
    }
    Object.freeze(Object.prototype);
    Object.freeze(Math);
    Object.freeze(JSON);
    Object.freeze(Reflect);
    Object.freeze(globalThis);
})()`;

function installCallbacks(context: QuickJSContext): void {
    context.newFunction('__sproutCanonicalJson', (text: QuickJSHandle | undefined) => {
        if (!text || context.typeof(text) !== 'string') throw new Error('Canonical JSON expects a JSON string.');
        return context.newString(stableJson(parseWorkflowScriptJson(context.getString(text))));
    }).consume((callback) => { context.setProp(context.global, '__sproutCanonicalJson', callback); });
    context.newFunction('__sproutSha256', (text: QuickJSHandle | undefined) => {
        if (!text || context.typeof(text) !== 'string') throw new Error('SHA256 expects a string.');
        return context.newString(createHash('sha256').update(context.getString(text), 'utf8').digest('hex'));
    }).consume((callback) => { context.setProp(context.global, '__sproutSha256', callback); });
    context.newFunction('__sproutTruncateUtf8', (
        text: QuickJSHandle | undefined,
        maxBytes: QuickJSHandle | undefined,
        suffix: QuickJSHandle | undefined,
    ) => {
        if (!text || !maxBytes || !suffix || context.typeof(text) !== 'string'
            || context.typeof(maxBytes) !== 'number' || context.typeof(suffix) !== 'string') {
            throw new Error('truncateUtf8 expects a string, byte limit and suffix.');
        }
        const limit = context.getNumber(maxBytes);
        if (!Number.isSafeInteger(limit) || limit < 0 || limit > 1_000_000) {
            throw new Error('truncateUtf8 maxBytes must be an integer between 0 and 1000000.');
        }
        const input = context.getString(text);
        const ending = context.getString(suffix);
        if (Buffer.byteLength(input, 'utf8') <= limit) return context.newString(input);
        const available = limit - Buffer.byteLength(ending, 'utf8');
        if (available < 0) throw new Error('truncateUtf8 suffix does not fit within maxBytes.');
        let result = '';
        let used = 0;
        for (const character of input) {
            const size = Buffer.byteLength(character, 'utf8');
            if (used + size > available) break;
            result += character;
            used += size;
        }
        return context.newString(result + ending);
    }).consume((callback) => { context.setProp(context.global, '__sproutTruncateUtf8', callback); });
}

function evaluate(request: WorkflowScriptRequest, engine: QuickJSWASMModule): WorkflowScriptResponse {
    const runtime = engine.newRuntime();
    runtime.setMemoryLimit(MEMORY_LIMIT_BYTES);
    runtime.setMaxStackSize(STACK_LIMIT_BYTES);
    const deadline = Date.now() + request.timeoutMs;
    const state = {interrupted: false};
    runtime.setInterruptHandler(() => {
        if (Date.now() >= deadline) state.interrupted = true;
        return state.interrupted;
    });
    const context = runtime.newContext();
    let serializer: QuickJSHandle | undefined;
    try {
        serializer = context.unwrapResult(context.evalCode(JSON_SERIALIZER_SOURCE, 'workflow-json.js'));
        const scope = parseWorkflowScriptScope(request.scopeJson);
        context.setProp(context.global, '__sproutSerializeJson', serializer);
        installCallbacks(context);
        context.unwrapResult(context.evalCode(WORKFLOW_SCRIPT_HELPERS_SOURCE, 'workflow-helpers.js')).dispose();
        for (const name of Object.keys(scope)) {
            const exists = context.unwrapResult(context.evalCode(`${JSON.stringify(name)} in globalThis`));
            try {
                if (context.dump(exists)) throw new WorkflowScriptError('workflow_script_invalid_request', 'Workflow scope shadows a reserved global.');
            } finally {
                exists.dispose();
            }
            context.unwrapResult(context.evalCode(
                `Object.defineProperty(globalThis, ${JSON.stringify(name)}, {value: JSON.parse(${JSON.stringify(JSON.stringify(scope[name]))}, (_key, value) => value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.setPrototypeOf(value, null) : value), writable: false, configurable: false})`,
                'workflow-scope.js',
            )).dispose();
        }
        context.unwrapResult(context.evalCode(HARDEN_GLOBALS_SOURCE, 'workflow-sandbox.js')).dispose();
        const body = request.mode === 'expression' ? `return (\n${request.source}\n);` : request.source;
        const result = context.unwrapResult(context.evalCode(`(function() { 'use strict';\n${body}\n})()`, 'workflow.js'));
        try {
            const serialized = context.unwrapResult(context.callFunction(serializer, context.undefined, result));
            try {
                const json = context.getString(serialized);
                if (Buffer.byteLength(json, 'utf8') > WORKFLOW_SCRIPT_MAX_JSON_BYTES) {
                    throw new WorkflowScriptError('workflow_script_invalid_json', 'Workflow script result exceeds the JSON size limit.');
                }
                return {type: 'result', id: request.id, json};
            } finally {
                serialized.dispose();
            }
        } finally {
            result.dispose();
        }
    } catch (error) {
        if (state.interrupted) {
            return {type: 'error', id: request.id, code: 'workflow_script_timeout', message: 'Workflow script exceeded its execution deadline.'};
        }
        if (error instanceof WorkflowScriptError) {
            return {type: 'error', id: request.id, code: error.code, message: error.message.slice(0, 4_096)};
        }
        const parsed = z.object({message: z.string()}).safeParse(error);
        const message = parsed.success ? parsed.data.message : 'Workflow JavaScript evaluation failed.';
        return {
            type: 'error',
            id: request.id,
            code: message.startsWith('WORKFLOW_JSON:') ? 'workflow_script_invalid_json' : 'workflow_script_execution_failed',
            message: message.slice(0, 4_096),
        };
    } finally {
        serializer?.dispose();
        context.dispose();
        runtime.dispose();
    }
}

async function main(): Promise<void> {
    const engine = await getQuickJS();
    if (process.argv.includes('--once')) {
        const raw: unknown = JSON.parse(readFileSync(0, 'utf8'));
        const request = WorkflowScriptRequestSchema.parse(raw);
        process.stdout.write(JSON.stringify(evaluate(request, engine)));
        return;
    }
    process.on('disconnect', () => process.exit(0));
    process.on('message', (raw: unknown) => {
        const request = WorkflowScriptRequestSchema.safeParse(raw);
        if (!request.success) {
            process.exitCode = 1;
            process.disconnect();
            return;
        }
        const response = evaluate(request.data, engine);
        process.send?.(response, (error: Error | null) => {
            if (error) process.exitCode = 1;
        });
    });
    process.send?.({type: 'ready'} satisfies WorkflowScriptResponse);
}

if (require.main === module) {
    void main().catch(() => {
        process.exitCode = 1;
        if (process.connected) process.disconnect();
    });
}
