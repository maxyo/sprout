import {Module} from '@nestjs/common';
import {UsersModule} from '../../identity/users/users.module';
import {AgentsModule} from '../../agents/agents.module';
import {WorkflowModule} from '../../workflows/workflow.module';
import {SchedulesModule} from '../../schedules/schedules.module';
import {TelegramBotService} from './entrypoint/telegram-bot.service';
import {TelegramTaskListener} from './entrypoint/telegram-task.listener';
import {TelegramClientService} from './client/telegram-client.service';
import {TelegramInteractionGateway} from './interaction/telegram-interaction.gateway';
import {TelegramApprovalGateway} from './approvals/telegram-approval.gateway';
import {TelegramWorkflowService} from './workflows/telegram-workflow.service';
import {TelegramScheduleService} from './schedules/telegram-schedule.service';
import {ModulesModule} from '../../modules';

@Module({
    imports: [UsersModule, AgentsModule, ModulesModule, WorkflowModule, SchedulesModule],
    providers: [
        TelegramClientService,
        TelegramInteractionGateway,
        TelegramApprovalGateway,
        TelegramWorkflowService,
        TelegramScheduleService,
        TelegramBotService,
        TelegramTaskListener,
    ],
    exports: [TelegramClientService, TelegramInteractionGateway, TelegramApprovalGateway],
})
export class TelegramModule {}
