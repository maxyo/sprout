import {Injectable, Module, type OnModuleInit} from '@nestjs/common';
import {InjectDataSource, TypeOrmModule} from '@nestjs/typeorm';
import {DataSource} from 'typeorm';
import {serializeSqliteTransactions} from './sqlite-transaction-serializer';
import {DatabaseTypeOrmOptionsService} from './typeorm-options.service';

@Injectable()
class SqliteTransactionSerializerInitializer implements OnModuleInit {
    constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

    onModuleInit(): void {
        serializeSqliteTransactions(this.dataSource);
    }
}

@Module({
    imports: [
        TypeOrmModule.forRootAsync({
            useClass: DatabaseTypeOrmOptionsService,
        }),
    ],
    providers: [DatabaseTypeOrmOptionsService, SqliteTransactionSerializerInitializer],
    exports: [TypeOrmModule],
})
export class DatabaseModule {}
