"use client";

import "tldraw/tldraw.css";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  atom,
  createTLStore,
  defaultBindingUtils,
  defaultShapeUtils,
  Tldraw,
  useTldrawUser,
  type Editor,
  type TLRecord,
  type TLComponents,
  type TLUserPreferences,
} from "tldraw";
import {
  getParticipantColor,
  useSupabaseWhiteboardSync,
} from "@/hooks/useSupabaseWhiteboardSync";
import type {
  ParticipantIdentity,
  PeerSummary,
  SyncConnectionStatus,
} from "@/types/classroom";
import type { RoomMessage } from "@/types/classroom";
import type { ClassroomBoardState } from "@/types/classroom";
import { getRoomTransport } from "@/lib/roomTransport";

const TLDRAW_COMPONENTS: TLComponents = {
  DebugPanel: null,
  DebugMenu: null,
  HelpMenu: null,
  SharePanel: null,
  Minimap: null,
  PageMenu: null,
};

export interface WhiteboardSyncMeta {
  syncStatus: SyncConnectionStatus;
  syncError?: string | null;
  allowStudentDraw: boolean;
  remotePeers: PeerSummary[];
  teacherSpotlightActive: boolean;
  boardState?: ClassroomBoardState | null;
}

interface TldrawCanvasProps {
  roomId: string;
  participant: ParticipantIdentity;
  supabaseConfigured: boolean;
  followTeacher: boolean;
  onFollowTeacherChange: (next: boolean) => void;
  onSyncMetaChange?: (meta: WhiteboardSyncMeta) => void;
  onEditorReady?: (editor: Editor | null) => void;
  allowStudentDraw: boolean;
  broadcastFullBoardSyncRef?: { current: (() => Promise<void>) | null };
  materialsBucket: string;
  roomMessageSendRef?: { current: ((message: RoomMessage) => void) | null };
  roomMessageHandlerRef?: { current: ((message: RoomMessage) => void) | null };
  roomMessageOpenRef?: { current: (() => void) | null };
}

