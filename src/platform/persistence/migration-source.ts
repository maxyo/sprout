import path from 'node:path';

export function databaseMigrationGlob(): string {
    return path.join(__dirname, 'migrations', '*{.js,.ts}');
}
