/* Pagina do espectador: tenta WebRTC direto e, se a conexao nao fechar,
   cai para o fluxo repassado pelo servidor (WebSocket + Media Source). */
'use strict';

(() => {
  const { el, ICE } = SS;

  const stage = el('stage');
  const video = el('video');
  const phTitle = el('phTitle');
  const phText = el('phText');
  const btnSound = el('btnSound');
  const btnFull = el('btnFull');
  const btnRelay = el('btnRelay');
  const countPill = el('countPill');
  const modePill = el('modePill');
  const nick = el('nick');
  const btnNick = el('btnNick');

  const P2P_TIMEOUT = 8000;    // sem imagem depois disso, tenta o modo relay
  const RELAY_TIMEOUT = 8000;  // sem imagem no relay, pede um fluxo novo

  let pc = null;
  let signalChain = Promise.resolve(); // aplica os sinais em ordem
  let pendingCandidates = [];          // candidatos chegados antes da oferta
  let relayOn = false;
  let hostOnline = false;
  let gotMedia = false;
  let p2pTimer = null;
  let relayTimer = null;
  let lastRelayRestart = 0;
  let relayRestartGap = 5000;
  let relayEnd = 0;            // ate onde o video do relay ja chegou...
  let relayEndAt = 0;          // ...e quando isso avancou pela ultima vez

  // Estado do modo relay (Media Source Extensions).
  let mediaSource = null;
  let sourceBuffer = null;
  let queue = [];

  const savedNick = localStorage.getItem('ss-nick') || '';
  nick.value = savedNick;

  // ------------------------------------------------------------- sinalizacao
  const conn = SS.connect({
    name: savedNick,
    onJson: handleMessage,
    onBinary: onChunk,
    onOpen: () => {
      SS.setStatus('conectando…');
      // Reconectou: o servidor nos ve como alguem novo, entao e preciso pedir
      // o relay de novo para quem estava nesse modo.
      if (relayOn) conn.send({ t: 'relay-on' });
    },
    onClose: (ev) => {
      if (ev.code === 4008) {
        SS.setStatus('removido pelo host', 'bad');
        setPlaceholder('Você foi removido', 'O host encerrou seu acesso a esta sessão.');
      } else if (ev.code === 4003) {
        SS.setStatus('link inválido', 'bad');
        setPlaceholder('Link inválido', 'Peça um link novo para quem está transmitindo.');
      } else {
        SS.setStatus('reconectando…', 'warn');
      }
    },
  });

  const chat = SS.setupChat({ conn, me: savedNick || 'Você' });

  function handleMessage(msg) {
    switch (msg.t) {
      case 'joined':
        hostOnline = msg.hostOnline;
        SS.setStatus(hostOnline ? 'aguardando a transmissão' : 'aguardando o host');
        break;
      case 'host-online':
        hostOnline = true;
        SS.setStatus('aguardando a transmissão');
        setPlaceholder('Aguardando a transmissão…', 'O host está online.');
        break;
      case 'host-offline':
        hostOnline = false;
        teardownMedia();
        SS.setStatus('host offline', 'warn');
        setPlaceholder('O host saiu', 'A página reconecta sozinha assim que ele voltar.');
        break;
      case 'host-idle':
        teardownMedia();
        SS.setStatus('transmissão pausada', 'warn');
        setPlaceholder('Transmissão encerrada', 'O host parou de compartilhar a tela.');
        break;
      case 'signal':
        onSignal(msg.data);
        break;
      case 'relay-start':
        startRelayPlayback(msg.mime);
        break;
      case 'count':
        countPill.textContent = `${msg.n} assistindo`;
        break;
      case 'chat':
        chat.line(msg.name, msg.text);
        break;
      default:
        break;
    }
  }

  function setPlaceholder(title, text) {
    phTitle.textContent = title;
    phText.textContent = text;
  }

  // So conta como "assistindo" quando um quadro de verdade chegou. O evento
  // `track` do WebRTC dispara antes de a conexao fechar: confiar nele deixava a
  // tela preta e ainda cancelava a queda para o modo relay.
  function onFrame() {
    if (gotMedia || !video.videoWidth || (!pc && !relayOn)) return;
    setMode(relayOn ? 'relay' : 'direto');
    showVideo();
  }
  ['loadeddata', 'resize', 'playing'].forEach((ev) => video.addEventListener(ev, onFrame));

  function showVideo() {
    gotMedia = true;
    stage.classList.add('has-video');
    SS.setLive(true);
    SS.setStatus('assistindo', 'ok');
    clearTimeout(p2pTimer);
    clearTimeout(relayTimer);
    video.play().catch(() => { /* autoplay bloqueado; o botao de som resolve */ });
  }

  function teardownMedia() {
    gotMedia = false;
    clearTimeout(p2pTimer);
    stage.classList.remove('has-video');
    SS.setLive(false);
    closePc();
    stopRelayPlayback();
  }

  // -------------------------------------------------------------- WebRTC P2P
  function ensurePc() {
    if (pc) return pc;
    pc = new RTCPeerConnection(ICE);

    pc.ontrack = (ev) => {
      if (video.srcObject !== ev.streams[0]) {
        video.srcObject = ev.streams[0];
        video.removeAttribute('src');
      }
      video.play().catch(() => { /* autoplay bloqueado */ });
    };
    pc.onicecandidate = (ev) => {
      if (ev.candidate) conn.send({ t: 'signal', data: { candidate: ev.candidate } });
    };
    pc.onconnectionstatechange = () => {
      if (!pc) return;
      if (pc.connectionState === 'failed') {
        if (!relayOn) enableRelay(true);
      }
    };
    return pc;
  }

  function onSignal(data) {
    signalChain = signalChain.then(async () => {
      // Em modo relay o P2P esta desligado: uma oferta atrasada nao pode
      // reabrir uma conexao que o host ja descartou.
      if (relayOn) return;
      try {
        if (data.sdp && data.sdp.type === 'offer') {
          // Oferta nova em cima de uma sessao ja negociada = o host recomecou
          // a transmitir; a conexao antiga nao serve mais.
          if (pc && pc.currentRemoteDescription) {
            // Os candidatos ja guardados sao desta oferta nova: preserva.
            const guardados = pendingCandidates.splice(0);
            closePc();
            pendingCandidates = guardados;
          }
          // Daqui em diante ha uma transmissao de verdade para esperar.
          gotMedia = false;
          stage.classList.remove('has-video');
          SS.setStatus('conectando…');
          setPlaceholder('Conectando…', 'Recebendo a tela do host.');
          armP2PTimeout();
          const conexao = ensurePc();
          await conexao.setRemoteDescription(data.sdp);
          const answer = await conexao.createAnswer();
          await conexao.setLocalDescription(answer);
          conn.send({ t: 'signal', data: { sdp: conexao.localDescription } });
          await flushCandidates();
        } else if (data.sdp && pc) {
          await pc.setRemoteDescription(data.sdp);
          await flushCandidates();
        } else if (data.candidate) {
          if (!pc || !pc.remoteDescription) pendingCandidates.push(data.candidate);
          else await pc.addIceCandidate(data.candidate);
        }
      } catch (err) {
        console.warn('sinal ignorado', err);
      }
    });
  }

  async function flushCandidates() {
    if (!pc) return;
    for (const c of pendingCandidates.splice(0)) {
      await pc.addIceCandidate(c).catch(() => {});
    }
  }

  function closePc() {
    pendingCandidates.length = 0;
    if (!pc) return;
    try { pc.close(); } catch { /* ja fechado */ }
    pc = null;
    if (video.srcObject) video.srcObject = null;
  }

  function armP2PTimeout() {
    clearTimeout(p2pTimer);
    p2pTimer = setTimeout(() => {
      if (!gotMedia && hostOnline && !relayOn) {
        SS.toast('Conexão direta não fechou — usando modo compatibilidade.');
        enableRelay(true);
      }
    }, P2P_TIMEOUT);
  }

  // ----------------------------------------------------- modo relay (WS+MSE)
  function setMode(label) {
    modePill.hidden = false;
    modePill.textContent = label;
    modePill.className = `pill ${label === 'direto' ? 'ok' : 'warn'}`;
    btnRelay.classList.toggle('primary', label !== 'direto');
    btnRelay.textContent = label === 'direto' ? 'Modo compatibilidade' : 'Voltar ao modo direto';
  }

  function enableRelay(on) {
    relayOn = on;
    if (on) {
      closePc();
      gotMedia = false;
      stage.classList.remove('has-video');
      SS.setLive(false);
      conn.send({ t: 'relay-on' });
      setMode('relay');
      SS.setStatus('conectando (relay)…', 'warn');
      setPlaceholder('Conectando em modo compatibilidade…', 'A imagem aparece em alguns segundos.');
    } else {
      conn.send({ t: 'relay-off' });
      stopRelayPlayback();
      gotMedia = false;
      stage.classList.remove('has-video');
      SS.setLive(false);
      setMode('direto');
      SS.setStatus('aguardando a transmissão');
    }
  }

  btnRelay.addEventListener('click', () => enableRelay(!relayOn));

  function startRelayPlayback(mime) {
    stopRelayPlayback();
    if (!window.MediaSource || !MediaSource.isTypeSupported(mime)) {
      SS.setStatus('navegador sem suporte', 'bad');
      setPlaceholder('Não deu para conectar', 'Sua rede bloqueia a conexão direta e este navegador não suporta o modo compatibilidade. Tente pelo Chrome ou Edge no computador.');
      return;
    }

    gotMedia = false;
    relayEnd = 0;
    relayEndAt = Date.now();
    clearTimeout(relayTimer);
    relayTimer = setTimeout(() => { if (relayOn && !gotMedia) restartRelay(); }, RELAY_TIMEOUT);
    mediaSource = new MediaSource();
    video.srcObject = null;
    video.src = URL.createObjectURL(mediaSource);

    mediaSource.addEventListener('sourceopen', () => {
      try {
        sourceBuffer = mediaSource.addSourceBuffer(mime);
      } catch (err) {
        console.warn('addSourceBuffer falhou', err);
        return;
      }
      sourceBuffer.mode = 'sequence';
      sourceBuffer.addEventListener('updateend', () => { trimBuffer(); pump(); });
      pump();
    }, { once: true });
  }

  // O WebM e um fluxo continuo: se um pedaco se perde ou o player quebra, nao da
  // para seguir do meio. O jeito e pedir uma gravacao nova, com cabecalho.
  function restartRelay() {
    const now = Date.now();
    if (!relayOn) return;
    // Reiniciar afeta todos que estao no relay: se nao resolve, insiste cada vez menos.
    if (now - lastRelayRestart > 90000) relayRestartGap = 5000;
    const wait = lastRelayRestart + relayRestartGap - now;
    if (wait > 0) {
      clearTimeout(relayTimer);
      relayTimer = setTimeout(restartRelay, wait);
      return;
    }
    lastRelayRestart = now;
    relayRestartGap = Math.min(relayRestartGap * 2, 60000);
    stopRelayPlayback();
    conn.send({ t: 'relay-restart' });
    clearTimeout(relayTimer);
    relayTimer = setTimeout(() => { if (relayOn && !gotMedia) restartRelay(); }, RELAY_TIMEOUT);
  }

  function stopRelayPlayback() {
    clearTimeout(relayTimer);
    queue = [];
    sourceBuffer = null;
    if (mediaSource) {
      try { if (mediaSource.readyState === 'open') mediaSource.endOfStream(); } catch { /* ok */ }
      if (video.src) URL.revokeObjectURL(video.src);
      mediaSource = null;
    }
    video.removeAttribute('src');
  }

  function onChunk(buf) {
    if (!relayOn || !mediaSource) return;
    queue.push(buf);
    // Se o player nao consegue acompanhar, recomeca do vivo.
    if (queue.length > 80) { restartRelay(); return; }
    pump();
  }

  function pump() {
    if (!sourceBuffer || sourceBuffer.updating || !queue.length) return;
    if (!mediaSource || mediaSource.readyState !== 'open') return;
    try {
      sourceBuffer.appendBuffer(queue[0]);
      queue.shift();
    } catch (err) {
      // QuotaExceeded: limpa o que ja passou e tenta de novo no proximo ciclo.
      if (err && err.name === 'QuotaExceededError') trimBuffer(true);
      else { console.warn('append falhou', err); restartRelay(); }
    }
  }

  function trimBuffer(aggressive = false) {
    if (!sourceBuffer || sourceBuffer.updating) return;
    const buffered = sourceBuffer.buffered;
    if (!buffered.length) return;
    const start = buffered.start(0);
    const end = buffered.end(buffered.length - 1);
    const keep = aggressive ? 4 : 20;
    if (end - start > keep) {
      try { sourceBuffer.remove(start, end - (aggressive ? 2 : 10)); } catch { /* ok */ }
    }
  }

  // Mantem a reproducao colada no vivo (o buffer tende a acumular atraso).
  setInterval(() => {
    if (!relayOn || !mediaSource || !video.buffered.length) return;
    const lastRange = video.buffered.length - 1;
    const end = video.buffered.end(lastRange);
    if (end !== relayEnd) { relayEnd = end; relayEndAt = Date.now(); }
    // O player engole dados corrompidos sem avisar; o sinal e o video nao avancar.
    if (video.error || Date.now() - relayEndAt > 6000) { restartRelay(); return; }
    if (end - video.currentTime > 1.5) video.currentTime = Math.max(end - 0.4, video.buffered.start(lastRange));
    if (video.paused) video.play().catch(() => {});
  }, 2000);

  // ---------------------------------------------------------------- controles
  btnSound.addEventListener('click', async () => {
    video.muted = !video.muted;
    btnSound.textContent = video.muted ? '🔇 Ativar som' : '🔊 Som ligado';
    btnSound.classList.toggle('primary', video.muted);
    try { await video.play(); } catch { /* ok */ }
  });

  btnFull.addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else stage.requestFullscreen().catch(() => {});
  });

  video.addEventListener('dblclick', () => btnFull.click());

  btnNick.addEventListener('click', () => {
    const value = nick.value.trim().slice(0, 32);
    localStorage.setItem('ss-nick', value);
    conn.setName(value);
    SS.toast('Apelido salvo — recarregando para aplicar.');
    setTimeout(() => location.reload(), 700);
  });

  setPlaceholder('Aguardando a transmissão…', 'Assim que o host começar a compartilhar, a tela aparece aqui.');
})();
