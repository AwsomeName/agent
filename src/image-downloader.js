const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const https = require('https');
const { resolveAndCheckTarget } = require('./security');

const DOWNLOAD_MAX_SIZE = 10 * 1024 * 1024; // 10MB
const IMAGE_CONTENT_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp',
]);
// Map Content-Type -> file extension so the saved temp file's extension (and thus the
// downstream media_type) matches the actual bytes, instead of trusting the URL path.
const CONTENT_TYPE_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

function downloadImage(url, tempFiles) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); } catch { return reject(new Error('Invalid URL')); }
    if (parsed.protocol !== 'https:') {
      return reject(new Error(parsed.protocol === 'http:' ? 'HTTPS required' : 'Unsupported protocol'));
    }

    const extMatch = parsed.pathname.match(/\.(png|jpg|jpeg|gif|webp|bmp)/i);
    const urlExt = extMatch ? extMatch[1].toLowerCase() : 'png';
    const makePath = (e) => path.join(os.tmpdir(), 'chatcc-' + crypto.randomBytes(8).toString('hex') + '.' + e);
    let writePath = makePath(urlExt);
    tempFiles.add(writePath);

    function fail(err) {
      fs.unlink(writePath, () => {});
      tempFiles.delete(writePath);
      reject(err);
    }

    function doGet(u, redirects) {
      if (redirects <= 0) return fail(new Error('Too many redirects'));
      let p;
      try { p = new URL(u); } catch { return fail(new Error('Invalid redirect URL')); }
      if (p.protocol !== 'https:') return fail(new Error('HTTPS to HTTP downgrade blocked'));
      resolveAndCheckTarget(p.hostname, {
        protocol: 'https:',
        allowTrustedFakeIP: true,
      }).then((target) => {
        const requestOptions = {
          protocol: 'https:',
          hostname: target.viaTrustedFakeIP ? p.hostname : target.address,
          port: p.port || undefined,
          path: `${p.pathname}${p.search}`,
          method: 'GET',
          headers: {
            Host: p.host,
          },
        };
        requestOptions.servername = p.hostname;
        requestOptions.rejectUnauthorized = true;
        const req = https.get(requestOptions, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            let redirectURL;
            try { redirectURL = new URL(res.headers.location, u).toString(); }
            catch { return fail(new Error('Invalid redirect URL')); }
            doGet(redirectURL, redirects - 1);
            return;
          }
          if (res.statusCode !== 200) {
            res.resume(); // drain response body to free socket
            return fail(new Error('HTTP ' + res.statusCode));
          }

          const contentType = (res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
          if (!IMAGE_CONTENT_TYPES.has(contentType)) {
            return fail(new Error('Invalid content type: ' + contentType));
          }

          // Realign the temp file extension to the real Content-Type: COS / IM image
          // URLs are often bare UUIDs with no extension, so the URL-derived ext (which
          // defaults to 'png') is unreliable. The file extension drives the media_type
          // we later declare to Claude, so it must match the actual bytes.
          const realExt = CONTENT_TYPE_EXT[contentType] || urlExt;
          if (realExt !== urlExt) {
            console.log(`[Image] Realign ext: url=${urlExt} -> ${realExt} (content-type=${contentType})`);
            tempFiles.delete(writePath);
            fs.unlink(writePath, () => {});
            writePath = makePath(realExt);
            tempFiles.add(writePath);
          } else {
            console.log(`[Image] ext=${realExt} (content-type=${contentType})`);
          }

          const contentLength = parseInt(res.headers['content-length'], 10);
          if (contentLength && contentLength > DOWNLOAD_MAX_SIZE) return fail(new Error('File too large'));

          let downloaded = 0;
          const file = fs.createWriteStream(writePath);
          file.on('error', fail);
          res.on('data', (chunk) => {
            downloaded += chunk.length;
            if (downloaded > DOWNLOAD_MAX_SIZE) {
              res.destroy();
              file.destroy();
              return fail(new Error('File too large'));
            }
          });
          res.pipe(file);
          file.on('finish', () => {
            file.close();
            console.log(`[Image] Downloaded ${downloaded} bytes -> ${path.basename(writePath)}`);
            resolve(writePath);
          });
        });
        req.setTimeout?.(20000, () => req.destroy(new Error('Download timeout')));
        req.on('error', fail);
      }).catch(fail);
    }
    doGet(url, 5);
  });
}

module.exports = { downloadImage, DOWNLOAD_MAX_SIZE, IMAGE_CONTENT_TYPES };
