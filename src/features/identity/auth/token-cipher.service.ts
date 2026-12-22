import {createCipheriv, createDecipheriv, randomBytes} from 'node:crypto';
import {Injectable, Logger} from '@nestjs/common';
import {AppConfig} from '../../../platform/config/app.config';
import {toErrorMessage} from '../../../shared/utils/error-format';

const KEY_LENGTH = 32;
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const PREFIX = 'enc:v1:';
const ENC_PREFIX_RE = /^enc:v\d+:/;

@Injectable()
export class TokenCipherService {
    private readonly logger = new Logger(TokenCipherService.name);
    private readonly key: Buffer | null;

    constructor(configService: AppConfig) {
        const raw = configService.integrationEncryptionKey.reveal();
        this.key = raw ? parseKey(raw) : null;
        if (!this.key) {
            this.logger.warn(
                'INTEGRATION_ENCRYPTION_KEY is not set — user integration tokens cannot be saved. '
                + 'Generate one with: `openssl rand -base64 32`.',
            );
        }
    }

    isReady(): boolean {
        return this.key !== null;
    }

    encrypt(plaintext: string): string {
        if (!this.key) {
            throw new Error(
                'Cannot save integration token: INTEGRATION_ENCRYPTION_KEY is not configured.',
            );
        }
        const iv = randomBytes(IV_LENGTH);
        const cipher = createCipheriv('aes-256-gcm', this.key, iv);
        const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
        const authTag = cipher.getAuthTag();
        const packed = Buffer.concat([iv, ciphertext, authTag]);
        return `${PREFIX}${packed.toString('base64')}`;
    }

    decrypt(value: string): string {
        if (!value.startsWith(PREFIX)) {
            if (ENC_PREFIX_RE.test(value)) {
                throw new Error('Encrypted token uses an unsupported cipher version.');
            }
            throw new Error('Refusing to read a non-encrypted token.');
        }
        if (!this.key) {
            throw new Error(
                'Cannot read encrypted integration token: INTEGRATION_ENCRYPTION_KEY is not configured.',
            );
        }
        const body = Buffer.from(value.slice(PREFIX.length), 'base64');
        if (body.length < IV_LENGTH + AUTH_TAG_LENGTH) {
            throw new Error('Encrypted token is malformed (too short).');
        }
        const iv = body.subarray(0, IV_LENGTH);
        const authTag = body.subarray(body.length - AUTH_TAG_LENGTH);
        const ciphertext = body.subarray(IV_LENGTH, body.length - AUTH_TAG_LENGTH);
        const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
        decipher.setAuthTag(authTag);
        const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        return plaintext.toString('utf8');
    }

    decryptOrNull(value: string | null): string | null {
        if (value === null) return null;
        try {
            return this.decrypt(value);
        } catch (error) {
            this.logger.warn(`Failed to decrypt integration token: ${toErrorMessage(error)}`);
            return null;
        }
    }
}

function parseKey(raw: string): Buffer | null {
    const trimmed = raw.trim();
    if (/^[A-Za-z0-9+/=_-]+$/.test(trimmed)) {
        try {
            const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
            const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
            const decoded = Buffer.from(padded, 'base64');
            if (decoded.length === KEY_LENGTH) return decoded;
        } catch {
        }
    }
    if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length === KEY_LENGTH * 2) {
        return Buffer.from(trimmed, 'hex');
    }
    return null;
}
