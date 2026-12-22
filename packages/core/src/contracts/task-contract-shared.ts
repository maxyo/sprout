import {z} from '@sprout/sdk/package';

export const TaskRfc3339Schema = z.iso.datetime({offset: true});

export const BoundedTaskIdentifierSchema = z.string()
    .trim()
    .min(1)
    .max(256)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,255}$/);