export function TldrawCanvas({
  roomId,
  participant,
  supabaseConfigured,
  followTeacher,
  onFollowTeacherChange,
  onSyncMetaChange,
  onEditorReady,
  allowStudentDraw,
  broadcastFullBoardSyncRef,
  materialsBucket,
  roomMessageSendRef,
  roomMessageHandlerRef,
  roomMessageOpenRef,
}: TldrawCanvasProps) {
  const [editor, setEditor] = useState<Editor | null>(null);

  const [$collabStatus] = useState(() =>
    atom<"offline" | "online">(
      "brightboardCollabStatus",
      supabaseConfigured ? "offline" : "online"
    )
  );

  const [store] = useState(() =>
    createTLStore({
      shapeUtils: defaultShapeUtils,
      bindingUtils: defaultBindingUtils,
      collaboration: {
        status: $collabStatus,
      },
    })
  );

  const initialPrefs = useMemo<TLUserPreferences>(
    () => ({
      id: participant.id,
      name: participant.name,
      color: getParticipantColor(participant.role),
      colorScheme: "light",
    }),
    [participant.id, participant.name, participant.role]
  );

  const [userPreferences, setUserPreferences] =
    useState<TLUserPreferences>(initialPrefs);

  const tlUser = useTldrawUser({
    userPreferences,
    setUserPreferences,
  });

  const { syncStatus, syncError, remotePeers, teacherSpotlightActive, remoteAllowStudentDraw, remoteBoardState, isApplyingRemoteRef } =
    useSupabaseWhiteboardSync({
      roomId,
      participant,
      supabaseConfigured,
      store,
      editor,
      followTeacher,
      onFollowTeacherChange,
      allowStudentDraw,
      broadcastFullBoardSyncRef,
      materialsBucket,
      roomMessageSendRef,
      roomMessageHandlerRef,
      roomMessageOpenRef,
    });

  const studentDrawAllowed = participant.role === "teacher" ? allowStudentDraw : remoteAllowStudentDraw;

  useEffect(() => {
    if (!editor) return;
    const transport = getRoomTransport(roomId, participant.role, participant.name);
    console.log("[RoomSync] listener attached", {
      role: participant.role,
      roomId,
      hasEditor: Boolean(editor),
      senderId: transport?.clientId,
    });
    return editor.store.listen(
      (entry) => {
        console.log("[RoomSync] store event", {
          role: participant.role,
          source: entry.source,
          isApplyingRemote: isApplyingRemoteRef.current,
        });
        if (isApplyingRemoteRef.current) return;
        if (entry.source !== "user") return;
        if (participant.role === "student" && !studentDrawAllowed) return;

        const isUserAnnotation = (record: TLRecord): boolean => {
          if (record.typeName !== "shape") return false;
          const shape = record as unknown as { id: string; type?: string; isLocked?: boolean };
          return !shape.id.startsWith("shape:slide-") && !(shape.type === "image" && shape.isLocked === true);
        };
        const currentPageId = editor.getCurrentPageId();
        const currentPageIndex = editor.getPages().findIndex((page) => page.id === currentPageId);
        const fallbackSlideIndex = currentPageIndex >= 0 ? currentPageIndex : 0;
        const extractSlideIndex = (record: TLRecord): number => {
          const parentId = (record as unknown as { parentId?: string }).parentId;
          const match = parentId?.match(/^page:slide-(\d+)$/);
          return match ? Number(match[1]) : fallbackSlideIndex;
        };
        const added = Object.values(entry.changes.added).filter(isUserAnnotation);
        const updated = Object.values(entry.changes.updated)
          .map(([, to]) => to)
          .filter((record): record is TLRecord => Boolean(record) && isUserAnnotation(record));
        const removed = Object.values(entry.changes.removed)
          .filter(isUserAnnotation)
          .map((record) => record.id);
        if (added.length === 0 && updated.length === 0 && removed.length === 0) return;

        const upsert = [...added, ...updated].map((shape) => ({
          shape,
          slideIndex: extractSlideIndex(shape),
        }));
        const slideIndex = upsert[0]?.slideIndex ?? fallbackSlideIndex;
        console.log("[RoomSync] outbound patch", {
          senderId: transport?.clientId,
          role: participant.role,
          upsertCount: upsert.length,
          removedCount: removed.length,
          slideIndex,
        });
        transport?.send({
          type: "board-patch",
          upsert,
          removed,
          currentPageId,
          slideIndex,
        });
      },
      { source: "user", scope: "document" },
    );
  }, [editor, isApplyingRemoteRef, participant.name, participant.role, roomId, studentDrawAllowed]);

  useEffect(() => {
    if (!editor || participant.role !== "student") return;
    editor.updateInstanceState({ isReadonly: !studentDrawAllowed });
  }, [editor, participant.role, studentDrawAllowed]);

  useEffect(() => {
    $collabStatus.set(
      syncStatus === "live" || syncStatus === "preview" ? "online" : "offline"
    );
  }, [$collabStatus, syncStatus]);

  useEffect(() => {
    onSyncMetaChange?.({
      syncStatus,
      syncError,
      allowStudentDraw: studentDrawAllowed,
      remotePeers,
      teacherSpotlightActive,
      boardState: participant.role === "student" ? remoteBoardState : null,
    });
  }, [onSyncMetaChange, participant.role, remoteBoardState, remotePeers, studentDrawAllowed, syncError, syncStatus, teacherSpotlightActive]);

  const handleMount = useCallback(
    (mountedEditor: Editor) => {
      setEditor(mountedEditor);
      onEditorReady?.(mountedEditor);

      return () => {
        setEditor(null);
        onEditorReady?.(null);
      };
    },
    [onEditorReady]
  );

  return (
    <div
      className="w-full h-full min-h-0 relative overflow-hidden whiteboard-touch-surface bg-white"
      data-student-locked={participant.role === "student" && !studentDrawAllowed ? "true" : "false"}
      style={{ touchAction: "none" }}
    >
      <Tldraw
        store={store}
        user={tlUser}
        onMount={handleMount}
        components={TLDRAW_COMPONENTS}
      />
    </div>
  );
}
