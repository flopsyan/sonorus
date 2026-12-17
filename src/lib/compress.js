import zlib from 'node:zlib';

// The nginx in front gzips HTML only. A list of 12,000 songs is 6.8 MB of JSON and 0.6 MB
// gzipped, and the phone fetched it raw on every visit (2026-12-17).
const MIN_CHARS = 8 * 1024;

/** Gzips a large JSON answer off the event loop, for clients that accept it. */
export function gzipJson(req, res, next) {
  const send = res.send;
  res.send = function (body) {
    if (
      typeof body !== 'string' ||
      body.length < MIN_CHARS ||
      !String(res.get('Content-Type') || '').startsWith('application/json') ||
      res.get('Content-Encoding') ||
      !req.acceptsEncodings('gzip')
    ) {
      return send.call(this, body);
    }
    zlib.gzip(body, { level: 6 }, (err, packed) => {
      if (err) return send.call(this, body);
      res.set('Content-Encoding', 'gzip');
      res.vary('Accept-Encoding');
      send.call(this, packed);
    });
    return this;
  };
  next();
}
