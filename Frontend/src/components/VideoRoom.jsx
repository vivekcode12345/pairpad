import { useCallback, useEffect, useState } from 'react';
import { Avatar, Button, IconButton } from './ui';
import { MicIcon, MicOffIcon, PhoneOffIcon, VideoIcon } from './Icons';
import { useCall } from '../hooks/useCall';

export function VideoTile({ id, name, stream, muted = false, local = false, videoEnabled = true, connection = 'connected', audioEnabled = true, setRemoteVideoRef, speakerId, onRetry }) {
  const setVideoRef = useCallback((node) => {
    if (!node) {
      if (!local) setRemoteVideoRef(id, null);
      return;
    }
    node.srcObject = stream || null;
    if (!local) {
      setRemoteVideoRef(id, node);
      if (speakerId && typeof node.setSinkId === 'function') node.setSinkId(speakerId).catch(() => {});
    }
  }, [id, local, setRemoteVideoRef, speakerId, stream]);

  const showVideo = stream && videoEnabled && connection !== 'failed';

  return (
    <div className={`cc-video-tile${local ? ' local' : ''}`}>
      <video className={showVideo ? '' : 'cc-visually-hidden'} ref={setVideoRef} autoPlay muted={muted} playsInline />
      {!showVideo && <Avatar name={name} />}
      <span>{name}{local ? ' (you)' : ''}</span>
      {connection === 'reconnecting' && <span className="cc-video-status">Reconnecting…</span>}
      {connection === 'failed' && <button className="cc-video-status" onClick={() => onRetry(id)}>Retry connection</button>}
      {!audioEnabled && <span className="cc-video-status">🔇</span>}
      {!videoEnabled && !showVideo && <span className="cc-video-status">📷</span>}
    </div>
  );
}

export default function VideoRoom({ socket, userName, participants, roomReady = true }) {
  const [showDevices, setShowDevices] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const { status, error, stopReason, localStream, micOn, camOn, peers, devices, selectedDevices, audioBlocked, deviceNotice, micLevel, connectionNotice, setRemoteVideoRef, joinCall, leaveCall, toggleMic, toggleCam, switchCamera, switchMicrophone, setSpeaker, playRemoteAudio, retryConnection } = useCall({
    socket,
    userName,
    participants,
    roomReady,
  });

  const handleLeave = useCallback(() => {
    leaveCall();
  }, [leaveCall]);

  useEffect(() => {
    if (status === 'in-call') playRemoteAudio();
  }, [peers, playRemoteAudio, status]);

  return (
    <section className="cc-video-room">
      <div className="cc-video-heading">
        <h2>Video room</h2>
        <span>{status === 'in-call' ? 'Live' : status === 'starting' ? 'Starting…' : 'Off'}</span>
      </div>
      <div className="cc-video-grid">
        {status === 'in-call' && <VideoTile
          id="local"
          name={userName}
          stream={localStream}
          muted
          local
          videoEnabled={camOn}
          connection="connected"
          audioEnabled={micOn}
        />}
        {Object.entries(peers).map(([id, peer]) => (
          <VideoTile
            key={id}
            id={id}
            name={peer.name}
            stream={peer.stream}
            videoEnabled={peer.video}
            connection={peer.connection}
            audioEnabled={peer.audio}
            setRemoteVideoRef={setRemoteVideoRef}
            speakerId={selectedDevices.audiooutput}
            onRetry={retryConnection}
          />
        ))}
      </div>
      {status === 'in-call' && audioBlocked && <Button variant="primary" onClick={playRemoteAudio}>Tap to enable sound</Button>}
      {connectionNotice && <div className="cc-video-banner" aria-live="polite">{connectionNotice}</div>}
      {Object.entries(peers).some(([, peer]) => peer.audioWarning) && <div className="cc-video-banner" aria-live="polite">We can&apos;t hear a participant. They may be muted, or their microphone isn&apos;t working.</div>}
      {error && <div className="cc-video-error">{error}</div>}
      {deviceNotice && <div className="cc-video-banner" aria-live="polite">{deviceNotice} <Button size="small" onClick={() => joinCall()}>Retry</Button></div>}
      <div className="cc-video-actions">
        {status === 'idle' ? (
          <>
            <Button size="small" variant="primary" onClick={joinCall}>Join call</Button>
            <Button size="small" onClick={() => { setPreviewOpen((value) => !value); setShowDevices(true); }}>Check camera and microphone</Button>
          </>
        ) : (
          <div className="cc-call-controls" role="group" aria-label="Call controls">
            <IconButton className={!micOn ? 'active' : ''} label={!micOn ? 'Unmute microphone' : 'Mute microphone'} onClick={toggleMic}>
              {!micOn ? <MicOffIcon /> : <MicIcon />}
            </IconButton>
            <IconButton className={!camOn ? 'active' : ''} label={!camOn ? 'Turn on camera' : 'Turn off camera'} onClick={toggleCam}>
              <VideoIcon />
            </IconButton>
            <IconButton className="hangup" label="Leave call" onClick={handleLeave}>
              <PhoneOffIcon />
            </IconButton>
            <IconButton label="Device settings" onClick={() => setShowDevices((value) => !value)}>⚙</IconButton>
          </div>
        )}
      </div>
      {(showDevices || previewOpen) && <div className="cc-video-devices">
        {previewOpen && localStream && <video className="cc-video-preview" ref={(node) => { if (node) { node.srcObject = localStream; node.muted = true; node.play().catch(() => {}); } }} autoPlay muted playsInline />}
        <label>Camera<select value={selectedDevices.videoinput} onChange={(event) => switchCamera(event.target.value)}>{devices.videoinput.map((device) => <option key={device.deviceId} value={device.deviceId}>{device.label || 'Camera'}</option>)}</select></label>
        <label>Microphone<select value={selectedDevices.audioinput} onChange={(event) => switchMicrophone(event.target.value)}>{devices.audioinput.map((device) => <option key={device.deviceId} value={device.deviceId}>{device.label || 'Microphone'}</option>)}</select></label>
        {devices.audiooutput.length > 0 && <label>Speaker<select value={selectedDevices.audiooutput} onChange={(event) => setSpeaker(event.target.value)}>{devices.audiooutput.map((device) => <option key={device.deviceId} value={device.deviceId}>{device.label || 'Speaker'}</option>)}</select></label>}
        <div className="cc-mic-meter" aria-label="Microphone level"><span style={{ width: `${Math.round(micLevel * 100)}%` }} /></div>
        <Button size="small" onClick={() => {
          const AudioContext = window.AudioContext || window.webkitAudioContext;
          if (!AudioContext) return;
          const context = new AudioContext();
          const oscillator = context.createOscillator();
          const gain = context.createGain();
          oscillator.frequency.value = 440;
          oscillator.connect(gain).connect(context.destination);
          oscillator.start();
          oscillator.stop(context.currentTime + 0.6);
          oscillator.onended = () => context.close();
        }}>Test speaker</Button>
      </div>}
      {stopReason && <small className="cc-video-stop-reason">{stopReason}</small>}
    </section>
  );
}
