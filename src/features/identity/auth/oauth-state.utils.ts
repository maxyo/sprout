import {randomBytes} from 'node:crypto';

export function generateState(): string {
    return randomBytes(24).toString('base64url');
}
