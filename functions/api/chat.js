const UPSTREAM_TIMEOUT_MS = 60000;

function readEnv(cfEnv) {
  const procEnv = typeof process !== 'undefined' && process && process.env ? process.env : {};
  const src = cfEnv && typeof cfEnv === 'object' ? cfEnv : {};
  const pick = (key) => String(src[key] || '').trim() || String(procEnv[key] || '').trim();
  return {
    apiKey: pick('AGNES_API_KEY'),
    baseUrl: pick('AGNES_BASE_URL'),
    model: pick('AGNES_MODEL'),
  };
}

function isAllowedOrigin(originHeader, requestUrl) {
  if (!originHeader) return true;
  let originUrl;
  try {
    originUrl = new URL(originHeader);
  } catch {
    return false;
  }

  const originHost = originUrl.hostname.toLowerCase();
  const selfHost = requestUrl.hostname.toLowerCase();

  if (originHost === 'localhost' || originHost === '127.0.0.1') {
    return originUrl.origin === requestUrl.origin;
  }

  if (originUrl.protocol !== 'https:') {
    return false;
  }

  const isAweiblog = originHost === 'aweiblog.asia' || originHost.endsWith('.aweiblog.asia');
  const isOwnProjectPages =
    originHost === 'tcm-consult-formal.pages.dev' ||
    originHost.endsWith('.tcm-consult-formal.pages.dev');
  const isSameHostPages =
    originHost === selfHost && originHost.endsWith('.pages.dev');

  return isAweiblog || isOwnProjectPages || isSameHostPages;
}

function buildCorsHeaders(originHeader) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  if (originHeader) {
    headers['Access-Control-Allow-Origin'] = originHeader;
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
    headers['Vary'] = 'Origin';
  }
  return headers;
}

function jsonResponse(payload, status, originHeader, extraHeaders) {
  const headers = Object.assign(buildCorsHeaders(originHeader), extraHeaders || {});
  return new Response(JSON.stringify(payload), { status, headers });
}

function normalizeBaseUrl(rawUrl) {
  return String(rawUrl || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '');
}

function isValidHttpUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function classifyUpstreamFailure(status, rawText, parsedJson) {
  const errObj = parsedJson && typeof parsedJson.error === 'object' ? parsedJson.error : null;
  const errCodeInBody = errObj ? errObj.code : parsedJson && parsedJson.code;
  const errTypeInBody = errObj ? errObj.type : '';
  const errMsgInBody = errObj ? errObj.message : parsedJson && parsedJson.message;
  const textCheck = [rawText, errCodeInBody, errTypeInBody, errMsgInBody]
    .filter((v) => v !== undefined && v !== null)
    .map(String)
    .join(' ');

  if (
    status === 429 ||
    status === 1015 ||
    errCodeInBody === 429 ||
    errCodeInBody === 1015 ||
    String(errCodeInBody) === '1015' ||
    /\berror code:\s*1015\b|\b1015\b|rate_limit|too many requests/i.test(textCheck)
  ) {
    return {
      httpStatus: 429,
      code: 'RATE_LIMIT',
      message: 'AI 服务正在限流，请稍后重试或进入演示模式',
    };
  }

  if (
    status === 401 ||
    status === 403 ||
    errCodeInBody === 401 ||
    errCodeInBody === 403 ||
    /invalid_api_key|unauthorized|authentication_error/i.test(String(errCodeInBody || errTypeInBody || ''))
  ) {
    return {
      httpStatus: status === 403 ? 403 : 401,
      code: 'BAD_KEY',
      message: 'API Key 无效，请在设置中更新',
    };
  }

  if (status >= 500 && status < 600) {
    return {
      httpStatus: 502,
      code: 'SERVER',
      message: 'AI 服务暂时开小差了',
    };
  }

  return {
    httpStatus: status >= 400 && status < 500 ? status : 502,
    code: 'UPSTREAM_ERROR',
    message: 'AI 服务请求异常，请检查模型配置或稍后重试',
  };
}

