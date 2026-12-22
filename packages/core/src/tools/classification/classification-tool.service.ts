import {Injectable} from '@nestjs/common';
import {Tool} from '@sprout/sdk';
import type {SproutToolContext} from '@sprout/sdk/package';
import {
    ClassificationPrepareInputSchema,
    ClassifyTaskInputSchema,
} from '../../contracts/classification-contracts';
import {
    ClassificationWorkflowError,
    buildClassificationPreparation,
} from '../../domain/classification/classification-semantics';

@Injectable()
export class CoreClassificationToolService {
    @Tool({
        name: 'classification_prepare',
        description: 'Validate and project a prepared task into bounded classification input.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: ClassificationPrepareInputSchema,
        output: ClassifyTaskInputSchema,
    })
    prepare(
        rawInput: unknown,
        _context: SproutToolContext,
    ): Record<string, unknown> {
        void _context;
        const input = ClassificationPrepareInputSchema.parse(rawInput);
        const prepared = buildClassificationPreparation(input);
        const evidencesById = new Map(
            input.context.evidences.map((evidence) => [evidence.id, evidence]),
        );
        return ClassifyTaskInputSchema.parse({
            task: prepared.task,
            context: prepared.context,
            evidences: prepared.evidenceIds.map((id) => {
                const evidence = evidencesById.get(id);
                if (evidence === undefined) {
                    throw new ClassificationWorkflowError(
                        'classify_task.catalog_invalid',
                        'Prepared classification evidence is unavailable.',
                        'input_validation',
                    );
                }
                return evidence;
            }),
        });
    }
}
