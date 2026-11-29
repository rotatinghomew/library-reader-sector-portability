import {call} from '../src/lib/http.mjs';

// 测试与演示脚本共用的“读者操作”助手：所有调用都经过应用自身的后端，
// 模拟读者在已登录的新旧两边分别操作，而不是直接戳中介内部接口。
export function appClient(base, token = null, secret = null) {
  const baseHeaders = {
    ...(token ? {authorization: `Bearer ${token}`} : {}),
    ...(secret ? {'X-Client-Secret': secret} : {}),
  };
  return {
    get(path) {
      return call(base, 'GET', path, {token, headers: baseHeaders});
    },
    post(path, body, extra = {}) {
      return call(base, 'POST', path, {token, body, headers: {...baseHeaders, ...extra}});
    },
    del(path) {
      return call(base, 'DELETE', path, {token, headers: baseHeaders});
    },
  };
}

export async function login(app, base, resident, secret) {
  const data = await call(base, 'POST', '/api/login', {body: {resident}});
  return {
    token: data.access_token,
    readerId: data.reader_id,
    sector: data.sector,
    client: appClient(base, data.access_token, secret),
    raw: data,
  };
}

export async function expectFail(promise, code) {
  let error;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  if (!error) throw new Error('预期失败但请求成功了');
  if (code && error.code !== code) {
    throw new Error(`预期错误码 ${code}，实际 ${error.code}：${error.message}`);
  }
  return error;
}