export async function onRequest(context) {
  const { request } = context;
  const requestUrl = new URL(request.url);
  const originHeader = request.headers.get('Origin') || '';

  if (!isAllowedOrigin(originHeader, requestUrl)) {
    return new Response(
      JSON.stringify({ ok: false, code: 'FORBIDDEN', message: '拒绝跨站访问' }),
      {
        status: 403,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      }
    );
  }

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: buildCorsHeaders(originHeader),
    });
  }

  if (request.method !== 'POST') {
    return jsonResponse(
      { ok: false, code: 'METHOD_NOT_ALLOWED', message: '仅支持 POST 请求' },
      405,
      originHeader,
      { Allow: 'POST, OPTIONS' }
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(
      { ok: false, code: 'BAD_REQUEST', message: '请求体必须为有效 JSON' },
      400,
      originHeader
    );
  }

  const messages = body && Array.isArray(body.messages) ? body.messages : null;
  if (!messages || messages.length === 0) {
    return jsonResponse(
      { ok: false, code: 'BAD_REQUEST', message: '缺少有效的对话消息（messages）' },
      400,
      originHeader
    );
  }

  const cleanUserKey = typeof body.userKey === 'string' ? body.userKey.trim() : '';
  const cleanUserBase = typeof body.userBase === 'string' ? body.userBase.trim() : '';
  const cleanUserModel = typeof body.userModel === 'string' ? body.userModel.trim() : '';

  const env = readEnv(context.env);

  let targetKey;
  let targetBase;
  let targetModel;

  if (cleanUserKey) {
    targetKey = cleanUserKey;
    targetBase = normalizeBaseUrl(cleanUserBase || env.baseUrl);
    targetModel = cleanUserModel || env.model;
  } else {
    if (!env.apiKey) {
      return jsonResponse(
        {
          ok: false,
          code: 'NO_KEY',
          message: '后端未配置 Key，请等待管理员配置或使用演示模式',
        },
        503,
        originHeader
      );
    }
    targetKey = env.apiKey;
    targetBase = normalizeBaseUrl(env.baseUrl);
    targetModel = env.model;
  }

  if (!targetBase || !isValidHttpUrl(targetBase)) {
    return jsonResponse(
      {
        ok: false,
        code: cleanUserKey ? 'BAD_REQUEST' : 'SERVER',
        message: cleanUserKey ? 'API 接口地址格式无效，请在设置中检查' : 'AI 服务地址未正确配置',
      },
      cleanUserKey ? 400 : 503,
      originHeader
    );
  }

  if (!targetModel) {
    return jsonResponse(
      {
        ok: false,
        code: cleanUserKey ? 'BAD_REQUEST' : 'SERVER',
        message: cleanUserKey ? '请在设置中填写模型名称或留空使用默认模型' : 'AI 模型未正确配置',
      },
      cleanUserKey ? 400 : 503,
      originHeader
    );
  }

  const upstreamPayload = {
    model: targetModel,
    messages,
    stream: false,
  };
  if (typeof body.temperature === 'number' && Number.isFinite(body.temperature)) {
    upstreamPayload.temperature = body.temperature;
  }
  if (typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens) && body.max_tokens > 0) {
    upstreamPayload.max_tokens = body.max_tokens;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    const upstreamResp = await fetch(`${targetBase}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${targetKey}`,
      },
      body: JSON.stringify(upstreamPayload),
      signal: controller.signal,
    });

    const rawText = await upstreamResp.text();
    let parsedJson = null;
    try {
      parsedJson = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsedJson = null;
    }

    if (!upstreamResp.ok) {
      const classified = classifyUpstreamFailure(upstreamResp.status, rawText, parsedJson);
      return jsonResponse(
        { ok: false, code: classified.code, message: classified.message },
        classified.httpStatus,
        originHeader
      );
    }

    if (!parsedJson || typeof parsedJson !== 'object') {
      return jsonResponse(
        { ok: false, code: 'SERVER', message: 'AI 服务暂时开小差了' },
        502,
        originHeader
      );
    }

    if (parsedJson.error && !parsedJson.choices) {
      const classified = classifyUpstreamFailure(upstreamResp.status, rawText, parsedJson);
      return jsonResponse(
        { ok: false, code: classified.code, message: classified.message },
        classified.httpStatus,
        originHeader
      );
    }

    return jsonResponse({ ok: true, data: parsedJson }, 200, originHeader);
  } catch (err) {
    if ((err && err.name === 'AbortError') || controller.signal.aborted) {
      return jsonResponse(
        { ok: false, code: 'TIMEOUT', message: '生成超时了，AI 思考太久' },
        504,
        originHeader
      );
    }
    return jsonResponse(
      { ok: false, code: 'NETWORK', message: '网络连接异常，暂时无法连接 AI 服务' },
      502,
      originHeader
    );
  } finally {
    clearTimeout(timer);
  }
}
