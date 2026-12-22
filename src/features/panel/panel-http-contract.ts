import {z} from 'zod';

export type PanelOperation = Readonly<{
    method: 'get' | 'post' | 'patch' | 'delete' | 'put';
    path: string;
    operationId: string;
    summary: string;
    query?: z.ZodType;
    params?: z.ZodType;
    body?: z.ZodType;
    response: z.ZodType;
    public?: boolean;
}>;

export function definePanelOperation<const T extends PanelOperation>(operation: T): T {
    return operation;
}

export const PanelErrorSchema = z.strictObject({
    code: z.string(),
    message: z.string(),
    fields: z.array(z.strictObject({path: z.string(), message: z.string()})).optional(),
});

export const PanelJsonValueSchema = z.json();
