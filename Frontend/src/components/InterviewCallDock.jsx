import { useEffect, useRef, useState } from 'react';
import { Button, IconButton } from './ui';
import { MicIcon, MicOffIcon, PhoneOffIcon, VideoIcon } from './Icons';
import { VideoTile } from './VideoRoom';

const POSITION_KEY = 'pairpad-interview-call-position';

function readPosition() {
  try {
    const value = JSON.parse(localStorage.getItem(POSITION_KEY));
    return value && typeof value.x === 'number' && typeof value.y === 'number' ? value : { x: 24, y: 24 };
  } catch {
    return { x: 24, y: 24 };
  }
}

export default function InterviewCallDock({ call, role, userName, ended = false }) {
  const [collapsed, setCollapsed] = useState(ended);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [position, setPosition] = useState(readPosition);
  const [dragging, setDragging] = useState(false);
  const dockRef = useRef(null);
  const dragRef = useRef(null);
  const focusRef = useRef(null);
  const peers = Object.entries(call.peers);
  const peer = peers[0]?.[1];
  const peerId = peers[0]?.[0];
  const peerName = peer?.name || (role === 'interviewer' ? 'Candidate' : 'Interviewer');
  const connected = call.status === 'in-call';

  useEffect(() => {
    if (!sheetOpen) return undefined;
    focusRef.current?.focus();
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setSheetOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previous;
    };
  }, [sheetOpen]);

  useEffect(() => {
    if (!dragging) return undefined;
    const move = (event) => {
      const start = dragRef.current;
      if (!start) return;
      setPosition({ x: Math.max(8, start.x + event.clientX - start.clientX), y: Math.max(8, start.y + event.clientY - start.clientY) });
    };
    const end = () => {
      setDragging(false);
      try { localStorage.setItem(POSITION_KEY, JSON.stringify(position)); } catch { /* optional persistence */ }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end, { once: true });
    return () => window.removeEventListener('pointermove', move);
  }, [dragging, position]);

  const startDrag = (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    dragRef.current = { clientX: event.clientX, clientY: event.clientY, x: position.x, y: position.y };
    setDragging(true);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const controls = (
    <div className="iv-call-controls" role="group" aria-label="Interview call controls">
      <IconButton aria-pressed={!call.micOn} className={!call.micOn ? 'active' : ''} label={!call.micOn ? 'Unmute microphone' : 'Mute microphone'} onClick={call.toggleMic}>
        {!call.micOn ? <MicOffIcon /> : <MicIcon />}
      </IconButton>
      <IconButton aria-pressed={!call.camOn} className={!call.camOn ? 'active' : ''} label={!call.camOn ? 'Turn on camera' : 'Turn off camera'} onClick={call.toggleCam}><VideoIcon /></IconButton>
      <IconButton label="Device settings" onClick={() => setSheetOpen(true)}>⚙</IconButton>
      <IconButton className="hangup" label="Leave call" onClick={call.leaveCall}><PhoneOffIcon /></IconButton>
    </div>
  );

  const devices = (
    <div className="iv-call-devices">
      <label>Camera<select value={call.selectedDevices.videoinput} onChange={(event) => call.switchCamera(event.target.value)}>{call.devices.videoinput.map((device) => <option key={device.deviceId} value={device.deviceId}>{device.label || 'Camera'}</option>)}</select></label>
      <label>Microphone<select value={call.selectedDevices.audioinput} onChange={(event) => call.switchMicrophone(event.target.value)}>{call.devices.audioinput.map((device) => <option key={device.deviceId} value={device.deviceId}>{device.label || 'Microphone'}</option>)}</select></label>
      {call.devices.audiooutput.length > 0 && typeof HTMLMediaElement.prototype.setSinkId === 'function' && <label>Speaker<select value={call.selectedDevices.audiooutput} onChange={(event) => call.setSpeaker(event.target.value)}>{call.devices.audiooutput.map((device) => <option key={device.deviceId} value={device.deviceId}>{device.label || 'Speaker'}</option>)}</select></label>}
      <div className="cc-mic-meter" aria-label="Microphone level"><span style={{ width: `${Math.round(call.micLevel * 100)}%` }} /></div>
    </div>
  );

  const content = (
    <>
      <div className="iv-call-handle" onPointerDown={startDrag} aria-label="Move call dock">
        <strong>{connected ? peerName : 'Video call'}</strong>
        <span>{connected ? 'Live' : 'Not joined'}</span>
        <button type="button" onPointerDown={(event) => event.stopPropagation()} onClick={() => setCollapsed((value) => !value)} aria-label={collapsed ? 'Expand call dock' : 'Collapse call dock'}>{collapsed ? 'Expand' : 'Collapse'}</button>
      </div>
      {!collapsed && (
        <>
          <div className="iv-call-grid">
            {peer && <VideoTile id={peerId} name={peerName} stream={peer.stream} videoEnabled={peer.video} audioEnabled={peer.audio} connection={peer.connection} setRemoteVideoRef={call.setRemoteVideoRef} speakerId={call.selectedDevices.audiooutput} onRetry={call.retryConnection} />}
            {connected && <VideoTile id="local" name={userName} stream={call.localStream} muted local videoEnabled={call.camOn} audioEnabled={call.micOn} />}
          </div>
          {call.audioBlocked && <Button size="small" onClick={call.playRemoteAudio}>Tap to enable sound</Button>}
          {call.connectionNotice && <div className="cc-video-banner" aria-live="polite">{call.connectionNotice}</div>}
          {call.deviceNotice && <div className="cc-video-banner" aria-live="polite">{call.deviceNotice}</div>}
          {connected && controls}
          {call.status === 'idle' && <Button variant="primary" onClick={call.joinCall}>Join call</Button>}
          {call.status === 'idle' && <Button onClick={() => setSheetOpen(true)}>Check camera and microphone</Button>}
          {ended && <small className="iv-call-note">Call stays open until you leave.</small>}
        </>
      )}
      {collapsed && <div className="iv-call-pill"><span>{peerName}</span><span>{call.micOn ? 'Mic on' : 'Muted'}</span><button type="button" onClick={() => setCollapsed(false)} aria-label="Expand call dock">Expand</button></div>}
    </>
  );

  return (
    <>
      <aside ref={dockRef} className={`iv-call-dock${collapsed ? ' is-collapsed' : ''}${call.status === 'idle' ? ' is-idle' : ''}${dragging ? ' is-dragging' : ''}`} style={{ '--dock-x': `${position.x}px`, '--dock-y': `${position.y}px` }}>
        {content}
        {call.status === 'in-call' && peers.length > 0 && <span className="iv-call-status" aria-live="polite">{role === 'interviewer' ? 'Candidate is in the call' : 'Interviewer is waiting in the call'}</span>}
      </aside>
      {sheetOpen && <div className="iv-call-sheet-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setSheetOpen(false); }}>
        <section className="iv-call-sheet" role="dialog" aria-modal="true" aria-label="Call controls">
          <button ref={focusRef} type="button" className="iv-call-sheet-close" onClick={() => setSheetOpen(false)}>Close</button>
          <div className="iv-call-grid">
            {peer && <VideoTile id={peerId} name={peerName} stream={peer.stream} videoEnabled={peer.video} audioEnabled={peer.audio} connection={peer.connection} setRemoteVideoRef={call.setRemoteVideoRef} speakerId={call.selectedDevices.audiooutput} onRetry={call.retryConnection} />}
            {connected && <VideoTile id="local" name={userName} stream={call.localStream} muted local videoEnabled={call.camOn} audioEnabled={call.micOn} />}
          </div>
          {connected && controls}
          {devices}
        </section>
      </div>}
    </>
  );
}
