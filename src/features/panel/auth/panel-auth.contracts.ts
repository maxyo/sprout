import {z} from 'zod';
import {definePanelOperation} from '../panel-http-contract';

export const PanelUserSchema = z.object({
    userId: z.string(), teamId: z.string(), name: z.string().nullable(),
    role: z.enum(['admin', 'owner', 'user']),
});
export const PanelSessionResponseSchema = z.object({
    user: PanelUserSchema, csrfToken: z.string(), expiresAt: z.iso.datetime(), channel: z.enum(['slack', 'telegram']).nullable(), authMethod: z.enum(['magic_link', 'password']),
});
export const PanelOkSchema = z.object({ok: z.literal(true)});
export const PanelLoginBodySchema = z.strictObject({token: z.string().regex(/^[a-f0-9]{64}$/u)});
export const PanelUsernameSchema = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_.@-]{2,63}$/u);
export const PanelPasswordSchema = z.string().min(12).max(256);
export const PanelPasswordLoginSchema = z.strictObject({username: z.string().max(256), password: z.string().max(256)});
export const PanelSetPasswordSchema = z.strictObject({username: PanelUsernameSchema, password: PanelPasswordSchema, currentPassword: z.string().max(256).optional()});
export const PanelPasswordSettingsSchema = z.strictObject({username: z.string().nullable(), configured: z.boolean(), canInitialize: z.boolean()});
export const PanelPasswordBootstrapSchema = z.strictObject({userId: z.string().trim().min(1).max(256), username: PanelUsernameSchema, password: PanelPasswordSchema});
export const PanelSessionIdSchema = z.strictObject({id: z.uuid()});
export const PanelSessionsSchema = z.object({items: z.array(z.object({
    id: z.uuid(), createdAt: z.iso.datetime(), expiresAt: z.iso.datetime(), current: z.boolean(),
})), total: z.number().int().nonnegative()});

export const panelAuthOperations = [
    definePanelOperation({method: 'post', path: '/api/panel/auth/exchange', operationId: 'panelExchangeLogin', summary: 'Exchange a private bot login link', body: PanelLoginBodySchema, response: PanelSessionResponseSchema, public: true}),
    definePanelOperation({method: 'get', path: '/api/panel/auth/session', operationId: 'panelGetSession', summary: 'Read the authenticated team member session', response: PanelSessionResponseSchema}),
    definePanelOperation({method: 'post', path: '/api/panel/auth/logout', operationId: 'panelLogout', summary: 'Revoke the current browser session', response: PanelOkSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/auth/sessions', operationId: 'panelListBrowserSessions', summary: 'List your active browser sessions', response: PanelSessionsSchema}),
    definePanelOperation({method: 'delete', path: '/api/panel/auth/sessions/{id}', operationId: 'panelRevokeBrowserSession', summary: 'Revoke your browser session', params: PanelSessionIdSchema, response: PanelOkSchema}),
    definePanelOperation({method: 'post', path: '/api/panel/auth/password/login', operationId: 'panelPasswordLogin', summary: 'Sign in as an existing Sprout member with a password', body: PanelPasswordLoginSchema, response: PanelSessionResponseSchema, public: true}),
    definePanelOperation({method: 'get', path: '/api/panel/auth/password', operationId: 'panelGetPasswordSettings', summary: 'Read your password login settings', response: PanelPasswordSettingsSchema}),
    definePanelOperation({method: 'post', path: '/api/panel/auth/password', operationId: 'panelSetPassword', summary: 'Set or change your own password and username', body: PanelSetPasswordSchema, response: PanelOkSchema}),
] as const;
