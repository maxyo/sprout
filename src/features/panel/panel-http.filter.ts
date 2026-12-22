import {ArgumentsHost, Catch, HttpException, Injectable, type NestMiddleware} from '@nestjs/common';
import {BaseExceptionFilter, HttpAdapterHost} from '@nestjs/core';
import type {NextFunction, Request, Response} from 'express';
import {z} from 'zod';

@Injectable()
export class PanelResponseHeadersMiddleware implements NestMiddleware {
    use(_request: Request, response: Response, next: NextFunction): void {
        response.setHeader('Cache-Control', 'no-store');
        response.setHeader('X-Content-Type-Options', 'nosniff');
        next();
    }
}

@Catch()
export class PanelHttpExceptionFilter extends BaseExceptionFilter {
    constructor(adapter: HttpAdapterHost) {super(adapter.httpAdapter);}

    override catch(exception: unknown, host: ArgumentsHost): void {
        const request = host.switchToHttp().getRequest<Request>();
        if (!request.path.startsWith('/api/panel/')) {super.catch(exception, host); return;}
        const response = host.switchToHttp().getResponse<Response>();
        if (response.headersSent) return;
        const status = exception instanceof z.ZodError ? 400 : exception instanceof HttpException ? exception.getStatus() : 500;
        const payload: unknown = exception instanceof HttpException ? exception.getResponse() : null;
        const parsed = z.object({message: z.union([z.string(), z.array(z.string())]), code: z.string().optional(), fields: z.array(z.object({path: z.string(), message: z.string()})).optional()}).safeParse(payload);
        const message = exception instanceof z.ZodError ? 'Проверьте поля запроса.' : parsed.success ? (typeof parsed.data.message === 'string' ? parsed.data.message : parsed.data.message.join('; ')) : status === 500 ? 'Внутренняя ошибка сервиса.' : typeof payload === 'string' ? payload : 'Запрос отклонён.';
        response.setHeader('Cache-Control', 'no-store');
        response.status(status).json({code: parsed.success && parsed.data.code ? parsed.data.code : `PANEL_HTTP_${status}`, message,
            ...(parsed.success && parsed.data.fields ? {fields: parsed.data.fields} : {}),
            ...(exception instanceof z.ZodError ? {fields: exception.issues.map(issue => ({path: issue.path.map(String).join('.'), message: issue.message}))} : {}),
        });
    }
}
