export function parseAudioRange(rangeHeader, byteLength) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader ?? '');
  if (!match || (!match[1] && !match[2])) return null;

  const length = BigInt(byteLength);
  const suffix = !match[1];
  const first = match[1] ? BigInt(match[1]) : 0n;
  const last = match[2] ? BigInt(match[2]) : length - 1n;
  if (!length || (suffix && last === 0n) || first >= length || (!suffix && last < first)) {
    return { status: 416 };
  }

  const start = suffix && last < length ? length - last : first;
  const end = suffix || last >= length ? length - 1n : last;
  return { status: 206, start: Number(start), end: Number(end) };
}

export function cachedAudio(request, response, blob) {
  const headers = new Headers(response.headers);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Content-Length', String(blob.size));

  const ifRange = request.headers.get('If-Range');
  const range = !ifRange || ifRange === headers.get('ETag')
    ? parseAudioRange(request.headers.get('Range'), blob.size)
    : null;
  const head = request.method === 'HEAD';
  if (!range) return new Response(head ? null : blob, { headers });

  if (range.status === 416) {
    headers.set('Content-Range', `bytes */${blob.size}`);
    headers.set('Content-Length', '0');
    return new Response(null, { status: 416, headers });
  }

  const { start, end } = range;
  headers.set('Content-Range', `bytes ${start}-${end}/${blob.size}`);
  headers.set('Content-Length', String(end - start + 1));
  return new Response(head ? null : blob.slice(start, end + 1), { status: 206, headers });
}
