"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { getRoomTransport } from "@/lib/roomTransport";
import type { ParticipantIdentity, RoomMessage, UserRole, VideoCallState } from "@/types/classroom";

const ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
];

interface UseDailyCallOptions {
  roomId: string;
  participant: ParticipantIdentity;
  configured: boolean;
  enabled: boolean;
  roomMessageSendRef?: { current: ((message: RoomMessage) => void) | null };
  roomMessageHandlerRef?: { current: ((message: RoomMessage) => void) | null };
  roomMessageOpenRef?: { current: (() => void) | null };
}

export interface WebRTCPeerParticipant {
  id: string; name: string; role: UserRole; local: boolean;
  videoTrack: MediaStreamTrack | null; audioTrack: MediaStreamTrack | null;
  micMuted: boolean; cameraOff: boolean; screenSharing: boolean;
}
export type WebRTCCallStatus = "live" | "waiting" | "local";
export interface DailyCallView {
  callState: VideoCallState; status: WebRTCCallStatus;
  teacher: WebRTCPeerParticipant | null; student: WebRTCPeerParticipant | null;
  localPreview: MediaStream | null; error: string | null;
  toggleMic: () => void; toggleCamera: () => void; toggleScreenShare: () => void;
  leave: () => Promise<void>;
  sendRoomMessage: (message: RoomMessage) => void;
}

interface SignalPayload {
  from: string; to?: string; name?: string; role?: UserRole;
  description?: RTCSessionDescriptionInit; candidate?: RTCIceCandidateInit;
  micMuted?: boolean; cameraOff?: boolean; screenSharing?: boolean;
}

function toStream(track: MediaStreamTrack | null): MediaStream | null { return track ? new MediaStream([track]) : null; }

