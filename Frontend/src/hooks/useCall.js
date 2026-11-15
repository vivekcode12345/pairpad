import { useCallback, useEffect, useRef, useState } from 'react';

const DEFAULT_ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];
const FETCH_TIMEOUT_MS = 3000;
const ICE_RESTART_WAIT_MS = 5000;
const STATS_INTERVAL_MS = 2000;
const DEVICE_KEYS = {
  audioinput: 'pairpad-call-microphone',
  videoinput: 'pairpad-call-camera',
  audiooutput: 'pairpad-call-speaker',
};

function humanErrorMessage(error) {
  const name = error?.name || '';
  if (name === 'NotAllowedError') return 'Camera or microphone permission was denied. Allow it in the browser address bar and try again.';
  if (name === 'NotFoundError') return 'No camera or microphone found.';
  if (name === 'NotReadableError') return 'Your camera or microphone is being used by another app.';
  return 'Could not access camera or microphone. Please check your device settings and try again.';
}

function storedDevice(type) {
  try { return localStorage.getItem(DEVICE_KEYS[type]) || ''; } catch { return ''; }
}

function saveDevice(type, id) {
  try {
    if (id) localStorage.setItem(DEVICE_KEYS[type], id);
    else localStorage.removeItem(DEVICE_KEYS[type]);
  } catch { /* storage is optional */ }
}

function qualityFor(rttMs, lossPct) {
  if (rttMs > 400 || lossPct > 8) return 'poor';
  if (rttMs > 200 || lossPct > 3) return 'fair';
  return 'good';
}

