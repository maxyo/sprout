import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import type {Repository} from 'typeorm';
import {LlmCredentialEntity} from '../../../src/features/identity/auth/entities/llm-credential.entity';
import {LlmCredentialRepository} from '../../../src/features/identity/auth/llm-credential.repository';
import {TokenCipherService} from '../../../src/features/identity/auth/token-cipher.service';
import {createAppConfig, secret} from '../../helpers/config.helper';
import type {AppConfig} from '../../../src/platform/config/app.config';

const VALID_ENCRYPTION_KEY = Buffer.alloc(32, 11).toString('base64');
const WRONG_ENCRYPTION_KEY = Buffer.alloc(32, 12).toString('base64');

void test('LlmCredentialRepository persists ciphertext in the raw DB row', async () => {
  await withRepository(async ({dataSource, rawRepo}) => {
    const credentials = createCredentialRepository(rawRepo);

    await credentials.saveCredential('openai', 'sk-raw-row', 'U1');

    const rawRows = await dataSource.query(
      `SELECT * FROM "oauth_credentials" WHERE "provider" = ? AND "userId" = ?`,
      ['openai', 'U1'],
    );

    assert.equal(rawRows.length, 1);
    assert.match(rawRows[0].accessToken, /^enc:v1:/);
    assert.equal(JSON.stringify(rawRows).includes('sk-raw-row'), false);
  });
});

void test('LlmCredentialRepository decrypts encrypted credentials on read', async () => {
  await withRepository(async ({rawRepo}) => {
    const credentials = createCredentialRepository(rawRepo);

    await credentials.saveCredential('anthropic', 'sk-ant-api03-stored', 'U2');

    assert.deepEqual(await credentials.findCredential('anthropic', 'U2'), {
      provider: 'anthropic',
      ownerUserId: 'U2',
      accessToken: 'sk-ant-api03-stored',
    });
    assert.equal(await credentials.findCredential('openai', 'U2'), null);
  });
});

void test('LlmCredentialRepository stores one LLM credential per provider and user', async () => {
  await withRepository(async ({dataSource, rawRepo}) => {
    const credentials = createCredentialRepository(rawRepo);

    await credentials.saveCredential('openai', 'sk-first', 'U-same');
    await credentials.saveCredential('openai', 'sk-second', 'U-same');

    const stored = await credentials.findCredential('openai', 'U-same');
    const rows = await dataSource.query(
      `SELECT "accessToken" FROM "oauth_credentials" WHERE "provider" = ? AND "userId" = ?`,
      ['openai', 'U-same'],
    );

    assert.equal(stored?.accessToken, 'sk-second');
    assert.equal(rows.length, 1);
  });
});

void test('LlmCredentialRepository keeps keys of both providers for one user and deletes them independently', async () => {
  await withRepository(async ({rawRepo}) => {
    const credentials = createCredentialRepository(rawRepo);

    await credentials.saveCredential('openai', 'sk-codex', 'U-both');
    await credentials.saveCredential('anthropic', 'sk-ant-api03-claude', 'U-both');

    await credentials.deleteCredential('anthropic', 'U-both');

    assert.equal((await credentials.findCredential('openai', 'U-both'))?.accessToken, 'sk-codex');
    assert.equal(await credentials.findCredential('anthropic', 'U-both'), null);
  });
});

void test('LlmCredentialRepository rejects unencrypted rows', async () => {
  await withRepository(async ({rawRepo}) => {
    await rawRepo.save(rawRepo.create({
      provider: 'openai',
      userId: 'U3',
      accessToken: 'plain-text-key',
    }));
    const credentials = createCredentialRepository(rawRepo, 'not-a-valid-32-byte-key');

    await assert.rejects(
      () => credentials.findCredential('openai', 'U3'),
      /non-encrypted token/,
    );
  });
});

void test('LlmCredentialRepository refuses to save credentials with an invalid encryption key', async () => {
  await withRepository(async ({rawRepo}) => {
    const credentials = createCredentialRepository(rawRepo, 'not-a-valid-32-byte-key');

    await assert.rejects(
      () => credentials.saveCredential('openai', 'sk-not-saved', 'U4'),
      /INTEGRATION_ENCRYPTION_KEY is not configured/,
    );
  });
});

void test('LlmCredentialRepository fails encrypted reads without the matching key', async () => {
  await withRepository(async ({rawRepo}) => {
    const credentials = createCredentialRepository(rawRepo);
    await credentials.saveCredential('openai', 'sk-encrypted', 'U5');

    const missingKeyCredentials = new LlmCredentialRepository(
      rawRepo,
      new TokenCipherService(createUncheckedAppConfig('')),
    );
    await assert.rejects(
      () => missingKeyCredentials.findCredential('openai', 'U5'),
      /INTEGRATION_ENCRYPTION_KEY is not configured/,
    );

    const wrongKeyCredentials = createCredentialRepository(rawRepo, WRONG_ENCRYPTION_KEY);
    await assert.rejects(
      () => wrongKeyCredentials.findCredential('openai', 'U5'),
      /Unsupported state or unable to authenticate data/,
    );
  });
});

type RepositoryContext = {
  dataSource: DataSource;
  rawRepo: Repository<LlmCredentialEntity>;
};

async function withRepository(run: (context: RepositoryContext) => Promise<void>): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-llm-credentials-'));
  const dbPath = path.join(tmpDir, 'credentials.sqlite');
  const dataSource = new DataSource({
    type: 'better-sqlite3',
    database: dbPath,
    entities: [LlmCredentialEntity],
    synchronize: true,
    migrationsRun: false,
  });
  await dataSource.initialize();

  try {
    await run({
      dataSource,
      rawRepo: dataSource.getRepository(LlmCredentialEntity),
    });
  } finally {
    await dataSource.destroy();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  }
}

function createCredentialRepository(
  rawRepo: Repository<LlmCredentialEntity>,
  encryptionKey: string = VALID_ENCRYPTION_KEY,
): LlmCredentialRepository {
  return new LlmCredentialRepository(
    rawRepo,
    new TokenCipherService(createAppConfig({integrationEncryptionKey: secret(encryptionKey)})),
  );
}

function createUncheckedAppConfig(encryptionKey: string): AppConfig {
  return createAppConfig({integrationEncryptionKey: secret(encryptionKey)});
}
