import {z} from 'zod';
import {GitLabStubDiscussionAppendSchema, GitLabStubDiscussionAppendReceiptSchema} from '@sprout/scm/testing';

export const EvalGitLabDiscussionsRequestSchema = GitLabStubDiscussionAppendSchema.safeExtend({
    userId: z.string().min(6).max(256).regex(/^eval:/u),
}).strict();

export const EvalGitLabDiscussionsReceiptSchema = GitLabStubDiscussionAppendReceiptSchema.extend({
    kind: z.literal('gitlab_discussions_fixture'),
    userId: z.string().min(6).max(256).regex(/^eval:/u),
}).strict();

export type EvalGitLabDiscussionsRequest = z.infer<typeof EvalGitLabDiscussionsRequestSchema>;
export type EvalGitLabDiscussionsReceipt = z.infer<typeof EvalGitLabDiscussionsReceiptSchema>;