export function useDailyCall({ roomId, participant, configured, enabled, roomMessageSendRef, roomMessageHandlerRef, roomMessageOpenRef }: UseDailyCallOptions): DailyCallView {
  const channelRef = useRef<ReturnType<NonNullable<ReturnType<typeof getSupabaseBrowserClient>>["channel"]> | null>(null);
  const peerConnectionRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const cameraTrackRef = useRef<MediaStreamTrack | null>(null);
  const screenTrackRef = useRef<MediaStreamTrack | null>(null);
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);
  const dataChannelRef = useRef<RTCDataChannel | null>(null);
  const roomTransportRef = useRef<ReturnType<typeof getRoomTransport>>(null);
  const remotePeerRef = useRef<WebRTCPeerParticipant | null>(null);
  const [remotePeer, setRemotePeer] = useState<WebRTCPeerParticipant | null>(null);
  const [localPreview, setLocalPreview] = useState<MediaStream | null>(null);
  const [localVideoTrack, setLocalVideoTrack] = useState<MediaStreamTrack | null>(null);
  const [localAudioTrack, setLocalAudioTrack] = useState<MediaStreamTrack | null>(null);
  const [callState, setCallState] = useState<VideoCallState>({ micMuted: false, cameraOff: false, screenSharing: false });
  const [status, setStatus] = useState<WebRTCCallStatus>("local");
  const [error, setErrorMessage] = useState<string | null>(null);
  const realtimeErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearRealtimeError = useCallback(() => {
    if (realtimeErrorTimerRef.current !== null) clearTimeout(realtimeErrorTimerRef.current);
    realtimeErrorTimerRef.current = null; setErrorMessage(null);
  }, []);
  const scheduleRealtimeError = useCallback((message: string) => {
    if (realtimeErrorTimerRef.current !== null) clearTimeout(realtimeErrorTimerRef.current);
    realtimeErrorTimerRef.current = setTimeout(() => { realtimeErrorTimerRef.current = null; setErrorMessage(message); setStatus("local"); }, 3000);
  }, []);

  const localParticipant = useMemo<WebRTCPeerParticipant>(() => ({
    id: participant.id, name: participant.name, role: participant.role, local: true,
    videoTrack: localVideoTrack, audioTrack: localAudioTrack,
    micMuted: callState.micMuted, cameraOff: callState.cameraOff, screenSharing: callState.screenSharing,
  }), [callState, localAudioTrack, localVideoTrack, participant.id, participant.name, participant.role]);

  const sendRoomMessage = useCallback((message: RoomMessage) => {
    if (roomTransportRef.current) {
      roomTransportRef.current.send(message);
      return;
    }
    const dataChannel = dataChannelRef.current;
    if (dataChannel?.readyState === "open") {
      dataChannel.send(JSON.stringify(message));
    }
    console.log("[RoomSync] sent", message.type);
  }, []);

  useEffect(() => {
    if (roomMessageSendRef) roomMessageSendRef.current = sendRoomMessage;
    return () => {
      if (roomMessageSendRef?.current === sendRoomMessage) roomMessageSendRef.current = null;
    };
  }, [roomMessageSendRef, sendRoomMessage]);

  const sendSignal = useCallback(async (event: string, payload: Omit<SignalPayload, "from">) => {
    await channelRef.current?.send({ type: "broadcast", event, payload: { ...payload, from: participant.id } });
  }, [participant.id]);
  const flushIce = useCallback(async (connection: RTCPeerConnection) => {
    const queued = pendingIceRef.current.splice(0);
    for (const candidate of queued) await connection.addIceCandidate(candidate);
  }, []);
  const attachDataChannel = useCallback((dataChannel: RTCDataChannel) => {
    if (dataChannel.label !== "classroom-sync") return;
    if (roomTransportRef.current) {
      roomTransportRef.current.attachDataChannel(dataChannel);
      dataChannelRef.current = dataChannel;
      return;
    }
    dataChannelRef.current = dataChannel;
    dataChannel.onopen = () => {
      console.log("[RoomSync] data channel open");
      roomMessageOpenRef?.current?.();
    };
    dataChannel.onmessage = (event) => {
      try {
        const message = JSON.parse(String(event.data)) as RoomMessage;
        console.log("[RoomSync] received", message.type);
        roomMessageHandlerRef?.current?.(message);
      } catch (cause) {
        console.warn("[RoomSync] invalid data channel message", cause);
      }
    };
    dataChannel.onclose = () => {
      if (dataChannelRef.current === dataChannel) dataChannelRef.current = null;
    };
  }, [roomMessageHandlerRef, roomMessageOpenRef]);
  const createConnection = useCallback(() => {
    if (peerConnectionRef.current) return peerConnectionRef.current;
    const connection = new RTCPeerConnection({ iceServers: ICE_SERVERS, iceCandidatePoolSize: 10 });
    peerConnectionRef.current = connection;
    if (participant.role === "teacher") {
      attachDataChannel(connection.createDataChannel("classroom-sync", { ordered: true }));
    } else {
      connection.ondatachannel = (event) => attachDataChannel(event.channel);
    }
    localStreamRef.current?.getTracks().forEach((track) => connection.addTrack(track, localStreamRef.current as MediaStream));
    connection.onicecandidate = (event) => { if (event.candidate) void sendSignal("ice", { to: remotePeerRef.current?.id, candidate: event.candidate.toJSON() }); };
    connection.ontrack = (event) => {
      const stream = event.streams[0] ?? new MediaStream([event.track]);
      const videoTrack = stream.getVideoTracks()[0] ?? (event.track.kind === "video" ? event.track : null);
      const audioTrack = stream.getAudioTracks()[0] ?? (event.track.kind === "audio" ? event.track : null);
      setRemotePeer((current) => current ? { ...current, videoTrack: videoTrack ?? current.videoTrack, audioTrack: audioTrack ?? current.audioTrack } : current);
    };
    connection.onconnectionstatechange = () => {
      if (connection.connectionState === "connected") { clearRealtimeError(); setStatus("live"); }
      else if (["failed", "disconnected", "closed"].includes(connection.connectionState)) setStatus("waiting");
    };
    return connection;
  }, [attachDataChannel, clearRealtimeError, participant.role, sendSignal]);
  const resetConnection = useCallback(() => {
    peerConnectionRef.current?.close(); peerConnectionRef.current = null; pendingIceRef.current = [];
    return createConnection();
  }, [createConnection]);
  const makeOffer = useCallback(async () => {
    if (participant.role !== "teacher" || !remotePeerRef.current) return;
    const existing = peerConnectionRef.current;
    if (existing && ["new", "connecting", "checking"].includes(existing.connectionState) && existing.localDescription) return;
    const connection = existing?.connectionState === "connected" ? existing : resetConnection();
    const offer = await connection.createOffer(); await connection.setLocalDescription(offer);
    await sendSignal("webrtc-offer", { to: remotePeerRef.current.id, description: offer });
  }, [participant.role, resetConnection, sendSignal]);

  useEffect(() => {
    let cancelled = false;
    let peerReadyTimer: ReturnType<typeof setInterval> | null = null;
    const client = configured ? getSupabaseBrowserClient() : null;
    const peerReady = async () => {
      if (!channelRef.current || participant.role !== "student" || peerConnectionRef.current?.connectionState === "connected") return;
      await sendSignal("peer-ready", { name: participant.name, role: participant.role });
    };
    async function start() {
      if (!enabled) return;
      try {
        roomTransportRef.current = getRoomTransport(roomId, participant.role, participant.name);
        const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
        if (cancelled) { stream.getTracks().forEach((track) => track.stop()); return; }
        localStreamRef.current = stream; cameraTrackRef.current = stream.getVideoTracks()[0] ?? null;
        setLocalVideoTrack(cameraTrackRef.current); setLocalAudioTrack(stream.getAudioTracks()[0] ?? null); setLocalPreview(stream); setStatus(client ? "waiting" : "local");
        if (!client) return;
        const channel = client.channel(`classroom-webrtc:${roomId}`, { config: { private: false, broadcast: { self: false } } }); channelRef.current = channel;
        channel
          .on("broadcast", { event: "peer-ready" }, (msg) => {
            const payload = ((msg as { payload?: unknown } | undefined)?.payload ?? msg) as SignalPayload;
            if (payload.from === participant.id || payload.role !== "student") return;
            const peer: WebRTCPeerParticipant = { id: payload.from, name: payload.name ?? "Student", role: "student", local: false, videoTrack: null, audioTrack: null, micMuted: false, cameraOff: false, screenSharing: false };
            remotePeerRef.current = peer; setRemotePeer((current) => current ? { ...current, name: peer.name, role: peer.role } : peer); setStatus("waiting"); void makeOffer();
          })
          .on("broadcast", { event: "webrtc-offer" }, async (msg) => {
            const payload = ((msg as { payload?: unknown } | undefined)?.payload ?? msg) as SignalPayload;
            if (participant.role !== "student" || payload.to !== participant.id || !payload.description) return;
            const peer: WebRTCPeerParticipant = { id: payload.from, name: payload.name ?? "Teacher", role: "teacher", local: false, videoTrack: null, audioTrack: null, micMuted: false, cameraOff: false, screenSharing: false };
            remotePeerRef.current = peer; setRemotePeer((current) => current ? { ...current, name: peer.name, role: peer.role } : peer);
            const connection = peerConnectionRef.current?.signalingState === "stable" ? peerConnectionRef.current : resetConnection();
            await connection.setRemoteDescription(payload.description); await flushIce(connection);
            const answer = await connection.createAnswer(); await connection.setLocalDescription(answer); await sendSignal("webrtc-answer", { to: payload.from, description: answer });
          })
          .on("broadcast", { event: "webrtc-answer" }, async (msg) => {
            const payload = ((msg as { payload?: unknown } | undefined)?.payload ?? msg) as SignalPayload;
            if (participant.role !== "teacher" || payload.to !== participant.id || !payload.description) return;
            const connection = peerConnectionRef.current; if (connection) { await connection.setRemoteDescription(payload.description); await flushIce(connection); }
          })
          .on("broadcast", { event: "ice" }, async (msg) => {
            const payload = ((msg as { payload?: unknown } | undefined)?.payload ?? msg) as SignalPayload;
            if (payload.to !== participant.id || !payload.candidate) return;
            const connection = peerConnectionRef.current; if (!connection?.remoteDescription) pendingIceRef.current.push(payload.candidate); else await connection.addIceCandidate(payload.candidate);
          })
          .on("broadcast", { event: "media_state" }, (msg) => {
            const payload = ((msg as { payload?: unknown } | undefined)?.payload ?? msg) as SignalPayload;
            if (payload.to && payload.to !== participant.id) return;
            setRemotePeer((current) => current ? { ...current, micMuted: payload.micMuted ?? current.micMuted, cameraOff: payload.cameraOff ?? current.cameraOff, screenSharing: payload.screenSharing ?? current.screenSharing } : current);
          })
          .on("broadcast", { event: "leave" }, (msg) => {
            const payload = ((msg as { payload?: unknown } | undefined)?.payload ?? msg) as SignalPayload;
            if (payload.from !== remotePeerRef.current?.id) return;
            peerConnectionRef.current?.close(); peerConnectionRef.current = null; pendingIceRef.current = []; remotePeerRef.current = null; setRemotePeer(null); setStatus("waiting");
          });
        await channel.subscribe(async (subscriptionStatus, subscribeError) => {
          if (subscriptionStatus === "CHANNEL_ERROR" || subscriptionStatus === "TIMED_OUT") {
            const errorText = subscribeError instanceof Error ? subscribeError.message : String(subscribeError ?? "No error details were provided.");
            console.error(`[Supabase Realtime] classroom-webrtc:${roomId} ${subscriptionStatus}: ${errorText}`, subscribeError);
            if (!cancelled) scheduleRealtimeError(`Supabase Realtime ${subscriptionStatus}: ${errorText}`);
          }
          if (subscriptionStatus === "SUBSCRIBED") {
            clearRealtimeError();
            if (participant.role === "student") { await peerReady(); peerReadyTimer = setInterval(() => void peerReady(), 2500); }
          }
        });
      } catch (cause) { if (!cancelled) setErrorMessage(cause instanceof Error ? cause.message : "Camera and microphone are unavailable."); }
    }
    void start();
    return () => {
      cancelled = true; if (peerReadyTimer) clearInterval(peerReadyTimer); clearRealtimeError();
      void channelRef.current?.send({ type: "broadcast", event: "leave", payload: { from: participant.id, to: remotePeerRef.current?.id } }); void channelRef.current?.unsubscribe(); channelRef.current = null;
      peerConnectionRef.current?.close(); peerConnectionRef.current = null; localStreamRef.current?.getTracks().forEach((track) => track.stop()); localStreamRef.current = null; cameraTrackRef.current = null; screenTrackRef.current = null; setLocalVideoTrack(null); setLocalAudioTrack(null);
      dataChannelRef.current?.close(); dataChannelRef.current = null;
    };
  }, [clearRealtimeError, configured, enabled, flushIce, makeOffer, participant.id, participant.name, participant.role, resetConnection, roomId, scheduleRealtimeError, sendSignal]);

  const broadcastMediaState = useCallback((next: Partial<VideoCallState>) => { void sendSignal("media_state", { to: remotePeerRef.current?.id, ...next }); }, [sendSignal]);
  const toggleMic = useCallback(() => { const track = localStreamRef.current?.getAudioTracks()[0]; if (!track) return; const muted = track.enabled; track.enabled = !muted; setCallState((state) => ({ ...state, micMuted: muted })); broadcastMediaState({ micMuted: muted }); }, [broadcastMediaState]);
  const toggleCamera = useCallback(() => { const track = cameraTrackRef.current; if (!track) return; const off = track.enabled; track.enabled = !off; setCallState((state) => ({ ...state, cameraOff: off })); broadcastMediaState({ cameraOff: off }); }, [broadcastMediaState]);
  const toggleScreenShare = useCallback(async () => {
    if (screenTrackRef.current) { screenTrackRef.current.stop(); return; }
    try {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({ video: true }); const screenTrack = displayStream.getVideoTracks()[0]; if (!screenTrack) return;
      screenTrackRef.current = screenTrack; const sender = peerConnectionRef.current?.getSenders().find((item) => item.track?.kind === "video"); if (sender) await sender.replaceTrack(screenTrack);
      setLocalVideoTrack(screenTrack); setLocalPreview(new MediaStream([screenTrack])); setCallState((state) => ({ ...state, screenSharing: true })); broadcastMediaState({ screenSharing: true });
      screenTrack.onended = () => { const cameraTrack = cameraTrackRef.current; const currentSender = peerConnectionRef.current?.getSenders().find((item) => item.track?.kind === "video"); if (currentSender && cameraTrack) void currentSender.replaceTrack(cameraTrack); screenTrackRef.current = null; setLocalVideoTrack(cameraTrack); setLocalPreview(localStreamRef.current); setCallState((state) => ({ ...state, screenSharing: false })); broadcastMediaState({ screenSharing: false }); };
    } catch (cause) { if (cause instanceof DOMException && (cause.name === "NotAllowedError" || cause.name === "AbortError")) return; setErrorMessage("Screen sharing is unavailable in this browser."); }
  }, [broadcastMediaState]);
  const leave = useCallback(async () => { await channelRef.current?.send({ type: "broadcast", event: "leave", payload: { from: participant.id, to: remotePeerRef.current?.id } }); dataChannelRef.current?.close(); dataChannelRef.current = null; peerConnectionRef.current?.close(); peerConnectionRef.current = null; }, [participant.id]);
  const teacher = participant.role === "teacher" ? localParticipant : remotePeer?.role === "teacher" ? remotePeer : null;
  const student = participant.role === "student" ? localParticipant : remotePeer?.role === "student" ? remotePeer : null;
  return { callState, status, teacher, student, localPreview, error, toggleMic, toggleCamera, toggleScreenShare, leave, sendRoomMessage };
}

export function participantVideoStream(participant: WebRTCPeerParticipant | null): MediaStream | null { return toStream(participant?.videoTrack ?? null); }
export function participantAudioStream(participant: WebRTCPeerParticipant | null): MediaStream | null { return toStream(participant?.audioTrack ?? null); }
