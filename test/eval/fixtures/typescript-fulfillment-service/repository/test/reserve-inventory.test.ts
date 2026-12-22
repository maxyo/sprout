import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ReserveInventory} from '../src/application/reserve-inventory.js';
import type {Order, OrderLine} from '../src/domain/order.js';
import type {InventoryClient, StockLevel} from '../src/infrastructure/inventory-client.js';

function order(lines: readonly OrderLine[]): Order {
    return {id: 'order-1', customerId: 'customer-1', lines};
}

function inventory(
    stock: readonly StockLevel[],
    reservationId = 'reservation-1',
): InventoryClient {
    return {
        readStock: async () => stock,
        reserve: async () => reservationId,
    };
}

void test('reserves inventory when every line is in stock', async () => {
    const service = new ReserveInventory(inventory([{sku: 'sku-1', available: 5}]));

    const result = await service.execute(order([{sku: 'sku-1', quantity: 2}]));

    assert.deepEqual(result, {status: 'reserved', reservationId: 'reservation-1'});
});

void test('rejects an order with no quantity', async () => {
    const service = new ReserveInventory(inventory([]));

    const result = await service.execute(order([{sku: 'sku-1', quantity: 0}]));

    assert.deepEqual(result, {status: 'rejected', reason: 'order_empty'});
});

void test('rejects an order that exceeds available stock', async () => {
    const service = new ReserveInventory(inventory([{sku: 'sku-1', available: 1}]));

    const result = await service.execute(order([{sku: 'sku-1', quantity: 4}]));

    assert.deepEqual(result, {status: 'rejected', reason: 'insufficient_stock'});
});
