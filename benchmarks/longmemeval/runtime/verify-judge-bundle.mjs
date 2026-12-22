import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const expected = process.argv[2];
if (!/^[a-f0-9]{64}$/u.test(expected ?? '')) throw new Error('Expected judge bundle digest is invalid');
const files = [
    'agents/longmemeval-judge.md',
    'agents/longmemeval-judge.yaml',
];
const hash = createHash('sha256');
for (const relative of files) {
    hash.update(relative);
    hash.update('\0');
    hash.update(fs.readFileSync(path.join('/opt/sprout', relative)));
    hash.update('\0');
}
const actual = hash.digest('hex');
if (actual !== expected) throw new Error(`Judge bundle digest mismatch: ${actual} != ${expected}`);
