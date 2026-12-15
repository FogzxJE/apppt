"use client";

import type { RealtimeChannel } from "@supabase/supabase-js";
import { useSyncExternalStore } from "react";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import type { ClassroomBoardState, RoomMessage, UserRole } from "@/types/classroom";

export type RoomTransportListener = (message: RoomMessage) => void;
export type RoomTransportStatus = "SUBSCRIBED" | "CHANNEL_ERROR" | "TIMED_OUT" | "CLOSED" | string;
type RoomTransportEventListener = (payload: unknown) => void;

interface RoomIdentity {
  role: UserRole;
  name: string;
}

class RoomTransport {
  readonly roomId: string;
  readonly clientId: string = crypto.randomUUID();
  private readonly channel: RealtimeChannel | null;
  private identity: RoomIdentity;
  private dataChannel: RTCDataChannel | null = null;
  private readonly listeners = new Set<RoomTransportListener>();
  private readonly statusListeners = new Set<(status: RoomTransportStatus, error?: unknown) => void>();
  private readonly eventListeners = new Map<string, Set<RoomTransportEventListener>>();
  private readonly outboundQueue: RoomMessage[] = [];
  private subscribed = false;
  private channelInitialized = false;
  private latestBoardState: ClassroomBoardState | null = null;
  private boardState: ClassroomBoardState = {
    slides: [],
    currentSlideIndex: 0,
    allowStudentDraw: false,
    revision: 0,
  };
  private readonly boardStateListeners = new Set<() => void>();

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
      .on("broadcast", { event: "teacher_view" }, (raw) => this.emitEvent("teacher_view", this.unwrap(raw)))
      .on("broadcast", { event: "classroom-control" }, (raw) => this.emitEvent("classroom-control", this.unwrap(raw)))
      .on("broadcast", { event: "board-state" }, (raw) => this.emitEvent("board-state", this.unwrap(raw)))
      .on("broadcast", { event: "board-state-sync" }, (raw) => this.emitEvent("board-state-sync", this.unwrap(raw)))
      .on("broadcast", { event: "board-patch" }, (raw) => this.emitEvent("board-patch", this.unwrap(raw)))
      .on("broadcast", { event: "sync-chunk" }, (raw) => this.emitEvent("sync-chunk", this.unwrap(raw)))
      .on("broadcast", { event: "cursor_presence" }, (raw) => this.emitEvent("cursor_presence", this.unwrap(raw)))
      .on("broadcast", { event: "sync_request" }, (raw) => this.emitEvent("sync_request", this.unwrap(raw)))
      .on("broadcast", { event: "request-board-sync" }, (raw) => this.emitEvent("request-board-sync", this.unwrap(raw)))
      .on("broadcast", { event: "sync_snapshot" }, (raw) => this.emitEvent("sync_snapshot", this.unwrap(raw)))
      .on("broadcast", { event: "spotlight_state" }, (raw) => this.emitEvent("spotlight_state", this.unwrap(raw)))
      .on("presence", { event: "sync" }, () => {
        const state = this.presenceState<{ boardState?: ClassroomBoardState }>();
        for (const presences of Object.values(state)) {
          const boardState = presences.at(-1)?.boardState;
          if (boardState) {
            this.latestBoardState = boardState;
            this.dispatch({ type: "board-state", state: boardState }, "Presence");
          }
        }
        this.emitEvent("presence:sync", undefined);
      })
      .on("presence", { event: "leave" }, (raw) => {
        this.emitEvent("presence:leave", raw);
      });
    this.channelInitialized = true;
    void this.channel.subscribe((status, error) => {
      this.subscribed = status === "SUBSCRIBED";
      for (const listener of this.statusListeners) listener(status, error);
      if (!this.subscribed) return;
      while (this.outboundQueue.length > 0) {
        const queued = this.outboundQueue.shift();
        if (!queued) continue;
        const internal = queued as RoomMessage & { __event?: string; __payload?: unknown };
        if (internal.__event) void this.channel?.send({ type: "broadcast", event: internal.__event, payload: internal.__payload });
        else void this.sendRealtime(queued);
      }
    });
  }

  setIdentity(identity: RoomIdentity): void {
    this.identity = identity;
  }

  getLatestBoardState(): ClassroomBoardState | null {
    return this.latestBoardState ?? this.boardState;
  }

  getBoardState(): ClassroomBoardState {
    return this.boardState;
  }

  subscribeBoardState(listener: () => void): () => void {
    this.boardStateListeners.add(listener);
    return () => this.boardStateListeners.delete(listener);
  }

  updateTeacherBoardState(
    updater: (previous: ClassroomBoardState) => ClassroomBoardState,
  ): ClassroomBoardState {
    const next = updater(this.boardState);
    this.boardState = { ...next, revision: this.boardState.revision + 1 };
    this.latestBoardState = this.boardState;
    this.notifyBoardState();
    this.send({ type: "board-state", state: this.boardState });
    return this.boardState;
  }

  applyIncomingBoardState(incoming: ClassroomBoardState): void {
    this.boardState = incoming;
    this.latestBoardState = incoming;
    this.notifyBoardState();
  }

  private notifyBoardState(): void {
    for (const listener of this.boardStateListeners) listener();
  }

  on(event: string, listener: RoomTransportEventListener): () => void {
    const listeners = this.eventListeners.get(event) ?? new Set<RoomTransportEventListener>();
    listeners.add(listener);
    this.eventListeners.set(event, listeners);
    return () => listeners.delete(listener);
  }

  presenceState<T>(): Record<string, T[]> {
    return (this.channel?.presenceState() ?? {}) as Record<string, T[]>;
  }

  async track(state: Record<string, unknown>): Promise<void> {
    if (this.channel && this.subscribed) await this.channel.track(state);
  }

  sendEvent(event: string, payload: unknown): void {
    if (this.subscribed) void this.channel?.send({ type: "broadcast", event, payload });
    else this.outboundQueue.push({ type: "room-msg", __event: event, __payload: payload } as unknown as RoomMessage);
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
    const wireMessage = message.type === "board-patch" || message.type === "clear-annotations"
      ? { ...message, senderId: this.clientId }
      : message;
    if (wireMessage.type === "board-state") {
      this.boardState = wireMessage.state;
      this.latestBoardState = wireMessage.state;
      this.notifyBoardState();
    }
    if (this.dataChannel?.readyState === "open") this.dataChannel.send(JSON.stringify(wireMessage));
    if (this.subscribed) void this.sendRealtime(wireMessage);
    else this.outboundQueue.push(wireMessage);
    console.log("[RoomSync] sent", wireMessage.type);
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

  private unwrap(raw: unknown): unknown {
    return (raw as { payload?: unknown } | undefined)?.payload ?? raw;
  }

  private emitEvent(event: string, payload: unknown): void {
    for (const listener of this.eventListeners.get(event) ?? []) listener(payload);
  }

  private dispatch(message: RoomMessage, via: "DC" | "RT" | "Presence"): void {
    if (!message || typeof message.type !== "string") return;
    if (message.type === "board-state") this.applyIncomingBoardState(message.state);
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

const EMPTY_BOARD_STATE: ClassroomBoardState = {
  slides: [],
  currentSlideIndex: 0,
  allowStudentDraw: false,
  revision: 0,
};

export function useRoomBoardState(roomId: string, role: UserRole): ClassroomBoardState {
  const transport = transports.get(roomId) ?? getRoomTransport(roomId, role, role === "teacher" ? "Teacher" : "Student");
  return useSyncExternalStore(
    transport ? transport.subscribeBoardState.bind(transport) : () => () => {},
    transport ? transport.getBoardState.bind(transport) : () => EMPTY_BOARD_STATE,
    () => EMPTY_BOARD_STATE,
  );
}

export type { RoomTransport };
