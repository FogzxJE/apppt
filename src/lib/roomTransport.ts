"use client";

import type { RealtimeChannel } from "@supabase/supabase-js";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import type { ClassroomBoardState, RoomMessage, UserRole } from "@/types/classroom";

export type RoomTransportListener = (message: RoomMessage) => void;
export type RoomTransportStatus = "SUBSCRIBED" | "CHANNEL_ERROR" | "TIMED_OUT" | "CLOSED" | string;

interface RoomIdentity {
  role: UserRole;
  name: string;
}

class RoomTransport {
  readonly roomId: string;
  readonly channel: RealtimeChannel | null;
  private identity: RoomIdentity;
  private dataChannel: RTCDataChannel | null = null;
  private readonly listeners = new Set<RoomTransportListener>();
  private readonly statusListeners = new Set<(status: RoomTransportStatus, error?: unknown) => void>();
  private readonly outboundQueue: RoomMessage[] = [];
  private subscribed = false;
  private latestBoardState: ClassroomBoardState | null = null;

  constructor(roomId: string, identity: RoomIdentity) {
    this.roomId = roomId;
    this.identity = identity;
    const supabase = getSupabaseBrowserClient();
    this.channel = supabase?.channel(`room-board-sync-${roomId}`, {
      config: {
        private: false,
        broadcast: { self: false },
        presence: { key: `board-${roomId}` },
      },
    }) ?? null;

    if (!this.channel) return;
    this.channel
      .on("broadcast", { event: "room-msg" }, (raw) => {
        const msg = ((raw as { payload?: unknown } | undefined)?.payload ?? raw) as RoomMessage;
        this.dispatch(msg, "RT");
      })
      .on("presence", { event: "sync" }, () => {
        const state = this.channel?.presenceState<{ boardState?: ClassroomBoardState }>() ?? {};
        for (const presences of Object.values(state)) {
          const boardState = presences.at(-1)?.boardState;
          if (boardState) {
            this.latestBoardState = boardState;
            this.dispatch({ type: "board-state", state: boardState }, "Presence");
          }
        }
      });
    void this.channel.subscribe((status, error) => {
      this.subscribed = status === "SUBSCRIBED";
      for (const listener of this.statusListeners) listener(status, error);
      if (!this.subscribed) return;
      while (this.outboundQueue.length > 0) {
        const queued = this.outboundQueue.shift();
        if (queued) void this.sendRealtime(queued);
      }
    });
  }

  setIdentity(identity: RoomIdentity): void {
    this.identity = identity;
  }

  getLatestBoardState(): ClassroomBoardState | null {
    return this.latestBoardState;
  }

  subscribe(listener: RoomTransportListener): () => void {
    this.listeners.add(listener);
    if (this.latestBoardState) listener({ type: "board-state", state: this.latestBoardState });
    return () => this.listeners.delete(listener);
  }

  onStatus(listener: (status: RoomTransportStatus, error?: unknown) => void): () => void {
    this.statusListeners.add(listener);
    if (this.subscribed) listener("SUBSCRIBED");
    return () => this.statusListeners.delete(listener);
  }

  attachDataChannel(dataChannel: RTCDataChannel): void {
    if (dataChannel.label !== "classroom-sync") return;
    this.dataChannel = dataChannel;
    dataChannel.onopen = () => {
      console.log("[RoomSync] data channel open");
      if (this.identity.role === "teacher" && this.latestBoardState) this.send(this.boardStateMessage(this.latestBoardState));
      if (this.identity.role === "student") this.send({ type: "request-board-state" });
    };
    dataChannel.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as RoomMessage;
        this.dispatch(msg, "DC");
      } catch (error) {
        console.warn("[RoomSync] invalid data channel message", error);
      }
    };
    dataChannel.onclose = () => {
      if (this.dataChannel === dataChannel) this.dataChannel = null;
    };
  }

  send(message: RoomMessage): void {
    if (message.type === "board-state") this.latestBoardState = message.state;
    if (this.dataChannel?.readyState === "open") this.dataChannel.send(JSON.stringify(message));
    if (this.subscribed) void this.sendRealtime(message);
    else this.outboundQueue.push(message);
    console.log("[RoomSync] sent", message.type);
  }

  private boardStateMessage(state: ClassroomBoardState): RoomMessage {
    return { type: "board-state", state };
  }

  private async sendRealtime(message: RoomMessage): Promise<void> {
    if (!this.channel || !this.subscribed) return;
    if (message.type === "board-state" && this.identity.role === "teacher") {
      await this.channel.track({ role: "teacher", name: this.identity.name, boardState: message.state });
    }
    await this.channel.send({ type: "broadcast", event: "room-msg", payload: message });
  }

  private dispatch(message: RoomMessage, via: "DC" | "RT" | "Presence"): void {
    if (!message || typeof message.type !== "string") return;
    if (message.type === "board-state") this.latestBoardState = message.state;
    console.log(`[RoomSync] received via ${via}`, message.type);
    for (const listener of this.listeners) listener(message);
  }
}

export const transports = new Map<string, RoomTransport>();

export function getRoomTransport(roomId: string, role: UserRole, name: string): RoomTransport | null {
  if (typeof window === "undefined") return null;
  const existing = transports.get(roomId);
  if (existing) {
    existing.setIdentity({ role, name });
    return existing;
  }
  const transport = new RoomTransport(roomId, { role, name });
  transports.set(roomId, transport);
  return transport;
}

export type { RoomTransport };
