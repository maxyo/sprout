import {acquireOutputLease, type OutputLease} from './output-lease';

export type CampaignLease = OutputLease;

export function acquireCampaignLease(outputDirectory: string): CampaignLease {
    return acquireOutputLease('campaign', outputDirectory);
}
