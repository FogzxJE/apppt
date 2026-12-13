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

const TLDRAW_COMPONENTS: TLComponents = {
  DebugPanel: null,
  DebugMenu: null,
  HelpMenu: null,
  SharePanel: null,
  Minimap: null,
  PageMenu: null,
};

const TLDRAW_OPTIONS = {
  maxPages: 1,
} as const;

export interface WhiteboardSyncMeta {
  syncStatus: SyncConnectionStatus;
  syncError?: string | null;
  remotePeers: PeerSummary[];
  teacherSpotlightActive: boolean;
}

interface TldrawCanvasProps {
  roomId: string;
  participant: ParticipantIdentity;
  supabaseConfigured: boolean;
  followTeacher: boolean;
  onFollowTeacherChange: (next: boolean) => void;
  onSyncMetaChange?: (meta: WhiteboardSyncMeta) => void;
  onEditorReady?: (editor: Editor | null) => void;
}

export function TldrawCanvas({
  roomId,
  participant,
  supabaseConfigured,
  followTeacher,
  onFollowTeacherChange,
  onSyncMetaChange,
  onEditorReady,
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

  const { syncStatus, syncError, remotePeers, teacherSpotlightActive } =
    useSupabaseWhiteboardSync({
      roomId,
      participant,
      supabaseConfigured,
      store,
      editor,
      followTeacher,
      onFollowTeacherChange,
    });

  useEffect(() => {
    $collabStatus.set(
      syncStatus === "live" || syncStatus === "preview" ? "online" : "offline"
    );
  }, [$collabStatus, syncStatus]);

  useEffect(() => {
    onSyncMetaChange?.({
      syncStatus,
      syncError,
      remotePeers,
      teacherSpotlightActive,
    });
  }, [onSyncMetaChange, remotePeers, syncError, syncStatus, teacherSpotlightActive]);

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
      className="w-full h-full relative whiteboard-touch-surface bg-white"
      style={{ touchAction: "none" }}
    >
      <Tldraw
        store={store}
        user={tlUser}
        onMount={handleMount}
        components={TLDRAW_COMPONENTS}
        options={TLDRAW_OPTIONS}
      />
    </div>
  );
}
