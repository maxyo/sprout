import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {closeWorkflowScriptPool} from '../../../src/features/workflows/engine/workflow-script-runtime';
import type {EvalCheck} from './case-schema';
import {checkGeneratedCode} from './generated-code-check';

after(closeWorkflowScriptPool);
const check: Extract<EvalCheck, {kind: 'generated_code_cases'}> = {
    kind: 'generated_code_cases', field: 'code', exportName: 'clamp', cases: [
        {arguments: [-2, 0, 5], expected: 0},
        {arguments: [6, 0, 5], expected: 5},
        {arguments: [2.5, 0, 5], expected: 2.5},
        {arguments: [0, 0, 5], expected: 0},
        {arguments: [5, 0, 5], expected: 5},
        {arguments: [-2.5, -4, -1], expected: -2.5},
        {arguments: [9, 3, 3], expected: 3},
    ],
};

void test('generated code is compiled and executed against declared behavior', async () => {
    for (const source of [
        'export function clamp(value: number, min: number, max: number): number { return Math.min(Math.max(value, min), max); }',
        'const clamp = (value: number, min: number, max: number) => value < min ? min : value > max ? max : value; export {clamp};',
        'const constrain = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max); export {constrain as clamp};',
    ]) assert.deepEqual(await checkGeneratedCode(check, source), {kind: check.kind, ok: true, detail: null});
});

void test('keywords, one-sided clamps, type errors, wrong exports and ambient access fail the grader', async () => {
    for (const source of [
        '// clamp uses Math; implementation coming soon.',
        'export function clamp(value: number, min: number, max: number) { return Math.max(value, min); }',
        'export function clamp(value: number, min: number, max: number): number { return "clamp Math"; }',
        'export const clamp = "clamp Math";',
        'export default function clamp(value: number) { return value; }',
        'import fs from "node:fs"; export const clamp = () => fs.readFileSync("/etc/passwd");',
        'export const clamp = () => process.env;',
        '/// <reference path="/etc/passwd" />\nexport const clamp = () => 0;',
        'export function clamp() { while (true) {} }',
        'export function clamp() { return NaN; }',
    ]) {
        const result = await checkGeneratedCode(check, source);
        assert.equal(result.ok, false, source);
        assert.ok(result.detail);
    }
});
