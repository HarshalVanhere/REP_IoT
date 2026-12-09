import http from 'http';
import https from 'https';

// Shared by the gateway sync paths. Timeout destroys the socket so a stalled
// upstream cannot prevent later retry attempts.
export function syncHttpRequest(urlStr, options = {}, postData, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    try {
      const url = new URL(urlStr);
      const client = url.protocol === 'https:' ? https : http;
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Unsupported sync protocol');
      let deadline;
      const req = client.request({ hostname: url.hostname, port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search, method: options.method || 'GET',
        headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } }, (res) => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('error', err => { clearTimeout(deadline); reject(err); });
        res.on('end', () => {
          clearTimeout(deadline);
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode, text: () => Promise.resolve(data), json: () => JSON.parse(data) });
        });
      });
      // A wall-clock deadline also covers a peer that trickles bytes forever.
      deadline = setTimeout(() => req.destroy(new Error('Sync request timed out')), timeoutMs);
      req.on('error', err => { clearTimeout(deadline); reject(err); });
      if (postData) req.write(typeof postData === 'string' ? postData : JSON.stringify(postData));
      req.end();
    } catch (err) { reject(err); }
  });
}