export function useCall({ socket, participants = [], roomReady = true }) {
  const [status, setStatus] = useState('idle');
  const [error, setError] = useState(null);
  const [stopReason, setStopReason] = useState(null);
  const [localStream, setLocalStream] = useState(null);
  const [micOn, setMicOn] = useState(true);
  const [camOn, setCamOn] = useState(true);
  const [peers, setPeers] = useState({});
  const [devices, setDevices] = useState({ audioinput: [], videoinput: [], audiooutput: [] });
  const [selectedDevices, setSelectedDevices] = useState({
    audioinput: storedDevice('audioinput'),
    videoinput: storedDevice('videoinput'),
    audiooutput: storedDevice('audiooutput'),
  });
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [deviceNotice, setDeviceNotice] = useState('');
  const [micLevel, setMicLevel] = useState(0);
  const [connectionNotice, setConnectionNotice] = useState('');

  const localStreamRef = useRef(null);
  const peerConnections = useRef(new Map());
  const candidateQueues = useRef(new Map());
  const remoteDescriptionsSet = useRef(new Set());
  const iceServersRef = useRef(DEFAULT_ICE_SERVERS);
  const iceRestartTimers = useRef(new Map());
  const statsTimers = useRef(new Map());
  const statsPrevious = useRef(new Map());
  const poorSince = useRef(new Map());
  const silentSince = useRef(new Map());
  const isInCallRef = useRef(false);
  const mountedRef = useRef(true);
  const participantsRef = useRef(participants);
  const roomReadyRef = useRef(roomReady);
  const micOnRef = useRef(micOn);
  const camOnRef = useRef(camOn);
  const peersRef = useRef(peers);
  const leaveCallRef = useRef(null);
  const trackCleanupRef = useRef([]);
  const reacquireEndedTracksRef = useRef(null);
  const remoteVideoRefs = useRef(new Map());
  const audioContextRef = useRef(null);
  const analyserRef = useRef(null);
  const micMeterTimer = useRef(null);
  const reconnectPending = useRef(false);

  useEffect(() => {
    participantsRef.current = participants;
    roomReadyRef.current = roomReady;
    micOnRef.current = micOn;
    camOnRef.current = camOn;
    peersRef.current = peers;
  }, [participants, roomReady, micOn, camOn, peers]);

  const setRemoteVideoRef = useCallback((id, node) => {
    if (node) remoteVideoRefs.current.set(id, node);
    else remoteVideoRefs.current.delete(id);
  }, []);

  const playRemoteAudio = useCallback(async () => {
    let blocked = false;
    for (const video of remoteVideoRefs.current.values()) {
      try {
        await video.play();
      } catch {
        blocked = true;
      }
    }
    if (audioContextRef.current?.state === 'suspended') {
      try { await audioContextRef.current.resume(); } catch { /* browser policy */ }
    }
    setAudioBlocked(blocked);
  }, []);

  const refreshDevices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const listed = await navigator.mediaDevices.enumerateDevices();
      const next = {
        audioinput: listed.filter((device) => device.kind === 'audioinput'),
        videoinput: listed.filter((device) => device.kind === 'videoinput'),
        audiooutput: listed.filter((device) => device.kind === 'audiooutput'),
      };
      setDevices(next);
      setSelectedDevices((current) => {
        const result = { ...current };
        Object.keys(next).forEach((type) => {
          if (result[type] && !next[type].some((device) => device.deviceId === result[type])) {
            result[type] = '';
            saveDevice(type, '');
          }
        });
        return result;
      });
    } catch (deviceError) {
      setDeviceNotice(`Could not list devices: ${deviceError.message || 'unknown error'}`);
    }
  }, []);

  const setSpeaker = useCallback(async (deviceId) => {
    saveDevice('audiooutput', deviceId);
    setSelectedDevices((current) => ({ ...current, audiooutput: deviceId }));
    for (const video of remoteVideoRefs.current.values()) {
      if (typeof video.setSinkId === 'function' && deviceId) {
        try { await video.setSinkId(deviceId); } catch { setDeviceNotice('The selected speaker is unavailable.'); }
      }
    }
  }, []);

  const updatePeer = useCallback((id, update) => {
    setPeers((current) => current[id] ? { ...current, [id]: { ...current[id], ...update } } : current);
  }, []);

  const closePeer = useCallback((id) => {
    const peer = peerConnections.current.get(id);
    if (peer) {
      try { peer.close(); } catch { /* already closed */ }
      peerConnections.current.delete(id);
    }
    candidateQueues.current.delete(id);
    remoteDescriptionsSet.current.delete(id);
    const timer = iceRestartTimers.current.get(id);
    if (timer) clearTimeout(timer);
    iceRestartTimers.current.delete(id);
    const statsTimer = statsTimers.current.get(id);
    if (statsTimer) clearInterval(statsTimer);
    statsTimers.current.delete(id);
    statsPrevious.current.delete(id);
    poorSince.current.delete(id);
    silentSince.current.delete(id);
    setPeers((current) => {
      if (!current[id]) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  }, []);

  const applySenderQuality = useCallback((peer) => {
    peer.getSenders().forEach((sender) => {
      if (sender.track?.kind !== 'video' || typeof sender.getParameters !== 'function') return;
      try {
        const parameters = sender.getParameters();
        parameters.encodings ||= [{}];
        parameters.encodings.forEach((encoding) => { encoding.maxBitrate = peerConnections.current.size >= 3 ? 600000 : 1200000; });
        if ('degradationPreference' in parameters) parameters.degradationPreference = 'maintain-framerate';
        sender.setParameters(parameters).catch(() => {});
      } catch { /* browser feature support varies */ }
    });
  }, []);

  const startStats = useCallback((id, peer) => {
    if (statsTimers.current.has(id)) return;
    const poll = async () => {
      if (!document.hidden && peer.connectionState === 'connected') {
        try {
          const reports = await peer.getStats();
          let rttMs = 0;
          let lossPct = 0;
          let audioFlowing = false;
          let videoFlowing = false;
          let route = 'Direct';
          let received = 0;
          let lost = 0;
          let audioEnergy = 0;
          let bytes = 0;
          let frames = 0;
          reports.forEach((report) => {
            if (report.type === 'candidate-pair' && report.state === 'succeeded' && report.currentRoundTripTime) rttMs = Math.round(report.currentRoundTripTime * 1000);
            if (report.type === 'local-candidate' && report.id === report.localCandidateId) route = report.candidateType === 'relay' ? 'Relayed' : 'Direct';
            if (report.type === 'inbound-rtp') {
              received += report.packetsReceived || 0;
              lost += report.packetsLost || 0;
              if (report.kind === 'audio' || report.mediaType === 'audio') {
                bytes += report.bytesReceived || 0;
                audioEnergy += report.totalAudioEnergy || 0;
              }
              if (report.kind === 'video' || report.mediaType === 'video') frames += report.framesDecoded || 0;
            }
          });
          const previous = statsPrevious.current.get(id);
          if (previous) {
            audioFlowing = bytes > previous.bytes || audioEnergy > previous.audioEnergy;
            videoFlowing = frames > previous.frames;
          }
          statsPrevious.current.set(id, { received, lost, bytes, audioEnergy, frames });
          lossPct = received + lost ? +((lost / (received + lost)) * 100).toFixed(2) : 0;
          const quality = qualityFor(rttMs, lossPct);
          updatePeer(id, { stats: { quality, rttMs, lossPct, route, audioFlowing, videoFlowing } });
          if (quality === 'poor') {
            if (!poorSince.current.has(id)) poorSince.current.set(id, Date.now());
            if (Date.now() - poorSince.current.get(id) >= 10000) setConnectionNotice('Your connection is poor, video may freeze');
          } else poorSince.current.delete(id);
          if (peer.audio && !audioFlowing) {
            if (!silentSince.current.has(id)) silentSince.current.set(id, Date.now());
            if (Date.now() - silentSince.current.get(id) >= 6000) updatePeer(id, { audioWarning: true });
          } else silentSince.current.delete(id);
        } catch { /* stats are diagnostic only */ }
      }
    };
    poll();
    statsTimers.current.set(id, setInterval(poll, STATS_INTERVAL_MS));
  }, [updatePeer]);

  const createPeer = useCallback((id, name, audio, video, initiator) => {
    if (peerConnections.current.has(id)) return null;
    const peer = new RTCPeerConnection({ iceServers: iceServersRef.current });
    peerConnections.current.set(id, peer);
    localStreamRef.current?.getTracks().forEach((track) => peer.addTrack(track, localStreamRef.current));
    peer.onicecandidate = (event) => {
      if (event.candidate) socket.emit('video-ice-candidate', { targetId: id, candidate: event.candidate });
    };
    peer.ontrack = (event) => {
      const stream = event.streams[0];
      if (stream) updatePeer(id, { stream });
    };
    peer.onconnectionstatechange = () => {
      updatePeer(id, { connection: peer.connectionState === 'disconnected' ? 'reconnecting' : peer.connectionState });
      if (peer.connectionState === 'connected') {
        applySenderQuality(peer);
        startStats(id, peer);
      }
      if (peer.connectionState === 'disconnected' || peer.connectionState === 'failed') {
        const timer = setTimeout(() => {
          if (!peerConnections.current.has(id)) return;
          if (initiator || peer.connectionState === 'failed') {
            peer.createOffer({ iceRestart: true }).then((offer) => peer.setLocalDescription(offer).then(() => offer))
              .then((offer) => socket.emit('video-offer', { targetId: id, offer }))
              .catch(() => updatePeer(id, { connection: 'failed' }));
          }
        }, peer.connectionState === 'failed' ? 0 : ICE_RESTART_WAIT_MS);
        iceRestartTimers.current.set(id, timer);
      }
    };
    setPeers((current) => ({ ...current, [id]: { name, stream: null, audio, video, connection: 'connecting', stats: null } }));
    if (initiator) {
      peer.createOffer()
        .then((offer) => peer.setLocalDescription(offer).then(() => offer))
        .then((offer) => socket.emit('video-offer', { targetId: id, offer }))
        .catch(() => updatePeer(id, { connection: 'failed' }));
    }
    return peer;
  }, [applySenderQuality, socket, startStats, updatePeer]);

  const clearTrackListeners = useCallback(() => {
    trackCleanupRef.current.forEach((cleanup) => cleanup());
    trackCleanupRef.current = [];
  }, []);

  const attachTrackListeners = useCallback((stream) => {
    clearTrackListeners();
    stream.getTracks().forEach((track) => {
      const onEnded = () => {
        if (isInCallRef.current) {
          setDeviceNotice(`${track.kind === 'audio' ? 'Microphone' : 'Camera'} stopped. Reconnecting…`);
          reacquireEndedTracksRef.current?.();
        }
      };
      track.addEventListener('ended', onEnded);
      trackCleanupRef.current.push(() => track.removeEventListener('ended', onEnded));
    });
  }, [clearTrackListeners]);

  const replaceTrack = useCallback(async (kind, deviceId) => {
    if (!localStreamRef.current || !navigator.mediaDevices) return;
    const constraints = kind === 'audio'
      ? { audio: { deviceId: { exact: deviceId }, echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }, video: false }
      : { audio: false, video: { deviceId: { exact: deviceId }, width: { ideal: 960 }, height: { ideal: 540 }, frameRate: { ideal: 24 } } };
    try {
      const nextStream = await navigator.mediaDevices.getUserMedia(constraints);
      const nextTrack = kind === 'audio' ? nextStream.getAudioTracks()[0] : nextStream.getVideoTracks()[0];
      const oldTrack = kind === 'audio' ? localStreamRef.current.getAudioTracks()[0] : localStreamRef.current.getVideoTracks()[0];
      if (!nextTrack) throw new DOMException('No track', 'NotFoundError');
      const senders = [...peerConnections.current.values()].flatMap((peer) => peer.getSenders());
      await Promise.all(senders.filter((sender) => sender.track?.kind === kind).map((sender) => sender.replaceTrack(nextTrack)));
      if (oldTrack) {
        oldTrack.stop();
        localStreamRef.current.removeTrack(oldTrack);
      }
      localStreamRef.current.addTrack(nextTrack);
      if (kind === 'audio') {
        nextTrack.contentHint = 'speech';
        setMicOn(micOnRef.current);
      } else setCamOn(camOnRef.current);
      attachTrackListeners(localStreamRef.current);
      setLocalStream(new MediaStream(localStreamRef.current.getTracks()));
      saveDevice(kind === 'audio' ? 'audioinput' : 'videoinput', deviceId);
      setSelectedDevices((current) => ({ ...current, [kind === 'audio' ? 'audioinput' : 'videoinput']: deviceId }));
      setDeviceNotice('');
      await refreshDevices();
    } catch (switchError) {
      if (switchError.name === 'OverconstrainedError' || switchError.name === 'NotFoundError') setDeviceNotice('That device is unavailable. Using the default device.');
      else setDeviceNotice(`Could not switch device: ${switchError.message || 'unknown error'}`);
    }
  }, [attachTrackListeners, refreshDevices]);

  const reacquireEndedTracks = useCallback(async () => {
    if (!localStreamRef.current || !navigator.mediaDevices?.getUserMedia) return;
    const endedKinds = [...new Set(localStreamRef.current.getTracks().filter((track) => track.readyState === 'ended').map((track) => track.kind))];
    for (const kind of endedKinds) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: kind === 'audio', video: kind === 'video' });
        const nextTrack = kind === 'audio' ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0];
        if (!nextTrack || !localStreamRef.current) continue;
        const oldTrack = localStreamRef.current.getTracks().find((track) => track.kind === kind);
        const senders = [...peerConnections.current.values()].flatMap((peer) => peer.getSenders());
        await Promise.all(senders.filter((sender) => sender.track?.kind === kind).map((sender) => sender.replaceTrack(nextTrack)));
        if (oldTrack) localStreamRef.current.removeTrack(oldTrack);
        localStreamRef.current.addTrack(nextTrack);
        if (kind === 'audio') setMicOn(micOnRef.current);
        else setCamOn(camOnRef.current);
        attachTrackListeners(localStreamRef.current);
        setLocalStream(new MediaStream(localStreamRef.current.getTracks()));
        setDeviceNotice('');
      } catch {
        setDeviceNotice(`${kind === 'audio' ? 'Microphone' : 'Camera'} could not be reconnected. Retry to reconnect it.`);
      }
    }
  }, [attachTrackListeners]);

  const leaveCall = useCallback((reason = null) => {
    if (!isInCallRef.current && !localStreamRef.current && peerConnections.current.size === 0) return;
    if (isInCallRef.current) socket.emit('video-leave');
    clearTrackListeners();
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    [...peerConnections.current.keys()].forEach(closePeer);
    isInCallRef.current = false;
    setLocalStream(null);
    setPeers({});
    setMicOn(true);
    setCamOn(true);
    setStatus('idle');
    setError(reason);
    if (reason) setStopReason(reason);
  }, [clearTrackListeners, closePeer, socket]);

  useEffect(() => { leaveCallRef.current = leaveCall; }, [leaveCall]);
  useEffect(() => {
    reacquireEndedTracksRef.current = reacquireEndedTracks;
    return () => { reacquireEndedTracksRef.current = null; };
  }, [reacquireEndedTracks]);

  const acquireStream = useCallback(async () => {
    const preferredVideo = storedDevice('videoinput');
    const preferredAudio = storedDevice('audioinput');
    const audio = { ...(preferredAudio ? { deviceId: { exact: preferredAudio } } : {}), echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio,
        video: { ...(preferredVideo ? { deviceId: { exact: preferredVideo } } : {}), width: { ideal: 960 }, height: { ideal: 540 }, frameRate: { ideal: 24 } },
      });
      return stream;
    } catch (videoError) {
      if (videoError.name === 'OverconstrainedError' || videoError.name === 'NotFoundError') {
        setDeviceNotice('Preferred device unavailable. Using the default device.');
        return navigator.mediaDevices.getUserMedia({ audio, video: { width: { ideal: 640 }, height: { ideal: 480 } } });
      }
      throw videoError;
    }
  }, []);

  const joinCall = useCallback(async () => {
    if (isInCallRef.current || !roomReadyRef.current) return;
    setStatus('starting');
    setError(null);
    setStopReason(null);
    let iceServers = DEFAULT_ICE_SERVERS;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      const response = await fetch('/api/ice-config', { signal: controller.signal });
      clearTimeout(timeout);
      if (response.ok) {
        const data = await response.json();
        if (Array.isArray(data?.iceServers) && data.iceServers.length) iceServers = data.iceServers;
      }
    } catch { /* STUN fallback is intentional */ }
    iceServersRef.current = iceServers;
    let stream;
    try { stream = await acquireStream(); } catch (mediaError) {
      setError(humanErrorMessage(mediaError));
      setStatus('idle');
      return;
    }
    stream.getAudioTracks().forEach((track) => { try { track.contentHint = 'speech'; } catch { /* optional */ } });
    localStreamRef.current = stream;
    attachTrackListeners(stream);
    setLocalStream(stream);
    setMicOn(stream.getAudioTracks().length > 0);
    setCamOn(stream.getVideoTracks().length > 0);
    setStatus('in-call');
    isInCallRef.current = true;
    await refreshDevices();
    socket.emit('video-join', { audio: stream.getAudioTracks().length > 0, video: stream.getVideoTracks().length > 0 });
    participantsRef.current.forEach((participant) => {
      if (participant.id !== socket.id) createPeer(participant.id, participant.name, !!participant.audio, !!participant.video, true);
    });
  }, [acquireStream, attachTrackListeners, createPeer, refreshDevices, socket]);

  const retryConnection = useCallback((id) => {
    const peer = peerConnections.current.get(id);
    if (!peer) return;
    peer.createOffer({ iceRestart: true }).then((offer) => peer.setLocalDescription(offer).then(() => offer))
      .then((offer) => socket.emit('video-offer', { targetId: id, offer }))
      .catch(() => updatePeer(id, { connection: 'failed' }));
  }, [socket, updatePeer]);

  const toggleMic = useCallback(() => {
    const next = !micOnRef.current;
    localStreamRef.current?.getAudioTracks().forEach((track) => { track.enabled = next; });
    setMicOn(next);
    socket.emit('video-state', { audio: next, video: camOnRef.current });
  }, [socket]);

  const toggleCam = useCallback(() => {
    const next = !camOnRef.current;
    localStreamRef.current?.getVideoTracks().forEach((track) => { track.enabled = next; });
    setCamOn(next);
    socket.emit('video-state', { audio: micOnRef.current, video: next });
  }, [socket]);

  useEffect(() => {
    const onPeers = (list) => Array.isArray(list) && list.forEach((peer) => peer.id !== socket.id && createPeer(peer.id, peer.name, !!peer.audio, !!peer.video, true));
    const onJoined = (payload) => {
      if (!payload?.id || payload.id === socket.id) return;
      setPeers((current) => current[payload.id] ? current : { ...current, [payload.id]: { name: payload.name || '', stream: null, audio: !!payload.audio, video: !!payload.video, connection: 'connecting', stats: null } });
    };
    const onLeft = (payload) => payload?.id && closePeer(payload.id);
    const onState = (payload) => {
      if (!payload?.id) return;
      updatePeer(payload.id, { ...(typeof payload.audio === 'boolean' ? { audio: payload.audio } : {}), ...(typeof payload.video === 'boolean' ? { video: payload.video } : {}) });
    };
    const flushCandidates = async (id, peer) => {
      const queued = candidateQueues.current.get(id) || [];
      candidateQueues.current.delete(id);
      await Promise.all(queued.map((candidate) => peer.addIceCandidate(candidate).catch(() => {})));
    };
    const onOffer = (payload) => {
      if (!payload?.fromId || !payload.offer) return;
      const peer = peerConnections.current.get(payload.fromId)
        || createPeer(payload.fromId, peersRef.current[payload.fromId]?.name || '', !!peersRef.current[payload.fromId]?.audio, !!peersRef.current[payload.fromId]?.video, false);
      if (!peer) return;
      peer.setRemoteDescription(payload.offer).then(async () => {
        remoteDescriptionsSet.current.add(payload.fromId);
        await flushCandidates(payload.fromId, peer);
        return peer.createAnswer();
      }).then((answer) => peer.setLocalDescription(answer).then(() => answer))
        .then((answer) => socket.emit('video-answer', { targetId: payload.fromId, answer }))
        .catch(() => updatePeer(payload.fromId, { connection: 'failed' }));
    };
    const onAnswer = (payload) => {
      const peer = payload?.fromId && peerConnections.current.get(payload.fromId);
      if (!peer || !payload.answer) return;
      remoteDescriptionsSet.current.add(payload.fromId);
      peer.setRemoteDescription(payload.answer).then(() => flushCandidates(payload.fromId, peer)).catch(() => updatePeer(payload.fromId, { connection: 'failed' }));
    };
    const onCandidate = (payload) => {
      if (!payload?.fromId || !payload.candidate) return;
      const peer = peerConnections.current.get(payload.fromId);
      if (peer?.remoteDescription) peer.addIceCandidate(payload.candidate).catch(() => {});
      else candidateQueues.current.set(payload.fromId, [...(candidateQueues.current.get(payload.fromId) || []), payload.candidate]);
    };
    const onConnect = () => {
      if (!isInCallRef.current) return;
      reconnectPending.current = true;
      [...peerConnections.current.keys()].forEach(closePeer);
      setPeers({});
      if (roomReadyRef.current) {
        reconnectPending.current = false;
        socket.emit('video-join', { audio: micOnRef.current, video: camOnRef.current });
      }
    };
    [ ['video-peers', onPeers], ['video-peer-joined', onJoined], ['video-peer-left', onLeft], ['video-peer-state', onState], ['video-offer', onOffer], ['video-answer', onAnswer], ['video-ice-candidate', onCandidate], ['connect', onConnect] ].forEach(([event, handler]) => socket.on(event, handler));
    return () => [ ['video-peers', onPeers], ['video-peer-joined', onJoined], ['video-peer-left', onLeft], ['video-peer-state', onState], ['video-offer', onOffer], ['video-answer', onAnswer], ['video-ice-candidate', onCandidate], ['connect', onConnect] ].forEach(([event, handler]) => socket.off(event, handler));
  }, [closePeer, createPeer, socket, updatePeer]);

  useEffect(() => {
    if (roomReady && reconnectPending.current && isInCallRef.current) {
      reconnectPending.current = false;
      socket.emit('video-join', { audio: micOnRef.current, video: camOnRef.current });
    }
  }, [roomReady, socket]);

  useEffect(() => {
    const onDeviceChange = () => refreshDevices();
    navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange);
    const refreshTimer = setTimeout(() => refreshDevices(), 0);
    return () => {
      clearTimeout(refreshTimer);
      navigator.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange);
    };
  }, [refreshDevices]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        playRemoteAudio();
        reacquireEndedTracksRef.current?.();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('click', playRemoteAudio);
    return () => { document.removeEventListener('visibilitychange', onVisible); window.removeEventListener('click', playRemoteAudio); };
  }, [playRemoteAudio]);

  useEffect(() => {
    if (!localStream) return undefined;
    try {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!AudioContext) return undefined;
      const context = audioContextRef.current || new AudioContext();
      audioContextRef.current = context;
      const analyser = context.createAnalyser();
      analyser.fftSize = 256;
      context.createMediaStreamSource(localStream).connect(analyser);
      analyserRef.current = analyser;
      const data = new Uint8Array(analyser.frequencyBinCount);
      micMeterTimer.current = setInterval(() => {
        analyser.getByteTimeDomainData(data);
        const level = Math.sqrt(data.reduce((sum, value) => sum + ((value - 128) ** 2), 0) / data.length) / 128;
        setMicLevel(Math.min(1, level * 2));
      }, 100);
      return () => { clearInterval(micMeterTimer.current); micMeterTimer.current = null; analyser.disconnect(); };
    } catch { return undefined; }
  }, [localStream]);

  useEffect(() => {
    mountedRef.current = true;
    const timers = statsTimers.current;
    return () => {
      mountedRef.current = false;
      leaveCallRef.current?.();
      timers.forEach((timer) => clearInterval(timer));
      audioContextRef.current?.close?.();
    };
  }, []);

  return {
    status, error, stopReason, localStream, micOn, camOn, peers, devices, selectedDevices,
    audioBlocked, deviceNotice, micLevel, connectionNotice, setRemoteVideoRef,
    joinCall, leaveCall, toggleMic, toggleCam, switchCamera: (id) => replaceTrack('video', id),
    switchMicrophone: (id) => replaceTrack('audio', id), setSpeaker, playRemoteAudio,
    retryConnection,
  };
}
