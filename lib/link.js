'use strict';

const dns = require('dns');
const https = require('https');
const { startTunnel } = require('./tunnel');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Consulta DNS publico em vez do DNS do sistema: perguntar cedo demais ao
// roteador/provedor faz ele guardar o "nao existe", e o link continuaria dando
// erro para quem usa o mesmo provedor mesmo depois de ativado.
const publicDns = new dns.promises.Resolver({ timeout: 3000, tries: 1 });
publicDns.setServers(['1.1.1.1', '8.8.8.8']);

async function resolvePublic(host) {
  try {
    return (await publicDns.resolve4(host))[0] || null;
  } catch (err) {
    if (err.code === 'ENOTFOUND' || err.code === 'ENODATA') return null;
    // Rede que bloqueia DNS externo: resta o DNS do sistema.
    try { return (await dns.promises.lookup(host, { family: 4 })).address; } catch { return null; }
  }
}

function probe(url, address) {
  return new Promise((resolve) => {
    const req = https.get(url, {
      agent: false,
      timeout: 8000,
      headers: { 'User-Agent': 'share-screen', 'bypass-tunnel-reminder': '1' },
      lookup: (_host, options, cb) => (options.all
        ? cb(null, [{ address, family: 4 }])
        : cb(null, address, 4)),
    }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

async function isReachable(url) {
  const address = await resolvePublic(new URL(url).hostname);
  return address ? probe(url, address) : false;
}

/**
 * Mantem um link publico no ar: abre o tunel, espera o endereco funcionar de
 * verdade, vigia, e abre outro se o tunel morrer.
 * onChange recebe { status, url, provider }, com status
 * 'opening' | 'waiting' | 'ready' | 'down' | 'failed'.
 */
function keepLink({ port, provider, path, log, onChange, start = startTunnel, check = isReachable,
  pollMs = 3000, watchMs = 20000, retryMs = 15000, deadAfter = 15 }) {
  let tunnel = null;
  let stopped = false;

  (async () => {
    while (!stopped) {
      onChange({ status: 'opening', url: null });
      try {
        tunnel = await start(port, provider, log);
      } catch (err) {
        if (stopped) return;
        log(`nao consegui abrir o tunel: ${err.message}`);
        onChange({ status: 'failed', url: null });
        await sleep(retryMs);
        continue;
      }
      if (stopped) { tunnel.stop(); return; }

      const current = tunnel;
      let alive = true;
      current.closed.then(() => { alive = false; });
      const info = { url: current.url, provider: current.provider };
      let ready = false;
      let misses = 0;
      onChange({ status: 'waiting', ...info });

      while (alive && !stopped) {
        const ok = await check(`${current.url}${path}`);
        if (!alive || stopped) break;
        if (ok) {
          misses = 0;
          if (!ready) { ready = true; onChange({ status: 'ready', ...info }); }
        } else if (ready || misses) {
          misses += 1;
          if (misses === 3) { ready = false; onChange({ status: 'down', ...info }); }
          // Fora do ar ha minutos: este endereco nao volta mais, pega outro.
          if (misses >= deadAfter) { log('o link nao voltou; abrindo outro'); break; }
        }
        await Promise.race([sleep(ready && !misses ? watchMs : pollMs), current.closed]);
      }

      if (stopped) return;
      if (!alive) log('o tunel caiu; abrindo outro (o link vai mudar)');
      current.stop();
      await sleep(Math.min(2000, retryMs));
    }
  })();

  return { stop() { stopped = true; if (tunnel) tunnel.stop(); } };
}

module.exports = { keepLink, isReachable };
