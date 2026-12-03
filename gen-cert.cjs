// Генерация самоподписанного сертификата (вызывается при первом запуске).
const fs = require('fs');
const os = require('os');
const path = require('path');
const selfsigned = require('selfsigned');

(async () => {
  // Не пересоздаём сертификат — иначе телефон потеряет ему доверие.
  if (fs.existsSync(path.join(__dirname, 'cert.pem')) &&
      fs.existsSync(path.join(__dirname, 'key.pem'))) return;
  const ips = Object.values(os.networkInterfaces()).flat()
    .filter(ni => ni.family === 'IPv4' && !ni.internal)
    .map(ni => ({ type: 7, ip: ni.address }));
  const pems = await selfsigned.generate(
    [{ name: 'commonName', value: 'localhost' }],
    {
      days: 3650,
      algorithm: 'sha256',
      keySize: 2048,
      extensions: [
        { name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }, ...ips] },
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      ],
    }
  );
  fs.writeFileSync(path.join(__dirname, 'cert.pem'), pems.cert);
  fs.writeFileSync(path.join(__dirname, 'key.pem'), pems.private);
  console.log('Сертификат создан (cert.pem / key.pem)');
})().catch(e => { console.error(e); process.exit(1); });
