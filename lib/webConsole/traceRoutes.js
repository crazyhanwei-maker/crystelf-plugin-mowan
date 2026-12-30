import { createRouteUtils } from './routeUtils.js';

function readObjectBody(parseRequestBody) {
  return async function readOptionalObjectBody(req) {
    let body;
    try {
      body = await parseRequestBody(req);
    } catch (error) {
      if (Number(error?.statusCode) >= 400) throw error;
      const bad = new Error('请求体不是合法 JSON');
      bad.statusCode = 400;
      bad.code = 'TRACE_REQUEST_BODY_INVALID';
      throw bad;
    }
    return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  };
}

export function createTraceRoutes(options = {}) {
  const {
    buildAiTraceListPayload,
    buildAiTraceDetailPayload,
    clearAiTracesPayload,
    parseRequestBody,
    sendJson,
    recordWebConsoleOperation,
  } = options;
  const { rejectReadOnly, sendRouteError } = createRouteUtils(options);
  const readOptionalObjectBody = readObjectBody(parseRequestBody);

  async function handle(req, res, url) {
    if (url.pathname === '/api/trace-center' && req.method === 'GET') {
      try {
        sendJson(res, await buildAiTraceListPayload({
          query: url.searchParams.get('query') || url.searchParams.get('q') || '',
          status: url.searchParams.get('status') || '',
          source: url.searchParams.get('source') || '',
          sessionId: url.searchParams.get('sessionId') || '',
          limit: url.searchParams.get('limit') || '',
          offset: url.searchParams.get('offset') || '',
        }));
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }

    if (url.pathname === '/api/trace-center/detail' && req.method === 'GET') {
      try {
        sendJson(res, await buildAiTraceDetailPayload(url.searchParams.get('id') || ''));
      } catch (error) {
        sendRouteError(res, error, 404);
      }
      return true;
    }

    if (url.pathname === '/api/trace-center/clear' && req.method === 'POST') {
      if (rejectReadOnly(req, res)) return true;
      try {
        const body = await readOptionalObjectBody(req);
        const result = await clearAiTracesPayload(body);
        if (typeof recordWebConsoleOperation === 'function') {
          recordWebConsoleOperation({
            action: 'trace_center_clear',
            method: 'POST',
            path: '/api/trace-center/clear',
            statusCode: 200,
            clientIp: String(req?.socket?.remoteAddress || '').trim(),
            userAgent: String(req?.headers?.['user-agent'] || '').trim(),
            details: { cleared: true },
          });
        }
        sendJson(res, result);
      } catch (error) {
        sendRouteError(res, error, 500);
      }
      return true;
    }

    return false;
  }

  return { handle };
}
