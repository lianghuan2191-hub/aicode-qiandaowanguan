'use strict';

const { createDav, validateBackup } = require('./dav');

function backupHandlers(hostCall, exportBackup, encryptBackup, parseBackup) {
  const dav = createDav(hostCall, (...args) => globalThis.fetch(...args));
  return {
    'ui.davStatus': dav.status,
    'ui.davSave': dav.save,
    'ui.davClear': dav.clear,
    'ui.davTest': dav.test,
    'ui.upload': async params => {
      if (!(params.passphrase?.length >= 8)) throw new Error('加密备份口令至少 8 个字符');
      const data = await exportBackup(params);
      const text = params.includeCredentials === true ? data : JSON.stringify({
        format:'checkin-gateway-encrypted', version:1, payload:encryptBackup(data, params.passphrase)
      });
      return dav.upload(text);
    },
    'ui.download': async params => {
      const text = await dav.download();
      try {
        validateBackup(text);
        parseBackup({text, passphrase: params.passphrase});
      } catch { throw new Error('口令错误或远端备份损坏'); }
      return text;
    }
  };
}

module.exports = { backupHandlers };
