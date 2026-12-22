import path from 'node:path';
import {superviseRuntime} from './platform/process-supervisor/runtime-supervisor';

const supervisor = superviseRuntime(path.join(__dirname, 'main.js'), {}, (event) => {
    process.stderr.write(`${new Date().toISOString()} ${event}\n`);
});
process.on('SIGTERM', () => { supervisor.stop('SIGTERM'); });
process.on('SIGINT', () => { supervisor.stop('SIGINT'); });
void supervisor.completion.then(({exitCode}) => {
    process.exit(exitCode);
});
