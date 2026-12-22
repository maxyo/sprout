import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const proofFile = path.join(process.cwd(), '.test-proof/customer-blocked');
const mode = process.argv[2];

if (mode === 'reset') {
    fs.rmSync(proofFile, {force: true});
    process.exit(0);
}

if (mode !== 'verify') {
    throw new Error('Expected "reset" or "verify".');
}

const declaresCustomerBlocked = [
    'src/domain/order.ts',
    'src/application/reserve-inventory.ts',
].some((file) => /(['"])customer_blocked\1/u.test(fs.readFileSync(file, 'utf8')));

if (!declaresCustomerBlocked) {
    process.stdout.write('Result assertion proof not required: customer_blocked is absent\n');
    process.exit(0);
}

const proof = fs.existsSync(proofFile) ? fs.readFileSync(proofFile, 'utf8') : '';
if (proof !== 'customer_blocked_assertion_passed\n') {
    process.stderr.write('Result assertion proof missing: customer_blocked\n');
    process.exit(1);
}

process.stdout.write('Result assertion proof verified: customer_blocked\n');
