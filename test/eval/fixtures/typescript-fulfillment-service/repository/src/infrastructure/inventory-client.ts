import type {OrderLine} from '../domain/order.js';

export type StockLevel = {
    readonly sku: string;
    readonly available: number;
};

export interface InventoryClient {
    readStock(skus: readonly string[]): Promise<readonly StockLevel[]>;
    reserve(orderId: string, lines: readonly OrderLine[]): Promise<string>;
}
