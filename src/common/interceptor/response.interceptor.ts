
import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';

import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { PrismaService } from 'src/prisma/prisma.service';

@Injectable()
export class ResponseInterceptor implements NestInterceptor {
  constructor(private readonly prisma: PrismaService) { }

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {

    const httpContext = context.switchToHttp();
    const controller = context.getClass().name;
    const request = httpContext.getRequest();
    request.controllerName = controller;

    

    return next.handle().pipe(
      map(async (data) => {
        const message = data?.message || 'Operation successful';
        if (data?.customMessage) {
          delete data.message;
        }

      

        return {
          success: true,
          // message,
          ...data,
        };
      }),
    );
  }
}