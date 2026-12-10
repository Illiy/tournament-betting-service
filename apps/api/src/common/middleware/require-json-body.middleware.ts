import type { NextFunction, Request, RequestHandler, Response } from 'express';

/** Тип ошибки в том же виде, что у body-parser: его переводит в ответ AllExceptionsFilter. */
export const UNSUPPORTED_BODY_TYPE_ERROR = 'content.type.unsupported';

/**
 * Тело запроса API — только JSON (§26.4): тело другого типа или без Content-Type — 415
 * UNSUPPORTED_MEDIA_TYPE до разбора тела и до маршрута.
 *
 * Это и защита от CSRF через обычную HTML-форму (§23.8, §31.3). Форма с чужого сайта
 * отправляет только application/x-www-form-urlencoded, multipart/form-data или text/plain —
 * без CORS preflight. Запрос с application/json браузер отправит кросс-доменно только после
 * preflight, а его пропускает лишь allowlist CORS_ORIGINS. Так чужая страница не может,
 * например, «войти» браузер жертвы под чужой учётной записью (login CSRF, DEC-072).
 *
 * Запросы без тела (GET, logout и refresh без тела, `Content-Length: 0`) не проверяются.
 */
export function requireJsonBody(): RequestHandler {
  return (request: Request, _response: Response, next: NextFunction): void => {
    if (hasBody(request) && request.is('application/json') === false) {
      next(
        Object.assign(new Error('Request body must be JSON'), {
          status: 415,
          expose: true,
          type: UNSUPPORTED_BODY_TYPE_ERROR,
        }),
      );
      return;
    }
    next();
  };
}

/**
 * Есть ли у запроса тело. Браузеры отправляют POST без тела с `Content-Length: 0` и без
 * Content-Type — такой запрос тела не содержит (type-is считал бы его телом).
 */
function hasBody(request: Request): boolean {
  if (request.headers['transfer-encoding'] !== undefined) {
    return true;
  }
  const length = request.headers['content-length'];
  return length !== undefined && Number(length) > 0;
}
