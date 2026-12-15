"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useRouter } from "next/navigation";
import type { Editor } from "tldraw";
import { placeMaterialOnBoard, type MaterialProgress } from "@/lib/materials";
import { getRoomTransport, useRoomBoardState } from "@/lib/roomTransport";
import { useDailyCall } from "@/hooks/useDailyCall";
import { ClearBoardModal } from "@/components/classroom/ClearBoardModal";
import { QuickJoinGate } from "@/components/classroom/QuickJoinGate";
import { TeacherMaterialsPanel } from "@/components/classroom/TeacherMaterialsPanel";
import type { WhiteboardSyncMeta } from "@/components/classroom/TldrawCanvas";
import { VideoSidebar } from "@/components/classroom/VideoSidebar";
import { WhiteboardStage } from "@/components/classroom/WhiteboardStage";
import {
  clearParticipantFromSession,
  createParticipantId,
  loadParticipantFromSession,
  saveParticipantToSession,
} from "@/lib/room";
import type {
  IntegrationStatus,
  ParticipantIdentity,
  PeerSummary,
  RoomMessage,
  UserRole,
} from "@/types/classroom";

interface ClassroomShellProps {
  roomId: string;
  initialName?: string;
  initialRole?: UserRole;
  initialParticipantId: string;
  integrationStatus: IntegrationStatus;
}

const emptySubscribe = () => () => {};

function useIsHydrated(): boolean {
  return useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false
  );
}

