import {forwardRef, Module} from '@nestjs/common';
import {WorkflowEngineStateModule} from '../state/workflow-engine-state.module';
import {
    WorkflowExternalEvaluationCoordinatorService,
    WorkflowExternalEvaluatorRegistry,
} from './workflow-external-evaluation';

const WORKFLOW_PROJECT_ENGINE_SERVICES = [
    WorkflowExternalEvaluatorRegistry,
    WorkflowExternalEvaluationCoordinatorService,
] as const;

@Module({
    imports: [forwardRef(() => WorkflowEngineStateModule)],
    providers: [...WORKFLOW_PROJECT_ENGINE_SERVICES],
    exports: [...WORKFLOW_PROJECT_ENGINE_SERVICES],
})
export class WorkflowProjectEngineModule {}
