import {z} from 'zod';

export const MemoryDeliveryReferenceSchema = z.strictObject({entity: z.string().min(1).max(256), id: z.string().min(1).max(256)});
export const MemoryDeliveryArtifactSchema = z.strictObject({
    text: z.string().max(256_000), references: z.array(MemoryDeliveryReferenceSchema).max(800),
});
export const MemoryDeliveryArtifactsSchema = z.array(MemoryDeliveryArtifactSchema).max(64);
export type MemoryDeliveryArtifact = z.infer<typeof MemoryDeliveryArtifactSchema>;
