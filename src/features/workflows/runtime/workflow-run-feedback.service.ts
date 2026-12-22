import {Injectable} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import type {Repository} from 'typeorm';
import {
    WorkflowRunFeedbackEntity,
    type WorkflowRunFeedbackRating,
} from '../entities/workflow-run-feedback.entity';

@Injectable()
export class WorkflowRunFeedbackService {
    public constructor(
        @InjectRepository(WorkflowRunFeedbackEntity)
        private readonly feedback: Repository<WorkflowRunFeedbackEntity>,
    ) {}

    async save(input: {
        workflowRunId: string;
        actorUserId: string;
        rating: WorkflowRunFeedbackRating;
    }): Promise<WorkflowRunFeedbackEntity> {
        await this.feedback.upsert({
            workflowRunId: input.workflowRunId,
            actorUserId: input.actorUserId,
            rating: input.rating,
            source: 'slack',
        }, {
            conflictPaths: ['workflowRunId', 'actorUserId'],
            skipUpdateIfNoValuesChanged: true,
        });
        return this.feedback.findOneByOrFail({
            workflowRunId: input.workflowRunId,
            actorUserId: input.actorUserId,
        });
    }
}
