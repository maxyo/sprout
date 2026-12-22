export class BoundedCache<K, V> {
    private readonly map = new Map<K, V>();

    constructor(private readonly maxSize: number = 100) {}

    get(key: K): V | undefined {
        return this.map.get(key);
    }

    set(key: K, value: V): void {
        if (this.map.has(key)) {
            this.map.delete(key);
        }
        while (this.map.size >= this.maxSize) {
            const oldest = this.map.keys().next().value;
            if (oldest === undefined) break;
            this.map.delete(oldest);
        }
        this.map.set(key, value);
    }

    delete(key: K): boolean {
        return this.map.delete(key);
    }

    get size(): number {
        return this.map.size;
    }
}
