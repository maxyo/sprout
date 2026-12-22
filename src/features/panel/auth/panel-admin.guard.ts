import {ForbiddenException, CanActivate, ExecutionContext, Injectable} from '@nestjs/common';
import {PanelAuthService, type PanelRequest} from './panel-auth.service';

@Injectable()
export class PanelAdminGuard implements CanActivate {
    constructor(private readonly auth: PanelAuthService) {}
    async canActivate(context: ExecutionContext): Promise<boolean> {
        const request = context.switchToHttp().getRequest<PanelRequest>();
        request.panelPrincipal = await this.auth.authenticate(request);
        return true;
    }
}

@Injectable()
export class PanelGlobalAdminGuard implements CanActivate {
    constructor(private readonly auth: PanelAuthService) {}
    async canActivate(context: ExecutionContext): Promise<boolean> {
        const request = context.switchToHttp().getRequest<PanelRequest>();
        request.panelPrincipal = await this.auth.authenticate(request);
        if (request.panelPrincipal.user.role !== 'admin') throw new ForbiddenException('Administrator access is required.');
        return true;
    }
}
