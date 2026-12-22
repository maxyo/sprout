import type {Order, ReservationResult} from '../domain/order.js';
import {totalQuantity} from '../domain/order.js';
import type {InventoryClient} from '../infrastructure/inventory-client.js';

export class ReserveInventory {
    constructor(private readonly inventory: InventoryClient) {}

    async execute(order: Order): Promise<ReservationResult> {
        if (totalQuantity(order) === 0) {
            return {status: 'rejected', reason: 'order_empty'};
        }
        const stock = await this.inventory.readStock(
            order.lines.map((line) => line.sku),
        );
        const availableBySku = new Map(
            stock.map((level) => [level.sku, level.available]),
        );
        const shortfall = order.lines.some(
            (line) => (availableBySku.get(line.sku) ?? 0) < line.quantity,
        );
        if (shortfall) {
            return {status: 'rejected', reason: 'insufficient_stock'};
        }
        const reservationId = await this.inventory.reserve(order.id, order.lines);
        return {status: 'reserved', reservationId};
    }
}
