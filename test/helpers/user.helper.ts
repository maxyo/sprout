import {UserEntity, type UserRole} from '../../src/features/identity/users/user.entity';

export function createUserEntity(overrides: Partial<UserEntity> = {}): UserEntity {
    const user = new UserEntity();
    user.userId = 'telegram:42';
    user.role = 'user' satisfies UserRole;
    user.name = null;
    user.email = null;
    user.timezone = null;
    user.customPrompt = null;
    user.teamId = 'test-team';
    user.shareLlmApiKey = false;
    user.useTeamLlmQuota = false;
    user.onboardingCompletedAt = null;
    user.createdAt = new Date(0);
    user.updatedAt = new Date(0);
    Object.assign(user, overrides);
    return user;
}
