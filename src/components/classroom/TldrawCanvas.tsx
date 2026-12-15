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

  const { syncStatus, syncError, remotePeers, teacherSpotlightActive, remoteAllowStudentDraw, remoteBoardState, sendLocalStoreEntry, isApplyingRemoteRef } =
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
        sendLocalStoreEntry(entry);
      },
      { source: "user", scope: "document" },
    );
  }, [editor, isApplyingRemoteRef, participant.name, participant.role, roomId, sendLocalStoreEntry]);

  const studentDrawAllowed = participant.role === "teacher" ? allowStudentDraw : remoteAllowStudentDraw;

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
