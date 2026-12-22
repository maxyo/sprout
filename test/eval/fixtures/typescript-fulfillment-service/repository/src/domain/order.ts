export type OrderLine = {
    readonly sku: string;
    readonly quantity: number;
};

export type Order = {
    readonly id: string;
    readonly customerId: string;
    readonly lines: readonly OrderLine[];
};

export type ReservationFailureReason =
    | 'order_empty'
    | 'insufficient_stock';

export type ReservationResult =
    | {readonly status: 'reserved'; readonly reservationId: string}
    | {readonly status: 'rejected'; readonly reason: ReservationFailureReason};

export function totalQuantity(order: Order): number {
    return order.lines.reduce((sum, line) => sum + line.quantity, 0);
}
