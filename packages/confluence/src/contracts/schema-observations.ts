import {z} from '@sprout/sdk/package';
import {NullableStringSchema} from './schema-common';

export const ExistsObservationSchema = z.object({exists: z.boolean()}).strict();

export const PageObservationSchema = z.object({
    exists: z.boolean(),
    titleHash: NullableStringSchema,
    bodyHash: NullableStringSchema,
    versionNumber: z.number().int().nullable(),
}).strict();

export const LabelObservationSchema = z.object({
    present: z.boolean(),
    complete: z.boolean(),
}).strict();

export const MatchingIdsObservationSchema = z.object({
    matchingIds: z.array(z.string().min(1)),
    complete: z.boolean(),
}).strict();

export const PropertyObservationSchema = z.object({
    exists: z.boolean(),
    keyHash: NullableStringSchema,
    valueHash: NullableStringSchema,
    versionNumber: z.number().int().nullable(),
}).strict();

export const TaskObservationSchema = z.object({
    exists: z.boolean(),
    status: NullableStringSchema,
}).strict();

export const CommentObservationSchema = z.object({
    exists: z.boolean(),
    bodyHash: NullableStringSchema,
    versionNumber: z.number().int().nullable(),
    resolved: z.boolean().nullable(),
}).strict();

export const BlogPostObservationSchema = z.object({
    exists: z.boolean(),
    titleHash: NullableStringSchema,
    bodyHash: NullableStringSchema,
    status: NullableStringSchema,
    versionNumber: z.number().int().nullable(),
}).strict();
