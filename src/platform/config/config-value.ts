/** Metadata and secret wrappers used by the native JSON configuration loader. */

export type ConfigValueTransformer = (value: string, key: string) => unknown;

export interface ConfigValueOptions {
    default?: unknown;
    secret?: boolean;
    transformer?: ConfigValueTransformer;
    transformNative?: boolean;
    type?: 'integer' | NumberConstructor | StringConstructor | BooleanConstructor;
}

export type ConfigFieldMeta = {
    propertyKey: string;
    key: string;
    options: ConfigValueOptions;
};

const CONFIG_FIELDS = Symbol.for('sprout.configFields');

type FieldCarrier = {[CONFIG_FIELDS]?: ConfigFieldMeta[]};

export function ConfigValue(key: string, options: ConfigValueOptions = {}): PropertyDecorator {
    return (target, propertyKey) => {
        const ctor = (target as object).constructor as FieldCarrier;
        // Own (not inherited) list, so a subclass doesn't mutate a parent's array.
        const own = Object.prototype.hasOwnProperty.call(ctor, CONFIG_FIELDS)
            ? ctor[CONFIG_FIELDS]
            : undefined;
        const list: ConfigFieldMeta[] = own ?? [];
        if (own === undefined) ctor[CONFIG_FIELDS] = list;
        list.push({propertyKey: String(propertyKey), key, options});
    };
}

export function getConfigFields(ctor: unknown): ConfigFieldMeta[] {
    return (ctor as FieldCarrier)[CONFIG_FIELDS] ?? [];
}

/** Wraps a sensitive value so it is not accidentally serialized or logged. */
export class Secret<T> {
    constructor(private readonly value: T) {}

    reveal(): T {
        return this.value;
    }

    toString(): string {
        return '[REDACTED]';
    }

    toJSON(): string {
        return '[REDACTED]';
    }
}
