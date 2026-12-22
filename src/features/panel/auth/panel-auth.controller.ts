import {BadRequestException, Body, Controller, Delete, Get, Header, HttpCode, Param, Post, Req, Res, UseGuards} from '@nestjs/common';
import type {Response} from 'express';
import {PanelAdminGuard} from './panel-admin.guard';
import {PANEL_SESSION_COOKIE, PANEL_SESSION_TTL_MS, PanelAuthService, requirePanelPrincipal, type PanelRequest} from './panel-auth.service';
import {PanelLoginBodySchema, PanelOkSchema, PanelSessionIdSchema, PanelSessionsSchema, PanelPasswordLoginSchema, PanelPasswordSettingsSchema, PanelSetPasswordSchema} from './panel-auth.contracts';
import {PanelPasswordService} from './panel-password.service';

@Controller('api/panel/auth')
export class PanelAuthController {
    constructor(private readonly auth: PanelAuthService, private readonly passwords: PanelPasswordService) {}

    @Post('password/login') @HttpCode(200) @Header('Cache-Control', 'no-store')
    async passwordLogin(@Body() body: unknown, @Req() request: PanelRequest, @Res({passthrough: true}) response: Response) {
        this.auth.assertSameOrigin(request);
        const input = PanelPasswordLoginSchema.parse(body);
        const session = await this.auth.passwordLogin(input.username, input.password, request.socket.remoteAddress ?? 'unknown');
        response.cookie(PANEL_SESSION_COOKIE, session.token, {httpOnly: true, secure: this.auth.publicUrl().protocol === 'https:', sameSite: 'strict', path: '/api/panel', maxAge: PANEL_SESSION_TTL_MS});
        return this.auth.sessionView(session.principal);
    }

    @Get('password') @UseGuards(PanelAdminGuard) @Header('Cache-Control', 'no-store')
    async passwordSettings(@Req() request: PanelRequest) { return PanelPasswordSettingsSchema.parse(await this.passwords.settings(requirePanelPrincipal(request))); }

    @Post('password') @HttpCode(200) @UseGuards(PanelAdminGuard) @Header('Cache-Control', 'no-store')
    async setPassword(@Body() body: unknown, @Req() request: PanelRequest) {
        await this.passwords.setOwn(requirePanelPrincipal(request), PanelSetPasswordSchema.parse(body));
        return PanelOkSchema.parse({ok: true});
    }

    @Post('exchange') @HttpCode(200) @Header('Cache-Control', 'no-store')
    async exchange(@Body() body: unknown, @Req() request: PanelRequest, @Res({passthrough: true}) response: Response) {
        this.auth.assertSameOrigin(request);
        const parsed = PanelLoginBodySchema.safeParse(body);
        if (!parsed.success) throw new BadRequestException('Invalid login token.');
        const session = await this.auth.exchange(parsed.data.token);
        response.cookie(PANEL_SESSION_COOKIE, session.token, {httpOnly: true, secure: this.auth.publicUrl().protocol === 'https:', sameSite: 'strict', path: '/api/panel', maxAge: PANEL_SESSION_TTL_MS});
        return this.auth.sessionView(session.principal);
    }

    @Get('session') @UseGuards(PanelAdminGuard) @Header('Cache-Control', 'no-store')
    session(@Req() request: PanelRequest) { return this.auth.sessionView(requirePanelPrincipal(request)); }

    @Post('logout') @HttpCode(200) @UseGuards(PanelAdminGuard)
    async logout(@Req() request: PanelRequest, @Res({passthrough: true}) response: Response) {
        const principal = requirePanelPrincipal(request);
        await this.auth.revoke(principal, principal.sessionId);
        response.clearCookie(PANEL_SESSION_COOKIE, {httpOnly: true, sameSite: 'strict', secure: this.auth.publicUrl().protocol === 'https:', path: '/api/panel'});
        return PanelOkSchema.parse({ok: true});
    }

    @Get('sessions') @UseGuards(PanelAdminGuard) @Header('Cache-Control', 'no-store')
    async sessions(@Req() request: PanelRequest) { return PanelSessionsSchema.parse(await this.auth.listSessions(requirePanelPrincipal(request))); }

    @Delete('sessions/:id') @UseGuards(PanelAdminGuard)
    async revoke(@Param() params: unknown, @Req() request: PanelRequest) {
        const parsed = PanelSessionIdSchema.safeParse(params);
        if (!parsed.success) throw new BadRequestException('Invalid session identifier.');
        await this.auth.revoke(requirePanelPrincipal(request), parsed.data.id);
        return PanelOkSchema.parse({ok: true});
    }
}
