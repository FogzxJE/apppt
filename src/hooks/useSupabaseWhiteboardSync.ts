"use client";

import { useEffect, useRef, useState } from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import {
  atom,
  createPresenceStateDerivation,
  InstancePresenceRecordType,
  react,
  type Editor,
  type TLInstancePresence,
  type TLPageId,
  type TLRecord,
  type TLStore,
} from "tldraw";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import type {
  ParticipantIdentity,
  PeerSummary,
  SyncConnectionStatus,
  UserRole,
} from "@/types/classroom";

const ROLE_COLORS: Record<UserRole, string> = {
  teacher: "#4F46E5",
  student: "#059669",
};

const STORE_DIFF_BATCH_MS = 32;
const PRESENCE_THROTTLE_MS = 40;

interface StoreDiffPayload {
  senderId: string;
  upserts: TLRecord[];
  removed: TLRecord["id"][];
}

interface CursorPresencePayload {
  senderId: string;
  role: UserRole;
  presence: TLInstancePresence;
}

interface SyncRequestPayload {
  senderId: string;
}

interface SyncSnapshotPayload {
  senderId: string;
  targetId?: string;
  records: TLRecord[];
}

interface SpotlightStatePayload {
  senderId: string;
  role: UserRole;
  active: boolean;
}

interface TeacherViewPayload {
  senderId: string;
  role: UserRole;
  pageId: TLPageId;
  camera: { x: number; y: number; z: number };
  allowStudentDraw: boolean;
}

interface PresenceTrackState {
  id: string;
  name: string;
  role: UserRole;
  color: string;
  spotlightActive: boolean;
  pageId?: TLPageId;
  camera?: { x: number; y: number; z: number };
  allowStudentDraw?: boolean;
}

interface UseSupabaseWhiteboardSyncOptions {
  roomId: string;
  participant: ParticipantIdentity;
  supabaseConfigured: boolean;
  store: TLStore;
  editor: Editor | null;
  followTeacher: boolean;
  onFollowTeacherChange: (next: boolean) => void;
  allowStudentDraw: boolean;
}

export function getParticipantColor(role: UserRole): string {
  return ROLE_COLORS[role];
}

function isDocumentRecord(record: TLRecord): boolean {
  return (
    record.typeName === "shape" ||
    record.typeName === "asset" ||
    record.typeName === "binding" ||
    record.typeName === "page" ||
    record.typeName === "document"
  );
}

