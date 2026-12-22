import {spawn} from 'node:child_process';
import {Injectable} from '@nestjs/common';

export type SpawnedProcess = {
    pid?: number;
    stdout: NodeJS.ReadableStream | null;
    stderr: NodeJS.ReadableStream | null;
    killed: boolean;
    kill(signal?: NodeJS.Signals | number): boolean;
    on(event: 'error', listener: (error: Error) => void): SpawnedProcess;
    on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): SpawnedProcess;
};
type SpawnOptions = Parameters<typeof spawn>[2];

@Injectable()
export class ProcessRunnerService {
    spawn(
        command: string,
        args: string[],
        options?: SpawnOptions,
    ): SpawnedProcess {
        if (options) {
            return spawn(command, args, options);
        }
        return spawn(command, args);
    }
}