export function ClassroomShell({
  roomId,
  initialName,
  initialRole,
  initialParticipantId,
  integrationStatus,
}: ClassroomShellProps) {
  const router = useRouter();
  const isHydrated = useIsHydrated();
  const editorRef = useRef<Editor | null>(null);
  const broadcastFullBoardSyncRef = useRef<(() => Promise<void>) | null>(null);
  const roomMessageSendRef = useRef<((message: RoomMessage) => void) | null>(null);
  const roomMessageHandlerRef = useRef<((message: RoomMessage) => void) | null>(null);
  const roomMessageOpenRef = useRef<(() => void) | null>(null);

  const [explicitParticipant, setExplicitParticipant] =
    useState<ParticipantIdentity | null>(() => {
      if (initialName?.trim()) {
        return {
          id: initialParticipantId,
          name: initialName.trim(),
          role: initialRole ?? "student",
        };
      }
      return null;
    });

  // Classroom UI states
  const [followTeacher, setFollowTeacher] = useState<boolean>(false);
  const [remotePeers, setRemotePeers] = useState<PeerSummary[]>([]);
  const [clearModalOpen, setClearModalOpen] = useState<boolean>(false);
  const [boardResetCount, setBoardResetCount] = useState<number>(0);
  const [lastQueuedFileName, setLastQueuedFileName] = useState<string | null>(
    null
  );
  const [materialProgress, setMaterialProgress] = useState<MaterialProgress | null>(null);
  const [materialError, setMaterialError] = useState<string | null>(null);

  const participant: ParticipantIdentity | null =
    explicitParticipant ??
    (isHydrated ? loadParticipantFromSession(roomId) : null);
  const boardRole = participant?.role ?? initialRole ?? "student";
  const boardState = useRoomBoardState(roomId, boardRole);
  const allowStudentDraw = boardState.allowStudentDraw;

  const daily = useDailyCall({
    roomId,
    participant: participant ?? { id: "pending", name: "Participant", role: "student" },
    configured: integrationStatus.supabaseConfigured,
    enabled: Boolean(participant),
    roomMessageSendRef,
    roomMessageHandlerRef,
    roomMessageOpenRef,
  });

  useEffect(() => {
    if (participant) {
      saveParticipantToSession(roomId, participant);
    }
  }, [participant, roomId]);

  const handleEditorReady = useCallback((editor: Editor | null) => {
    editorRef.current = editor;
  }, []);

  const handleSyncMetaChange = useCallback((meta: WhiteboardSyncMeta) => {
    setRemotePeers(meta.remotePeers);
  }, []);

  const connectedPeer = daily.status === "live"
    ? (daily.teacher?.local ? daily.student : daily.teacher)
    : null;

  function handleQuickJoin(name: string, role: UserRole) {
    const identity: ParticipantIdentity = {
      id: createParticipantId(),
      name,
      role,
    };
    saveParticipantToSession(roomId, identity);
    setExplicitParticipant(identity);
  }

  function handleLeaveCall() {
    void daily.leave();
    clearParticipantFromSession(roomId);
    router.push("/");
  }

  async function handleSelectMaterialFile(file: File) {
    const editor = editorRef.current;
    if (!editor) {
      setMaterialError("The whiteboard is still loading. Please try again in a moment.");
      return;
    }
    setMaterialError(null);
    setLastQueuedFileName(file.name);
    setMaterialProgress({ stage: "reading", current: 0, total: 1, label: "Preparing material..." });
    try {
      const uploadedSlides = await placeMaterialOnBoard(editor, file, {
        bucket: integrationStatus.materialsBucket,
        supabaseConfigured: integrationStatus.supabaseConfigured,
        onProgress: setMaterialProgress,
      });
      getRoomTransport(roomId, "teacher", participant?.name ?? "Teacher")?.updateTeacherBoardState((previous) => ({
        ...previous,
        slides: uploadedSlides,
        currentSlideIndex: 0,
      }));
      await broadcastFullBoardSyncRef.current?.();
      setMaterialProgress({ stage: "placing", current: 1, total: 1, label: "Placed on the whiteboard" });
    } catch (cause) {
      setMaterialError(cause instanceof Error ? cause.message : "Could not place this material.");
      setMaterialProgress(null);
    }
  }

  function handleConfirmClearBoard() {
    if (!participant) return;
    const editor = editorRef.current;
    if (editor) {
      editor.run(
        () => {
          const pages = editor.getPages();
          const firstPage = pages[0];
          if (firstPage) {
            editor.setCurrentPage(firstPage);
            for (const page of pages) {
              const shapeIds = Array.from(editor.getPageShapeIds(page));
              if (shapeIds.length > 0) editor.deleteShapes(shapeIds);
              if (page.id !== firstPage.id) editor.deletePage(page);
            }
            editor.updatePage({ id: firstPage.id, name: "Page 1" });
            editor.zoomToFit({ animation: { duration: 150 } });
          }
        },
        { ignoreShapeLock: true }
      );
      getRoomTransport(roomId, "teacher", participant.name)?.updateTeacherBoardState((previous) => ({
        ...previous,
        slides: [],
        currentSlideIndex: 0,
      }));
      getRoomTransport(roomId, "teacher", participant.name)?.send({
        type: "clear-annotations",
        senderRole: "teacher",
      });
      void broadcastFullBoardSyncRef.current?.();
    }

    setBoardResetCount((count) => count + 1);
    setLastQueuedFileName(null);
    setClearModalOpen(false);
  }

  if (!participant && !isHydrated) {
    return (
      <div className="h-screen h-dvh w-screen flex items-center justify-center bg-slate-50 text-sm font-medium text-slate-600">
        Entering classroom...
      </div>
    );
  }

  if (!participant) {
    return (
      <QuickJoinGate
        roomId={roomId}
        defaultRole={initialRole ?? "student"}
        onJoin={handleQuickJoin}
      />
    );
  }

  const isTeacher = participant.role === "teacher";

  return (
    <div className="h-screen h-dvh w-screen overflow-hidden flex flex-col lg:flex-row classroom-viewport bg-slate-100 select-none">
      {/* Left Panel: 75% width on desktop, top 70% height on tablet/mobile */}
      <main className="w-full h-[60dvh] lg:h-full lg:w-3/4 min-w-0 min-h-0 flex flex-col">
        <WhiteboardStage
          roomId={roomId}
          participant={participant}
          integrationStatus={integrationStatus}
          followTeacher={followTeacher}
          onFollowTeacherChange={setFollowTeacher}
          onSyncMetaChange={handleSyncMetaChange}
          onEditorReady={handleEditorReady}
          allowStudentDraw={allowStudentDraw}
          onAllowStudentDrawChange={() => {
            getRoomTransport(roomId, participant.role, participant.name)?.updateTeacherBoardState((previous) => ({
              ...previous,
              allowStudentDraw: !previous.allowStudentDraw,
            }));
          }}
          onSlideChange={(nextIndex) => {
            getRoomTransport(roomId, participant.role, participant.name)?.updateTeacherBoardState((previous) => ({
              ...previous,
              currentSlideIndex: nextIndex,
            }));
          }}
          boardResetCount={boardResetCount}
          lastMaterialNotice={lastQueuedFileName}
          connectedPeerName={connectedPeer && !connectedPeer.local ? connectedPeer.name : null}
          broadcastFullBoardSyncRef={broadcastFullBoardSyncRef}
          materialsBucket={integrationStatus.materialsBucket}
          roomMessageSendRef={roomMessageSendRef}
          roomMessageHandlerRef={roomMessageHandlerRef}
          roomMessageOpenRef={roomMessageOpenRef}
        />
      </main>

      {/* Right Sidebar: 25% width on desktop, bottom 30% height on tablet/mobile */}
      <aside
        aria-label="Video and classroom controls"
        className="w-full h-[40dvh] lg:h-full lg:w-1/4 min-w-0 min-h-0 bg-white border-t lg:border-t-0 lg:border-l border-slate-200 flex flex-col overflow-y-auto overscroll-contain"
      >
        <VideoSidebar
          participant={participant}
          remotePeers={remotePeers}
          callStatus={daily.status}
          callState={daily.callState}
          teacherParticipant={daily.teacher}
          studentParticipant={daily.student}
          localPreview={daily.localPreview}
          callError={daily.error}
          onToggleMic={daily.toggleMic}
          onToggleCamera={daily.toggleCamera}
          onToggleScreenShare={daily.toggleScreenShare}
          onLeaveCall={handleLeaveCall}
        />

        {isTeacher && (
          <TeacherMaterialsPanel
            onRequestClearBoard={() => setClearModalOpen(true)}
            onSelectMaterialFile={handleSelectMaterialFile}
            lastQueuedFileName={lastQueuedFileName}
            progressLabel={materialError ?? materialProgress?.label}
            isUploading={Boolean(materialProgress && materialProgress.stage !== "placing")}
            uploadError={materialError}
          />
        )}
      </aside>

      {/* Teacher-Only Clear Board Confirmation Modal */}
      {isTeacher && (
        <ClearBoardModal
          open={clearModalOpen}
          onCancel={() => setClearModalOpen(false)}
          onConfirm={handleConfirmClearBoard}
        />
      )}
    </div>
  );
}