export function useSupabaseWhiteboardSync({
  roomId,
  participant,
  supabaseConfigured,
  store,
  editor,
  followTeacher,
  onFollowTeacherChange,
  allowStudentDraw,
}: UseSupabaseWhiteboardSyncOptions) {
  const [syncStatus, setSyncStatus] = useState<SyncConnectionStatus>(() =>
    supabaseConfigured ? "connecting" : "preview"
  );
  const [syncError, setSyncError] = useState<string | null>(null);
  const [remotePeers, setRemotePeers] = useState<PeerSummary[]>([]);
  const [remoteAllowStudentDraw, setRemoteAllowStudentDraw] = useState(false);

  const channelRef = useRef<RealtimeChannel | null>(null);
  const isSubscribedRef = useRef<boolean>(false);
  const hasAppliedInitialSnapshotRef = useRef<boolean>(false);
  const followTeacherRef = useRef<boolean>(followTeacher);
  const onFollowTeacherChangeRef = useRef(onFollowTeacherChange);
  const lastTeacherSpotlightRef = useRef<boolean>(false);
  const lastLocalPresenceRef = useRef<TLInstancePresence | null>(null);

  useEffect(() => {
    followTeacherRef.current = followTeacher;
    onFollowTeacherChangeRef.current = onFollowTeacherChange;
  }, [followTeacher, onFollowTeacherChange]);

  const participantColor = getParticipantColor(participant.role);

  // Main Supabase Realtime subscription effect (document diffs, cursors, presence, initial sync)
  useEffect(() => {
    const supabase = getSupabaseBrowserClient();
    if (!supabaseConfigured || !supabase || !editor) {
      return;
    }

    const activeEditor = editor;
    let isDisposed = false;
    hasAppliedInitialSnapshotRef.current = false;

    const channel = supabase.channel(`room-${roomId}`, {
      config: {
        private: false,
        broadcast: { self: false },
        presence: { key: participant.id },
      },
    });
    channelRef.current = channel;
    isSubscribedRef.current = false;

    // 1. Batched document diff broadcast queue
    const pendingUpserts = new Map<string, TLRecord>();
    const pendingRemoves = new Set<TLRecord["id"]>();
    let diffFlushTimer: ReturnType<typeof setTimeout> | null = null;

    function flushDiffBatch() {
      diffFlushTimer = null;
      if (isDisposed || !isSubscribedRef.current) return;
      if (pendingUpserts.size === 0 && pendingRemoves.size === 0) return;

      const upserts = Array.from(pendingUpserts.values());
      const removed = Array.from(pendingRemoves.values());
      pendingUpserts.clear();
      pendingRemoves.clear();

      void channel.send({
        type: "broadcast",
        event: "store_diff",
        payload: {
          senderId: participant.id,
          upserts,
          removed,
        } satisfies StoreDiffPayload,
      });
    }

    function scheduleDiffFlush() {
      if (diffFlushTimer !== null) return;
      diffFlushTimer = setTimeout(flushDiffBatch, STORE_DIFF_BATCH_MS);
    }

    const unsubscribeStore = store.listen(
      (entry) => {
        if (isDisposed) return;

        for (const record of Object.values(entry.changes.added)) {
          pendingRemoves.delete(record.id);
          pendingUpserts.set(record.id, record);
        }
        for (const [, toRecord] of Object.values(entry.changes.updated)) {
          pendingRemoves.delete(toRecord.id);
          pendingUpserts.set(toRecord.id, toRecord);
        }
        for (const removedId of Object.keys(
          entry.changes.removed
        ) as TLRecord["id"][]) {
          pendingUpserts.delete(removedId);
          pendingRemoves.add(removedId);
        }

        scheduleDiffFlush();
      },
      { source: "user", scope: "document" }
    );

    // 2. Local presence derivation + throttled cursor/viewport broadcast
    const syncUser = atom("brightboardSyncUser", {
      id: participant.id,
      name: participant.name,
      color: participantColor,
    });
    const $localPresence = createPresenceStateDerivation(
      syncUser,
      InstancePresenceRecordType.createId(participant.id)
    )(store);

    let lastPresenceSentAt = 0;
    let presenceTimer: ReturnType<typeof setTimeout> | null = null;
    let teacherViewTimer: ReturnType<typeof setInterval> | null = null;

    function getTeacherView(): TeacherViewPayload {
      const camera = activeEditor.getCamera();
      return {
        senderId: participant.id,
        role: participant.role,
        pageId: activeEditor.getCurrentPageId(),
        camera: { x: camera.x, y: camera.y, z: camera.z },
        allowStudentDraw,
      };
    }

    function applyTeacherView(data: TeacherViewPayload) {
      if (participant.role !== "student" || data.role !== "teacher") return;
      const pageId = data.pageId as TLPageId;
      if (store.has(pageId) && activeEditor.getCurrentPageId() !== pageId) {
        activeEditor.setCurrentPage(pageId);
      }
      activeEditor.setCamera(data.camera, { immediate: true });
      setRemoteAllowStudentDraw(data.allowStudentDraw);
    }

    function sendLatestPresence() {
      presenceTimer = null;
      if (isDisposed || !isSubscribedRef.current) return;
      const presence = lastLocalPresenceRef.current;
      if (!presence) return;

      lastPresenceSentAt = Date.now();
      void channel.send({
        type: "broadcast",
        event: "cursor_presence",
        payload: {
          senderId: participant.id,
          role: participant.role,
          presence,
        } satisfies CursorPresencePayload,
      });

      if (participant.role === "teacher") {
        const teacherView = getTeacherView();
        void channel.track({
          id: participant.id,
          name: participant.name,
          role: participant.role,
          color: participantColor,
          spotlightActive: followTeacherRef.current,
          pageId: teacherView.pageId,
          camera: teacherView.camera,
          allowStudentDraw,
        } satisfies PresenceTrackState);
        void channel.send({ type: "broadcast", event: "teacher_view", payload: teacherView });
      }
    }

    const stopPresenceReactor = react("broadcast local tldraw presence", () => {
      const presence = $localPresence.get();
      if (!presence) return;
      lastLocalPresenceRef.current = presence;

      if (!isSubscribedRef.current || isDisposed) return;

      const elapsed = Date.now() - lastPresenceSentAt;
      if (elapsed >= PRESENCE_THROTTLE_MS) {
        if (presenceTimer !== null) {
          clearTimeout(presenceTimer);
          presenceTimer = null;
        }
        sendLatestPresence();
      } else if (presenceTimer === null) {
        presenceTimer = setTimeout(
          sendLatestPresence,
          PRESENCE_THROTTLE_MS - elapsed
        );
      }
    });

    channel.on("broadcast", { event: "teacher_view" }, ({ payload }) => {
      if (isDisposed) return;
      const data = payload as TeacherViewPayload | undefined;
      if (!data || data.senderId === participant.id) return;
      applyTeacherView(data);
    });

    // 3. Incoming Realtime Broadcast Handlers
    channel.on("broadcast", { event: "store_diff" }, ({ payload }) => {
      if (isDisposed) return;
      const data = payload as StoreDiffPayload | undefined;
      if (!data || data.senderId === participant.id) return;

      store.mergeRemoteChanges(() => {
        if (data.upserts?.length) {
          store.put(data.upserts);
        }
        if (data.removed?.length) {
          const existing = data.removed.filter((id) => store.has(id));
          if (existing.length) {
            store.remove(existing);
          }
        }
      });
    });

    channel.on("broadcast", { event: "cursor_presence" }, ({ payload }) => {
      if (isDisposed) return;
      const data = payload as CursorPresencePayload | undefined;
      if (!data || data.senderId === participant.id || !data.presence) return;

      const targetPageId = store.has(data.presence.currentPageId)
        ? data.presence.currentPageId
        : activeEditor.getCurrentPageId();

      const normalizedPresence: TLInstancePresence = {
        ...data.presence,
        id: InstancePresenceRecordType.createId(data.senderId),
        userId: data.senderId,
        currentPageId: targetPageId,
        // Normalize timestamp to receiver's clock so minor clock drift never hides cursors
        lastActivityTimestamp: Date.now(),
      };

      store.mergeRemoteChanges(() => {
        store.put([normalizedPresence]);
      });

    });

    channel.on("broadcast", { event: "sync_request" }, ({ payload }) => {
      if (isDisposed || !isSubscribedRef.current) return;
      const data = payload as SyncRequestPayload | undefined;
      if (!data || data.senderId === participant.id) return;

      const docRecords = store.allRecords().filter(isDocumentRecord);
      const hasContent = docRecords.some(
        (rec) => rec.typeName === "shape" || rec.typeName === "asset"
      );
      if (!hasContent) return;

      void channel.send({
        type: "broadcast",
        event: "sync_snapshot",
        payload: {
          senderId: participant.id,
          targetId: data.senderId,
          records: docRecords,
        } satisfies SyncSnapshotPayload,
      });
    });

    channel.on("broadcast", { event: "sync_snapshot" }, ({ payload }) => {
      if (isDisposed) return;
      const data = payload as SyncSnapshotPayload | undefined;
      if (!data || data.senderId === participant.id) return;
      if (data.targetId && data.targetId !== participant.id) return;
      if (hasAppliedInitialSnapshotRef.current) return;

      hasAppliedInitialSnapshotRef.current = true;
      if (!data.records?.length) return;

      store.mergeRemoteChanges(() => {
        store.put(data.records);
      });
    });

    channel.on("broadcast", { event: "spotlight_state" }, ({ payload }) => {
      if (isDisposed) return;
      const data = payload as SpotlightStatePayload | undefined;
      if (!data || data.senderId === participant.id) return;

      if (participant.role === "student" && data.role === "teacher") {
        lastTeacherSpotlightRef.current = data.active;
        onFollowTeacherChangeRef.current(data.active);
      }
    });

    // 4. Presence join/leave/sync handlers
    channel.on("presence", { event: "sync" }, () => {
      if (isDisposed) return;
      const state = channel.presenceState<PresenceTrackState>();
      const peers: PeerSummary[] = [];

      for (const [key, presences] of Object.entries(state)) {
        if (key === participant.id || !presences?.length) continue;
        const latest = presences[presences.length - 1];
        peers.push({
          id: latest.id || key,
          name: latest.name || (latest.role === "teacher" ? "Teacher" : "Student"),
          role: latest.role === "teacher" ? "teacher" : "student",
          color: latest.color || getParticipantColor(latest.role),
          spotlightActive: Boolean(latest.spotlightActive),
        });
        if (participant.role === "student" && latest.role === "teacher" && latest.pageId && latest.camera) {
          applyTeacherView({
            senderId: latest.id || key,
            role: "teacher",
            pageId: latest.pageId,
            camera: latest.camera,
            allowStudentDraw: Boolean(latest.allowStudentDraw),
          });
        }
      }

      setRemotePeers(peers);

      if (participant.role === "student") {
        const activeTeacher = peers.find((p) => p.role === "teacher");
        const spotlightOn = Boolean(activeTeacher?.spotlightActive);
        if (spotlightOn !== lastTeacherSpotlightRef.current) {
          lastTeacherSpotlightRef.current = spotlightOn;
          onFollowTeacherChangeRef.current(spotlightOn);
        }
      }
    });

    channel.on("presence", { event: "leave" }, ({ key }) => {
      if (isDisposed || !key || key === participant.id) return;
      const presenceId = InstancePresenceRecordType.createId(key);
      store.mergeRemoteChanges(() => {
        if (store.has(presenceId)) {
          store.remove([presenceId]);
        }
      });
    });

    // 5. Subscribe & announce presence + request initial board state
    channel.subscribe((status, err) => {
      if (isDisposed) return;

      if (status === "SUBSCRIBED") {
        isSubscribedRef.current = true;
        setSyncStatus("live");
        setSyncError(null);

        void channel.track({
          id: participant.id,
          name: participant.name,
          role: participant.role,
          color: participantColor,
          spotlightActive:
            participant.role === "teacher" ? followTeacherRef.current : false,
          ...(participant.role === "teacher" ? {
            pageId: activeEditor.getCurrentPageId(),
            camera: activeEditor.getCamera(),
            allowStudentDraw,
          } : {}),
        } satisfies PresenceTrackState);

        void channel.send({
          type: "broadcast",
          event: "sync_request",
          payload: { senderId: participant.id } satisfies SyncRequestPayload,
        });

        sendLatestPresence();
        if (participant.role === "teacher") {
          teacherViewTimer = setInterval(() => {
            if (!isSubscribedRef.current || isDisposed) return;
            const teacherView = getTeacherView();
            void channel.send({ type: "broadcast", event: "teacher_view", payload: teacherView });
            void channel.track({
              id: participant.id,
              name: participant.name,
              role: participant.role,
              color: participantColor,
              spotlightActive: followTeacherRef.current,
              pageId: teacherView.pageId,
              camera: teacherView.camera,
              allowStudentDraw,
            } satisfies PresenceTrackState);
          }, 60);
        }
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        isSubscribedRef.current = false;
        setSyncStatus("error");
        const errorText = err instanceof Error ? err.message : String(err ?? "No error details were provided.");
        setSyncError(errorText);
        console.error(`[Supabase Realtime] room-${roomId} ${status}: ${errorText}`, err);
      } else if (status === "CLOSED") {
        isSubscribedRef.current = false;
      }
    });

    return () => {
      isDisposed = true;
      isSubscribedRef.current = false;
      channelRef.current = null;
      if (diffFlushTimer !== null) clearTimeout(diffFlushTimer);
      if (presenceTimer !== null) clearTimeout(presenceTimer);
      if (teacherViewTimer !== null) clearInterval(teacherViewTimer);
      unsubscribeStore();
      stopPresenceReactor();
      void channel.untrack();
      void supabase.removeChannel(channel);
    };
  }, [
    editor,
    participant.id,
    participant.name,
    participant.role,
    participantColor,
    roomId,
    store,
    supabaseConfigured,
    allowStudentDraw,
  ]);

  // Keep Teacher's Spotlight state synced in Presence & Broadcast
  useEffect(() => {
    const channel = channelRef.current;
    if (!channel || !isSubscribedRef.current) return;
    if (participant.role !== "teacher") return;

    void channel.track({
      id: participant.id,
      name: participant.name,
      role: participant.role,
      color: participantColor,
      spotlightActive: followTeacher,
    } satisfies PresenceTrackState);

    void channel.send({
      type: "broadcast",
      event: "spotlight_state",
      payload: {
        senderId: participant.id,
        role: "teacher",
        active: followTeacher,
      } satisfies SpotlightStatePayload,
    });
  }, [
    followTeacher,
    participant.id,
    participant.name,
    participant.role,
    participantColor,
  ]);

  return {
    syncStatus,
    syncError,
    remotePeers,
    remoteAllowStudentDraw,
    teacherSpotlightActive: remotePeers.some(
      (p) => p.role === "teacher" && p.spotlightActive
    ),
  };
}
