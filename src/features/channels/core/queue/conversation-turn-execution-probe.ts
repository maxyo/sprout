import {Injectable} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {In, MoreThanOrEqual, type Repository} from 'typeorm';
import {AgentActionEventEntity} from '../../../../platform/persistence/entities/agent-action-event.entity';
import {RunEntity} from '../../../../platform/persistence/entities/run.entity';
import {ToolCallLogEntity} from '../../../../platform/persistence/entities/tool-call-log.entity';

export type ConversationTurnExecutionProbeInput = Readonly<{
    agentName: string;
    scopeId: string;
    since: Date;
}>;

/**
 * Decides whether an interrupted turn may be run again.
 *
 * The question that matters is not "did a run row appear" but "did anything leave the process".
 * A run row is written before the model is called, so on its own it proves nothing; what proves an
 * irreversible effect is a recorded tool call or action event. A run that got as far as spending
 * tokens but never called a tool is therefore still replayable — the only loss is that cost.
 */
@Injectable()
export class ConversationTurnExecutionProbe {
    constructor(
        @InjectRepository(RunEntity)
        private readonly runs: Repository<RunEntity>,
        @InjectRepository(ToolCallLogEntity)
        private readonly toolCalls: Repository<ToolCallLogEntity>,
        @InjectRepository(AgentActionEventEntity)
        private readonly actions: Repository<AgentActionEventEntity>,
    ) {}

    async hasIrreversibleEffect(
        input: ConversationTurnExecutionProbeInput,
    ): Promise<boolean> {
        const runs = await this.runs.find({
            select: {id: true},
            where: {
                agent: input.agentName,
                scopeId: input.scopeId,
                createdAt: MoreThanOrEqual(input.since),
            },
        });
        if (runs.length === 0) return false;
        const runIds = runs.map((run) => run.id);
        const [toolCalls, actions] = await Promise.all([
            this.toolCalls.count({where: {runId: In(runIds)}}),
            this.actions.count({where: {runId: In(runIds)}}),
        ]);
        return toolCalls > 0 || actions > 0;
    }
}
