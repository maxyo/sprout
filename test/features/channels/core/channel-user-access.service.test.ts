import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ChannelUserAccessService} from '../../../../src/features/channels/core/channel-user-access.service';
import {createAppConfig} from '../../../helpers/config.helper';

void test('ChannelUserAccessService allows all users when whitelist is empty', () => {
  const service = new ChannelUserAccessService(createAppConfig({accessAllowedUsers: []}));

  assert.equal(service.isEnabled(), false);
  assert.equal(service.isAllowed('slack', 'U1'), true);
  assert.equal(service.isAllowed('telegram', '42'), true);
});

void test('ChannelUserAccessService denies by default when whitelist is configured', () => {
  const service = new ChannelUserAccessService(createAppConfig({
    accessAllowedUsers: ['slack:U1', 'telegram:42'],
  }));

  assert.equal(service.isEnabled(), true);
  assert.equal(service.toKey('slack', ' U1 '), 'slack:U1');
  assert.equal(service.isAllowed('slack', 'U1'), true);
  assert.equal(service.isAllowed('telegram', '42'), true);
  assert.equal(service.isAllowed('slack', 'U2'), false);
  assert.equal(service.isAllowed('telegram', '43'), false);
});
