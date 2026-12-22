import assert from 'node:assert/strict';
import test from 'node:test';
import {Column, DataSource, Entity, PrimaryColumn} from 'typeorm';
import {serializeSqliteTransactions} from '../../src/platform/persistence/sqlite-transaction-serializer';

@Entity('serializer_probe')
class SerializerProbeEntity {
  @PrimaryColumn({type: 'varchar'})
  id!: string;

  @Column({type: 'integer'})
  value!: number;
}

async function createSource(): Promise<DataSource> {
  const source = new DataSource({type: 'better-sqlite3', database: ':memory:', synchronize: true, entities: [SerializerProbeEntity]});
  await source.initialize();
  return source;
}

void test('serializeSqliteTransactions serializes concurrent explicit transactions', async () => {
  const source = await createSource();
  serializeSqliteTransactions(source);
  const writes = Array.from({length: 12}, (_, index) => source.transaction(async (manager) => {
    await manager.getRepository(SerializerProbeEntity).save({id: `row-${index}`, value: index});
    await new Promise((resolve) => setImmediate(resolve));
    await manager.getRepository(SerializerProbeEntity).update({id: `row-${index}`}, {value: index * 10});
  }));
  const managerWrites = Array.from({length: 12}, (_, index) => source.manager.transaction(async (manager) => {
    await manager.getRepository(SerializerProbeEntity).save({id: `mgr-${index}`, value: index});
    await new Promise((resolve) => setImmediate(resolve));
  }));
  await Promise.all([...writes, ...managerWrites]);
  assert.equal(await source.getRepository(SerializerProbeEntity).count(), 24);
  await source.destroy();
});

void test('serializeSqliteTransactions serializes implicit save transactions against explicit ones', async () => {
  const source = await createSource();
  serializeSqliteTransactions(source);
  const repo = source.getRepository(SerializerProbeEntity);
  const operations: Array<Promise<unknown>> = [];
  for (let index = 0; index < 10; index += 1) {
    operations.push(repo.save({id: `save-${index}`, value: index}));
    operations.push(source.transaction(async (manager) => {
      await manager.getRepository(SerializerProbeEntity).save({id: `tx-${index}`, value: index});
      await new Promise((resolve) => setImmediate(resolve));
      await manager.getRepository(SerializerProbeEntity).update({id: `tx-${index}`}, {value: index + 100});
    }));
  }
  await Promise.all(operations);
  assert.equal(await repo.count(), 20);
  await source.destroy();
});

void test('serializeSqliteTransactions serializes parallel nested transactions inside one callback', async () => {
  const source = await createSource();
  serializeSqliteTransactions(source);
  await source.transaction(async (manager) => {
    await manager.getRepository(SerializerProbeEntity).save({id: 'outer', value: 0});
    await Promise.all([1, 2, 3].map((n) => source.transaction(async (nested) => {
      await nested.getRepository(SerializerProbeEntity).save({id: `nested-${n}`, value: n});
      await new Promise((resolve) => setImmediate(resolve));
      await nested.getRepository(SerializerProbeEntity).update({id: `nested-${n}`}, {value: n * 10});
    })));
  });
  assert.equal(await source.getRepository(SerializerProbeEntity).count(), 4);
  await source.destroy();
});

void test('serializeSqliteTransactions keeps failures isolated and the queue alive', async () => {
  const source = await createSource();
  serializeSqliteTransactions(source);
  await assert.rejects(source.transaction(async () => {
    throw new Error('boom');
  }), /boom/);
  await source.transaction(async (manager) => {
    await manager.getRepository(SerializerProbeEntity).save({id: 'after-failure', value: 1});
  });
  assert.equal(await source.getRepository(SerializerProbeEntity).count(), 1);
  await source.destroy();
});
