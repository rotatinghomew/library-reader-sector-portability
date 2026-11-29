import {createServer} from 'node:http';
import {parseJson} from './util.mjs';

// 统一的 JSON HTTP 小框架，方便 broker、idp、阅读应用共用同一套错误语义。
export function createJsonServer(handler) {
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local.invalid');
    const send = (status, body, headers = {}) => {
      res.writeHead(status, {'content-type': 'application/json; charset=utf-8', ...headers});
      res.end(JSON.stringify(body));
    };
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      req.body = chunks.length ? parseJson(Buffer.concat(chunks).toString('utf8'), undefined) : {};
      if (chunks.length && req.body === undefined) return send(400, {error: 'invalid_json'});
      await handler({req, res, url, send});
    } catch (error) {
      if (error?.status) return send(error.status, {error: error.code, message: error.message});
      send(500, {error: 'internal_error', message: error.message});
    }
  });
}

export function httpError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

export async function call(base, method, path, {token, body, headers = {}} = {}) {
  const response = await fetch(new URL(path, base), {
    method,
    headers: {
      ...headers,
      'content-type': 'application/json',
      ...(token && !headers.authorization ? {authorization: `Bearer ${token}`} : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) : {};
  if (!response.ok) {
    const error = new Error(data.message || `HTTP ${response.status}`);
    error.status = response.status;
    error.code = data.error;
    error.data = data;
    throw error;
  }
  return data;
}

export function listen(server, port) {
  return new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
}
