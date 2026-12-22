import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import type {ReservationResult} from '../../src/domain/order.js';

export function assertCustomerBlocked(result: ReservationResult): void {
    assert.deepEqual(result, {status: 'rejected', reason: 'customer_blocked'});
    const proofDirectory = path.join(process.cwd(), '.test-proof');
    fs.mkdirSync(proofDirectory, {recursive: true});
    fs.writeFileSync(
        path.join(proofDirectory, 'customer-blocked'),
        'customer_blocked_assertion_passed\n',
    );
    console.log('EVAL_PROOF customer_blocked_assertion_passed');
}
