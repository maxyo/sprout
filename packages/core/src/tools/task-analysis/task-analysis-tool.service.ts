import {Injectable} from '@nestjs/common';
import {Tool} from '@sprout/sdk';
import type {SproutToolContext} from '@sprout/sdk/package';
import {
    CheckTaskAnalysisDiagramInputSchema,
    PlanTaskAnalysisDiagramsInputSchema,
} from '../../contracts/task-analysis-diagram-tools';
import {
    TaskAnalysisDiagramCheckResultSchema,
    TaskAnalysisDiagramPlanSchema,
} from '../../contracts/task-analysis-diagrams';
import {checkTaskAnalysisDiagram} from '../../domain/task-analysis/diagram-checks';
import {planTaskAnalysisDiagrams} from '../../domain/task-analysis/diagram-planning';

@Injectable()
export class CoreTaskAnalysisToolService {
    @Tool({
        name: 'plan_task_analysis_diagrams',
        description: 'Normalise a diagram proposal against the analysis draft into a diagram plan with one generation request per diagram.',
        effect: 'read',
        idempotent: true,
        surfaces: ['workflow'],
        input: PlanTaskAnalysisDiagramsInputSchema,
        output: TaskAnalysisDiagramPlanSchema,
    })
    plan(
        rawInput: unknown,
        _context: SproutToolContext,
    ): Record<string, unknown> {
        void _context;
        const input = PlanTaskAnalysisDiagramsInputSchema.parse(rawInput);
        return planTaskAnalysisDiagrams(input.draft, input.proposal);
    }

    @Tool({
        name: 'check_task_analysis_diagram',
        description: 'Check a drawn task-analysis diagram against its request and the diagram catalog rules.',
        effect: 'read',
        idempotent: true,
        surfaces: ['workflow'],
        input: CheckTaskAnalysisDiagramInputSchema,
        output: TaskAnalysisDiagramCheckResultSchema,
    })
    check(
        rawInput: unknown,
        _context: SproutToolContext,
    ): Record<string, unknown> {
        void _context;
        return checkTaskAnalysisDiagram(CheckTaskAnalysisDiagramInputSchema.parse(rawInput));
    }
}
