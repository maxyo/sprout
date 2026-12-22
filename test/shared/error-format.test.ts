import assert from 'node:assert/strict';
import {test} from 'node:test';
import {isPeerDisconnectError} from '../../src/shared/utils/error-format';

void test('peer disconnect classification is limited to socket close errors', () => {
    assert.equal(isPeerDisconnectError(Object.assign(new Error('broken pipe'), {code: 'EPIPE'})), true);
    assert.equal(isPeerDisconnectError(Object.assign(new Error('reset'), {code: 'ECONNRESET'})), true);
    assert.equal(isPeerDisconnectError(Object.assign(new Error('refused'), {code: 'ECONNREFUSED'})), false);
    assert.equal(isPeerDisconnectError(new Error('write EPIPE')), false);
});
