/* Painel do host: captura a tela e serve cada espectador por WebRTC,
   com um caminho alternativo (MediaRecorder -> WebSocket) para quem nao
   consegue fechar conexao direta. */
'use strict';

(() => {
  const { el, ICE } = SS;

  const stage = el('stage');
  const preview = el('preview');
  const btnShare = el('btnShare');
  const btnStop = el('btnStop');
  const btnMic = el('btnMic');
  const btnCopy = el('btnCopy');
  const viewUrl = el('viewUrl');
  const linkHint = el('linkHint');
  const peopleList = el('people');
  const peopleEmpty = el('peopleEmpty');
  const countEl = el('count');
  const statsPill = el('statsPill');
  const selRes = el('selRes');
  const selFps = el('selFps');
  const selRate = el('selRate');
  const rateLabel = el('rateLabel');
  const selMode = el('selMode');

  const RELAY_MIMES = [
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8',
    'video/webm',
  ];

  const peers = new Map();    // viewerId -> { pc, videoSender, audioSender }
  const viewers = new Map();  // viewerId -> { name, mode }

  let stream = null;          // stream enviado (video da tela + audio mixado)
  let screenStream = null;    // captura crua do getDisplayMedia
  let audioCtx = null;
  let audioDest = null;
  let micStream = null;
  let micNode = null;
  let recorder = null;
  let relayWanted = false;
  let steady = null;          // copia da tela com quadros constantes (relay)

  // ------------------------------------------------------------- sinalizacao
  const conn = SS.connect({
    name: 'Host',
    onJson: handleMessage,
    onOpen: () => {
      SS.setStatus(stream ? 'transmitindo' : 'pronto', stream ? 'ok' : '');
      if (stream) for (const id of viewers.keys()) startPeer(id);
    },
    onClose: (ev) => {
      if (ev.code === 4000) {
        SS.setStatus('outra aba assumiu', 'bad');
        SS.toast('Você abriu o painel em outra aba; esta ficou inativa.');
      } else {
        SS.setStatus('reconectando…', 'warn');
      }
    },
  });

  const chat = SS.setupChat({ conn, me: 'Você' });

  function handleMessage(msg) {
    switch (msg.t) {
      case 'joined':
        SS.setStatus('pronto');
        break;
      case 'viewer-join':
        viewers.set(msg.id, { name: msg.name, mode: 'p2p' });
        chat.system(`${msg.name} entrou.`);
        if (stream) startPeer(msg.id);
        break;
      case 'viewer-left': {
        const gone = viewers.get(msg.id);
        if (gone) chat.system(`${gone.name} saiu.`);
        viewers.delete(msg.id);
        closePeer(msg.id);
        break;
      }
      case 'viewers': {
        const ids = new Set(msg.list.map((v) => v.id));
        for (const v of msg.list) {
          const prev = viewers.get(v.id) || {};
          viewers.set(v.id, { ...prev, name: v.name, mode: v.mode });
          if (v.mode === 'relay') closePeer(v.id);
          else if (stream && !peers.has(v.id)) startPeer(v.id);
        }
        for (const id of [...viewers.keys()]) {
          if (!ids.has(id)) { viewers.delete(id); closePeer(id); }
        }
        renderPeople();
        break;
      }
      case 'viewer-p2p': {
        const v = viewers.get(msg.id);
        if (v) v.mode = 'p2p';
        if (stream) startPeer(msg.id);
        break;
      }
      case 'signal':
        onSignal(msg.from, msg.data);
        break;
      case 'relay-need':
        relayWanted = true;
        startRecorder();
        break;
      case 'relay-stop':
        relayWanted = false;
        stopRecorder();
        break;
      case 'link':
        renderLink(msg);
        break;
      case 'chat':
        chat.line(msg.name, msg.text);
        break;
      default:
        break;
    }
  }

  // -------------------------------------------------------------- WebRTC P2P
  function startPeer(id) {
    closePeer(id);
    if (!stream) return;

    const pc = new RTCPeerConnection(ICE);
    // `chain` serializa a aplicacao dos sinais e `pending` guarda candidatos
    // que chegam antes da descricao remota (senao seriam descartados).
    const entry = { pc, videoSender: null, audioSender: null, chain: Promise.resolve(), pending: [] };
    peers.set(id, entry);

    for (const track of stream.getTracks()) {
      const sender = pc.addTrack(track, stream);
      if (track.kind === 'video') entry.videoSender = sender;
      else entry.audioSender = sender;
    }

    pc.onicecandidate = (ev) => {
      if (ev.candidate) conn.send({ t: 'signal', to: id, data: { candidate: ev.candidate } });
    };
    pc.onconnectionstatechange = () => {
      const v = viewers.get(id);
      if (v) {
        v.state = pc.connectionState;
        renderPeople();
      }
      if (pc.connectionState === 'failed') pc.restartIce();
    };

    applyQualityToPeer(entry);
    negotiate(id, entry);
  }

  async function negotiate(id, entry) {
    try {
      const offer = await entry.pc.createOffer();
      await entry.pc.setLocalDescription(offer);
      conn.send({ t: 'signal', to: id, data: { sdp: entry.pc.localDescription } });
    } catch (err) {
      console.warn('falha ao negociar com', id, err);
    }
  }

  function onSignal(id, data) {
    const entry = peers.get(id);
    if (!entry) return;
    entry.chain = entry.chain.then(async () => {
      if (peers.get(id) !== entry) return; // peer trocado no meio do caminho
      try {
        if (data.sdp) {
          await entry.pc.setRemoteDescription(data.sdp);
          for (const c of entry.pending.splice(0)) {
            await entry.pc.addIceCandidate(c).catch(() => {});
          }
        } else if (data.candidate) {
          if (!entry.pc.remoteDescription) entry.pending.push(data.candidate);
          else await entry.pc.addIceCandidate(data.candidate);
        }
      } catch (err) {
        console.warn('sinal ignorado', err);
      }
    });
  }

  function closePeer(id) {
    const entry = peers.get(id);
    if (!entry) return;
    entry.pending.length = 0;
    try { entry.pc.close(); } catch { /* ja fechado */ }
    peers.delete(id);
  }

  // -------------------------------------------------------------- qualidade
  const targetBitrate = () => Number(selRate.value) * 1_000_000;

  function applyQualityToPeer(entry) {
    if (!entry.videoSender) return;
    const params = entry.videoSender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = targetBitrate();
    params.degradationPreference = selMode.value === 'detail' ? 'maintain-resolution' : 'maintain-framerate';
    entry.videoSender.setParameters(params).catch(() => { /* nem todo browser aceita */ });
  }

  async function applyQuality() {
    rateLabel.textContent = `${selRate.value} Mbps`;
    for (const entry of peers.values()) applyQualityToPeer(entry);

    const track = stream && stream.getVideoTracks()[0];
    if (!track) return;

    track.contentHint = selMode.value === 'detail' ? 'detail' : 'motion';

    const height = Number(selRes.value);
    const fps = Number(selFps.value);
    const constraints = { frameRate: { max: fps } };
    if (height) {
      constraints.height = { max: height };
      constraints.width = { max: Math.round((height * 16) / 9) };
    }
    try { await track.applyConstraints(constraints); } catch { /* a captura pode recusar */ }
  }

  [selRes, selFps, selMode].forEach((node) => node.addEventListener('change', applyQuality));
  selRate.addEventListener('input', () => { rateLabel.textContent = `${selRate.value} Mbps`; });
  selRate.addEventListener('change', applyQuality);

  // ------------------------------------------------------------- audio (mix)
  // Mixa audio do sistema + microfone numa unica track, para que ligar/desligar
  // o microfone nao exija renegociar a conexao.
  function buildAudio(systemTrack) {
    if (!audioCtx) {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      audioDest = audioCtx.createMediaStreamDestination();
    }
    if (audioCtx.state === 'suspended') audioCtx.resume();
    if (systemTrack) {
      const src = audioCtx.createMediaStreamSource(new MediaStream([systemTrack]));
      src.connect(audioDest);
    }
    if (micNode) micNode.connect(audioDest);
    return audioDest.stream.getAudioTracks()[0];
  }

  async function toggleMic() {
    if (micStream) {
      micStream.getTracks().forEach((t) => t.stop());
      if (micNode) { try { micNode.disconnect(); } catch { /* ja solto */ } }
      micStream = null;
      micNode = null;
      btnMic.textContent = '🎤 Microfone';
      btnMic.classList.remove('primary');
      SS.toast('Microfone desligado.');
      return;
    }
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch {
      SS.toast('Não consegui acessar o microfone.');
      return;
    }
    if (!audioCtx) {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      audioDest = audioCtx.createMediaStreamDestination();
    }
    micNode = audioCtx.createMediaStreamSource(micStream);
    if (stream) micNode.connect(audioDest);
    btnMic.textContent = '🎤 Microfone ligado';
    btnMic.classList.add('primary');
    SS.toast('Microfone ligado.');
  }

  btnMic.addEventListener('click', toggleMic);

  // ---------------------------------------------------------------- captura
  async function startShare() {
    const height = Number(selRes.value);
    const video = { frameRate: { ideal: Number(selFps.value) } };
    if (height) {
      video.height = { ideal: height, max: height };
      video.width = { ideal: Math.round((height * 16) / 9) };
    }

    let captured;
    try {
      captured = await navigator.mediaDevices.getDisplayMedia({
        video,
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
    } catch (err) {
      if (err && err.name !== 'NotAllowedError') SS.toast(`Falha ao capturar: ${err.message}`);
      return;
    }

    const first = !stream;
    if (screenStream) screenStream.getTracks().forEach((t) => t.stop());
    screenStream = captured;

    const videoTrack = captured.getVideoTracks()[0];
    const audioTrack = buildAudio(captured.getAudioTracks()[0]);

    videoTrack.addEventListener('ended', stopShare);

    stream = new MediaStream(audioTrack ? [videoTrack, audioTrack] : [videoTrack]);
    preview.srcObject = stream;
    stage.classList.add('has-video');
    btnShare.textContent = 'Trocar tela';
    btnStop.hidden = false;
    statsPill.hidden = false;
    SS.setLive(true);
    SS.setStatus('transmitindo', 'ok');
    await applyQuality();

    if (first) {
      for (const id of viewers.keys()) startPeer(id);
    } else {
      // Troca de origem sem derrubar as conexoes ja abertas.
      for (const entry of peers.values()) {
        if (entry.videoSender) entry.videoSender.replaceTrack(videoTrack).catch(() => {});
        if (entry.audioSender && audioTrack) entry.audioSender.replaceTrack(audioTrack).catch(() => {});
        applyQualityToPeer(entry);
      }
    }
    if (relayWanted) startRecorder();
  }

  function stopShare() {
    if (screenStream) screenStream.getTracks().forEach((t) => t.stop());
    stopRecorder();
    for (const id of [...peers.keys()]) closePeer(id);
    screenStream = null;
    stream = null;
    preview.srcObject = null;
    stage.classList.remove('has-video');
    btnShare.textContent = 'Compartilhar tela';
    btnStop.hidden = true;
    statsPill.hidden = true;
    SS.setLive(false);
    SS.setStatus('pronto');
    conn.send({ t: 'idle' });
  }

  btnShare.addEventListener('click', startShare);
  btnStop.addEventListener('click', stopShare);

  // ------------------------------------------- caminho alternativo (relay)
  function pickMime() {
    return RELAY_MIMES.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
  }

  // Tela parada nao gera quadros novos, e sem quadros o player do relay trava: o
  // convidado seguia vendo a imagem antiga mesmo depois de a tela mudar. Aqui a
  // imagem atual sai em ritmo constante, tenha mudado ou nao.
  function steadyVideo(source) {
    if (!window.MediaStreamTrackProcessor || !window.MediaStreamTrackGenerator) return null;
    const input = source.clone();
    const output = new MediaStreamTrackGenerator({ kind: 'video' });
    const reader = new MediaStreamTrackProcessor({ track: input }).readable.getReader();
    const writer = output.writable.getWriter();
    // O painel costuma ficar em segundo plano, onde setInterval cai para 1x por
    // segundo. O relogio de um Worker nao sofre esse freio.
    const tickMs = Math.round(1000 / Math.min(Number(selFps.value) || 30, 30));
    const workerUrl = URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${tickMs})`]));
    const clock = new Worker(workerUrl);
    URL.revokeObjectURL(workerUrl);
    // Passar pelo canvas e proposital: um VideoFrame copiado de outro herda a hora
    // da captura original, e o gravador daria o mesmo horario a todas as copias.
    const canvas = new OffscreenCanvas(2, 2);
    const g = canvas.getContext('2d', { alpha: false });
    let hasFrame = false;
    let stopped = false;

    clock.onmessage = () => {
      if (stopped || !hasFrame || writer.desiredSize <= 0) return;
      const frame = new VideoFrame(canvas, { timestamp: Math.round(performance.now() * 1000) });
      writer.write(frame).catch(() => frame.close());
    };

    (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        if (stopped) { value.close(); return; }
        const { displayWidth: w, displayHeight: h } = value;
        if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
        g.drawImage(value, 0, 0, w, h);
        value.close();
        hasFrame = true;
      }
    })().catch(() => { /* captura encerrada */ });

    return {
      track: output,
      stop() {
        stopped = true;
        clock.terminate();
        reader.cancel().catch(() => {});
        writer.close().catch(() => {});
        input.stop();
        output.stop();
      },
    };
  }

  function startRecorder() {
    if (!stream) return;
    stopRecorder();

    const mimeType = pickMime();
    if (!mimeType) {
      SS.toast('Este navegador não suporta o modo compatibilidade.');
      return;
    }

    // O servidor so repassa os binarios depois deste aviso, que marca a nova
    // geracao do fluxo (cabecalho WebM + keyframe).
    conn.send({ t: 'relay-start', mime: mimeType });

    steady = steadyVideo(stream.getVideoTracks()[0]);
    const source = steady ? new MediaStream([steady.track, ...stream.getAudioTracks()]) : stream;
    const r = new MediaRecorder(source, {
      mimeType,
      videoBitsPerSecond: Math.min(targetBitrate(), 2_500_000),
      audioBitsPerSecond: 96_000,
      // Depois de qualquer engasgo o player descarta tudo ate o proximo quadro
      // completo; com um por segundo, a imagem volta rapido.
      videoKeyFrameIntervalDuration: 1000,
    });
    recorder = r;
    let congested = false;
    r.ondataavailable = async (ev) => {
      if (!ev.data || !ev.data.size || congested) return;
      // Socket congestionado: pular um pedaco corromperia o video de todos, entao
      // espera esvaziar e recomeca com uma gravacao nova.
      if (conn.bufferedAmount > 6 * 1024 * 1024) {
        congested = true;
        const wait = setInterval(() => {
          if (recorder !== r) { clearInterval(wait); return; }
          if (conn.bufferedAmount > 512 * 1024) return;
          clearInterval(wait);
          startRecorder();
        }, 500);
        return;
      }
      const buf = await ev.data.arrayBuffer();
      // Pedaco atrasado de uma gravacao ja trocada: enviar quebraria a nova.
      if (recorder === r) conn.sendBinary(buf);
    };
    r.onerror = () => stopRecorder();
    r.start(250);
  }

  function stopRecorder() {
    if (!recorder) return;
    const r = recorder;
    recorder = null;
    r.ondataavailable = null;
    try { if (r.state !== 'inactive') r.stop(); } catch { /* ja parado */ }
    if (steady) { steady.stop(); steady = null; }
    conn.send({ t: 'relay-stopped' });
  }

  // ------------------------------------------------------------------- gente
  function renderPeople() {
    countEl.textContent = String(viewers.size);
    peopleEmpty.hidden = viewers.size > 0;
    peopleList.textContent = '';

    for (const [id, v] of viewers) {
      const li = document.createElement('li');

      const who = document.createElement('span');
      who.className = 'who';
      who.textContent = v.name;

      const tag = document.createElement('span');
      const relay = v.mode === 'relay';
      tag.className = `tag ${relay ? 'relay' : 'p2p'}`;
      tag.textContent = relay ? 'relay' : (v.state === 'connected' ? 'direto' : (v.state || 'conectando'));

      const kick = document.createElement('button');
      kick.className = 'small ghost';
      kick.textContent = '✕';
      kick.title = 'Remover';
      kick.addEventListener('click', () => conn.send({ t: 'kick', id }));

      li.append(who, tag, kick);
      peopleList.appendChild(li);
    }
  }

  // ------------------------------------------------------------------- stats
  setInterval(async () => {
    if (!stream || !peers.size) return;
    const entry = [...peers.values()].find((e) => e.pc.connectionState === 'connected');
    if (!entry || !entry.videoSender) { statsPill.textContent = 'aguardando conexão'; return; }

    const stats = await entry.videoSender.getStats();
    let out = null;
    stats.forEach((r) => { if (r.type === 'outbound-rtp' && r.kind === 'video') out = r; });
    if (!out) return;

    const now = out.bytesSent;
    const ts = out.timestamp;
    if (statsPill._prev && ts > statsPill._prevTs) {
      const bps = ((now - statsPill._prev) * 8) / ((ts - statsPill._prevTs) / 1000);
      const size = out.frameWidth ? `${out.frameWidth}×${out.frameHeight}` : '';
      const fps = out.framesPerSecond ? `${Math.round(out.framesPerSecond)} fps` : '';
      statsPill.textContent = [size, fps, SS.fmtBits(bps)].filter(Boolean).join(' · ');
    }
    statsPill._prev = now;
    statsPill._prevTs = ts;
  }, 2000);

  // -------------------------------------------------------------------- link
  // O endereco publico pode levar minutos para existir no DNS. So libera a copia
  // quando o servidor confirma que ele abre.
  function renderLink(info) {
    const status = info.status || (info.tunnel ? 'ready' : 'local');
    const usable = status === 'ready' || status === 'local';
    const texts = {
      opening: ['criando o link…', 'Abrindo o túnel público…'],
      waiting: ['ativando o link…', 'A Cloudflare ainda está ativando o endereço, o que pode levar até uns 10 minutos. Pode ir compartilhando a tela.'],
      ready: [info.viewUrl, '✅ Link no ar: testado e pronto para enviar.'],
      down: ['link fora do ar…', '⚠️ O link parou de responder. Tentando recuperar; não feche esta janela.'],
      failed: ['sem link público', '❌ Não consegui abrir o túnel. Vou tentar de novo sozinho; confira sua internet.'],
      local: [info.viewUrl, 'Sem túnel: este link só funciona neste computador.'],
    };
    const [value, hint] = texts[status] || texts.opening;
    if (renderLink.lastUrl && status === 'ready' && renderLink.lastUrl !== info.viewUrl) {
      SS.toast('O link mudou! Envie o novo para os convidados.', 8000);
    }
    if (status === 'ready') renderLink.lastUrl = info.viewUrl;
    viewUrl.value = value;
    linkHint.textContent = hint;
    btnCopy.disabled = !usable;
  }

  fetch(`/api/session?k=${encodeURIComponent(SS.token)}`)
    .then((r) => r.json())
    .then(renderLink)
    .catch(() => { viewUrl.value = 'erro ao obter o link'; });

  btnCopy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(viewUrl.value);
      SS.toast('Link copiado!');
    } catch {
      viewUrl.select();
      SS.toast('Copie com Ctrl+C.');
    }
  });

  window.addEventListener('beforeunload', () => {
    if (screenStream) screenStream.getTracks().forEach((t) => t.stop());
  });
})();
