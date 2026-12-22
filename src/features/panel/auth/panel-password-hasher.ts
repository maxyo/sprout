import {randomBytes, scrypt, timingSafeEqual} from 'node:crypto';
import {Injectable} from '@nestjs/common';

const COST = {N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024};
const DUMMY_HASH = `scrypt$32768$8$3$${'0'.repeat(32)}$${'0'.repeat(128)}`;

@Injectable()
export class PanelPasswordHasher {
    async hash(password: string): Promise<string> {
        const salt = randomBytes(16).toString('hex');
        const key = await this.derive(password, salt);
        return `scrypt$32768$8$3$${salt}$${key.toString('hex')}`;
    }

    async verify(password: string, encoded: string | null): Promise<boolean> {
        const valid = encoded !== null && /^scrypt\$32768\$8\$3\$[a-f0-9]{32}\$[a-f0-9]{128}$/u.test(encoded);
        const parts = (valid ? encoded : DUMMY_HASH).split('$');
        const key = await this.derive(password, parts[4]);
        const matches = timingSafeEqual(key, Buffer.from(parts[5], 'hex'));
        return valid && matches;
    }

    private derive(password: string, salt: string): Promise<Buffer> {
        return new Promise((resolve, reject) => {
            scrypt(password, Buffer.from(salt, 'hex'), 64, COST, (error, key) => { if (error) reject(error); else resolve(key); });
        });
    }
}
