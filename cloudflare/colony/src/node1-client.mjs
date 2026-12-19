// Signed HTTP client for node1 colony service from the Cloudflare Worker.
import { ColonyError, randomNonce } from '../../../colony/protocol.mjs';

export function createNode1Client({ base, fetchFn = fetch, now = Date.now, timeoutMs = 3000 } = {}) {
  const root = String(base || '').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(root)) throw new ColonyError('node1_base_invalid', 500);

  async function postSigned({ path, payload, nodeId, sign, enrollToken = null, extraHeaders = {} }) {
    const ts = Math.floor(now() / 1000);
    const nonce = randomNonce();
    const full = { ...payload, ts, nonce };
    const body = JSON.stringify(full);
    let signature;
    try {
      signature = await sign({ method: 'POST', path, body, ts, nonce });
    } catch {
      throw new ColonyError('node_sign_failed', 500);
    }
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json',
      'x-colony-node': nodeId,
      'x-colony-ts': String(ts),
      'x-colony-nonce': nonce,
      'x-colony-sig': signature,
      ...extraHeaders,
    };
    if (enrollToken) headers['x-colony-enroll'] = enrollToken;
    let response;
    try {
      response = await fetchFn(`${root}${path}`, {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ColonyError('node1_unavailable', 502);
    }
    let json = null;
    try { json = await response.json(); } catch { json = null; }
    if (!response.ok || !json || json.ok !== true) {
      const code = json && typeof json.error === 'string' ? json.error : `node1_http_${response.status}`;
      const status = response.status >= 500 ? 502 : response.status || 502;
      throw new ColonyError(code, status, { upstreamStatus: response.status });
    }
    return json;
  }

  return { postSigned, base: root };
}
