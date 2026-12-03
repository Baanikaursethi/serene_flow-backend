import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';

/**
 * RequestLoggingInterceptor — writes one structured log line per request:
 *   [Req] METHOD /path → status (Xms)
 *
 * On error responses (status >= 500) it logs the status and latency as
 * error-level so Cloud Logging alerting can catch 5xx spikes.
 * No user-identifying data (email, uid, token) is logged — only the path.
 */
@Injectable()
export class RequestLoggingInterceptor implements NestInterceptor {
  private readonly logger = new Logger('HTTP');

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const request = context.switchToHttp().getRequest();
    const response = context.switchToHttp().getResponse();
    const { method, originalUrl } = request;
    const start = Date.now();

    return next.handle().pipe(
      tap({
        next: () => {
          // Success path — log after the handler runs
          const latency = Date.now() - start;
          const status = response.statusCode || 200;
          this.logger.log(`${method} ${originalUrl} → ${status} (${latency}ms)`);
        },
        error: (err) => {
          const latency = Date.now() - start;
          const status = err?.status || 500;
          const msg = `${method} ${originalUrl} → ${status} (${latency}ms)`;
          if (status >= 500) {
            this.logger.error(msg);
          } else {
            this.logger.warn(msg);
          }
        },
      }),
    );
  }
}
