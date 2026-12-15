"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useState } from "react";
import {
  Check,
  Copy,
  Eye,
  GraduationCap,
  Loader2,
  PencilRuler,
  Wifi,
  WifiOff,
} from "lucide-react";
import type { Editor, TLPageId } from "tldraw";
import type { WhiteboardSyncMeta } from "@/components/classroom/TldrawCanvas";
import type { IntegrationStatus, ParticipantIdentity } from "@/types/classroom";
import type { RoomMessage } from "@/types/classroom";

const TldrawCanvas = dynamic(
  () =>
    import("@/components/classroom/TldrawCanvas").then(
      (mod) => mod.TldrawCanvas
    ),
  {
    ssr: false,
    loading: () => (
      <div className="w-full h-full whiteboard-dot-grid flex items-center justify-center">
        <div className="inline-flex items-center gap-2.5 px-4 py-2.5 rounded-2xl bg-white border border-slate-200 shadow-sm text-sm font-semibold text-slate-700">
          <Loader2
            className="h-4 w-4 animate-spin text-indigo-600"
            aria-hidden="true"
          />
          Loading interactive whiteboard...
        </div>
      </div>
    ),
  }
);

interface WhiteboardStageProps {
  roomId: string;
  participant: ParticipantIdentity;
  integrationStatus: IntegrationStatus;
  followTeacher: boolean;
  onFollowTeacherChange: (next: boolean) => void;
  onSyncMetaChange?: (meta: WhiteboardSyncMeta) => void;
  onEditorReady?: (editor: Editor | null) => void;
  boardResetCount: number;
  lastMaterialNotice?: string | null;
  allowStudentDraw: boolean;
  onAllowStudentDrawChange: (next: boolean) => void;
  onSlideChange?: (nextIndex: number) => void;
  connectedPeerName?: string | null;
  broadcastFullBoardSyncRef?: { current: (() => Promise<void>) | null };
  materialsBucket: string;
  roomMessageSendRef?: { current: ((message: RoomMessage) => void) | null };
  roomMessageHandlerRef?: { current: ((message: RoomMessage) => void) | null };
  roomMessageOpenRef?: { current: (() => void) | null };
}

export function WhiteboardStage({
  roomId,
  participant,
  integrationStatus,
  followTeacher,
  onFollowTeacherChange,
  onSyncMetaChange,
  onEditorReady,
  allowStudentDraw,
  onAllowStudentDrawChange,
  onSlideChange,
  boardResetCount,
  lastMaterialNotice,
  connectedPeerName,
  broadcastFullBoardSyncRef,
  materialsBucket,
  roomMessageSendRef,
  roomMessageHandlerRef,
  roomMessageOpenRef,
}: WhiteboardStageProps) {
  const [copiedLink, setCopiedLink] = useState(false);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [pages, setPages] = useState<Array<{ id: TLPageId; name: string }>>([]);
  const [currentPageId, setCurrentPageId] = useState<TLPageId | null>(null);
  const [syncMeta, setSyncMeta] = useState<WhiteboardSyncMeta>({
    syncStatus: integrationStatus.supabaseConfigured ? "connecting" : "preview",
    syncError: null,
    allowStudentDraw: false,
    remotePeers: [],
    teacherSpotlightActive: false,
    boardState: null,
  });

  const isTeacher = participant.role === "teacher";

  const handleEditorReady = useCallback((nextEditor: Editor | null) => {
    setEditor(nextEditor);
    onEditorReady?.(nextEditor);
  }, [onEditorReady]);

  useEffect(() => {
    if (!editor) return;
    const refreshPages = () => {
      setPages(editor.getPages().map((page) => ({ id: page.id, name: page.name })));
      setCurrentPageId(editor.getCurrentPageId());
    };
    refreshPages();
    editor.on("update", refreshPages);
    return () => {
      editor.off("update", refreshPages);
    };
  }, [editor]);

  function navigatePage(nextIndex: number) {
    if (!editor || nextIndex < 0 || nextIndex >= pages.length) return;
    editor.setCurrentPage(pages[nextIndex].id);
    editor.zoomToFit({ animation: { duration: 150 } });
    setCurrentPageId(pages[nextIndex].id);
    onSlideChange?.(nextIndex);
  }

  const currentPageIndex = Math.max(0, pages.findIndex((page) => page.id === currentPageId));

  const handleSyncMeta = useCallback(
    (meta: WhiteboardSyncMeta) => {
      setSyncMeta(meta);
      onSyncMetaChange?.(meta);
    },
    [onSyncMetaChange]
  );

  async function handleCopyInvite() {
    if (typeof window === "undefined") return;
    const url = `${window.location.origin}/room/${encodeURIComponent(roomId)}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2000);
    } catch {
      // Ignore clipboard failures in restricted environments
    }
  }

  const peerLabel =
    syncMeta.remotePeers.length > 0
      ? syncMeta.remotePeers.map((p) => p.name).join(", ")
      : connectedPeerName ?? null;

  const statusPill = (() => {
    switch (syncMeta.syncStatus) {
      case "live":
        return {
          classes: "bg-emerald-50 text-emerald-800 border-emerald-200",
          label: peerLabel ? `Live • ${peerLabel}` : "Live • Waiting for peer",
          liveIcon: true,
        };
      case "connecting":
        return {
          classes: "bg-indigo-50 text-indigo-800 border-indigo-200",
          label: "Connecting Sync...",
          liveIcon: true,
        };
      case "error":
        return {
          classes: "bg-rose-50 text-rose-800 border-rose-200",
          label: "Sync Offline",
          liveIcon: false,
        };
      case "preview":
      default:
        return {
          classes: "bg-amber-50 text-amber-800 border-amber-200",
          label: "Preview Mode",
          liveIcon: false,
        };
    }
  })();

  return (
    <div className="w-full h-full flex flex-col min-w-0 min-h-0 bg-white">
      {/* Classroom Header Bar */}
      <header className="h-14 px-3 sm:px-4 border-b border-slate-200 bg-white flex items-center justify-between gap-2 shrink-0 z-10">
        {/* Left: Brand + Room ID + Invite Copy */}
        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
          <div className="h-9 w-9 rounded-xl bg-indigo-600 text-white flex items-center justify-center shrink-0">
            <PencilRuler className="h-5 w-5" aria-hidden="true" />
          </div>

          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-mono text-xs sm:text-sm font-bold text-slate-900 truncate max-w-[140px] sm:max-w-xs">
                {roomId}
              </span>
              <button
                type="button"
                onClick={handleCopyInvite}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 bg-slate-50 hover:bg-indigo-50 hover:border-indigo-200 text-xs font-semibold text-slate-700 hover:text-indigo-700 transition-colors cursor-pointer shrink-0"
                title="Copy classroom link for your student"
              >
                {copiedLink ? (
                  <>
                    <Check
                      className="h-3.5 w-3.5 text-emerald-600"
                      aria-hidden="true"
                    />
                    <span className="hidden sm:inline">Copied!</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    <span className="hidden sm:inline">Copy Invite</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>

        {/* Right: Sync Badge + Follow Teacher Toggle + User Role Badge */}
        <div className="flex items-center gap-2 shrink-0">
          <span
            className={`hidden md:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold border max-w-[220px] truncate ${statusPill.classes}`}
            title={
              syncMeta.syncError
                ? `Supabase Realtime error: ${syncMeta.syncError}`
                : integrationStatus.supabaseConfigured
                ? `Realtime channel room-whiteboard-${roomId}`
                : "Add Supabase keys in .env.local to enable live multi-user sync"
            }
          >
            {statusPill.liveIcon ? (
              <Wifi className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            )}
            <span className="truncate">{statusPill.label}</span>
          </span>
          {syncMeta.boardState && (
            <span className="hidden md:inline-flex items-center px-2 py-1 rounded-full bg-slate-100 text-slate-700 border border-slate-200 text-[11px] font-semibold">
              Sync: {syncMeta.boardState.slides.length}p • {syncMeta.boardState.allowStudentDraw ? "Draw ON" : "Locked"}
            </span>
          )}

          {/* Teacher-only controls */}
          {isTeacher && <button
            type="button"
            onClick={() => onFollowTeacherChange(!followTeacher)}
            aria-pressed={followTeacher}
            className={`h-9 px-3 rounded-xl border text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
              followTeacher
                ? "bg-amber-100 border-amber-300 text-amber-950"
                : "bg-white border-slate-200 text-slate-700 hover:bg-slate-50"
            }`}
          >
            <Eye className="h-4 w-4" aria-hidden="true" />
            <span>
              {isTeacher
                ? followTeacher
                  ? "Spotlight On"
                  : "Spotlight"
                : followTeacher
                ? "Following Teacher"
                : "Follow Teacher"}
            </span>
          </button>}

          {isTeacher && <button
            type="button"
            onClick={() => onAllowStudentDrawChange(!allowStudentDraw)}
            aria-pressed={allowStudentDraw}
            className={`h-9 px-3 rounded-xl border text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
              allowStudentDraw
                ? "bg-emerald-100 border-emerald-300 text-emerald-950"
                : "bg-rose-50 border-rose-200 text-rose-800"
            }`}
          >
            {allowStudentDraw ? "Allow Student Draw: ON" : "Allow Student Draw: OFF"}
          </button>}

          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl text-xs font-bold ${
              isTeacher
                ? "bg-indigo-50 text-indigo-800 border border-indigo-200"
                : "bg-emerald-50 text-emerald-800 border border-emerald-200"
            }`}
          >
            {isTeacher && (
              <GraduationCap
                className="h-3.5 w-3.5 hidden sm:inline"
                aria-hidden="true"
              />
            )}
            <span className="truncate max-w-[90px] sm:max-w-[140px]">
              {participant.name}
            </span>
          </span>
        </div>
      </header>

      {/* Live tldraw Whiteboard Surface (touch-action: none) */}
      <div
        className="flex-1 relative w-full overflow-hidden whiteboard-touch-surface"
        style={{ touchAction: "none" }}
      >
        {(boardResetCount > 0 ||
          lastMaterialNotice ||
          (!isTeacher && followTeacher) ||
          (!isTeacher && !syncMeta.allowStudentDraw)) && (
          <div className="absolute top-3 left-1/2 -translate-x-1/2 z-[350] flex flex-wrap items-center justify-center gap-1.5 pointer-events-none">
            {!isTeacher && followTeacher && (
              <div className="px-3 py-1 rounded-full bg-amber-100/95 border border-amber-300 text-amber-950 text-xs font-bold shadow-xs">
                {syncMeta.teacherSpotlightActive
                  ? "Teacher Spotlight Active"
                  : "Following Teacher View"}
              </div>
            )}
            {boardResetCount > 0 && (
              <div className="px-3 py-1 rounded-full bg-slate-900/90 text-white text-xs font-semibold shadow-xs">
                Board cleared
              </div>
            )}
            {lastMaterialNotice && (
              <div className="px-3 py-1 rounded-full bg-indigo-600/95 text-white text-xs font-semibold shadow-xs">
                Selected worksheet: {lastMaterialNotice}
              </div>
            )}
            {!isTeacher && !syncMeta.allowStudentDraw && (
              <div className="px-3 py-1 rounded-full bg-slate-800/90 text-white text-xs font-semibold shadow-xs">
                View Only (Teacher Locked Drawing)
              </div>
            )}
          </div>
        )}

          {isTeacher && pages.length > 0 && (
            <div className="absolute bottom-[76px] left-1/2 -translate-x-1/2 z-30 pointer-events-auto flex items-center gap-2 rounded-2xl border border-slate-200 bg-white/95 px-2 py-1.5 shadow-lg backdrop-blur-sm">
              <button type="button" onClick={() => navigatePage(currentPageIndex - 1)} disabled={currentPageIndex <= 0} className="h-8 w-8 rounded-lg border border-slate-200 font-bold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40" aria-label="Previous slide">◀</button>
              <span className="px-1 text-xs font-bold text-slate-700">Trang {currentPageIndex + 1} / {pages.length}</span>
              <button type="button" onClick={() => navigatePage(currentPageIndex + 1)} disabled={currentPageIndex >= pages.length - 1} className="h-8 w-8 rounded-lg border border-slate-200 font-bold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40" aria-label="Next slide">▶</button>
              <select value={currentPageId ?? ""} onChange={(event) => navigatePage(pages.findIndex((page) => page.id === event.target.value))} className="h-8 max-w-32 rounded-lg border border-slate-200 bg-white px-1.5 text-xs font-semibold text-slate-700" aria-label="Select slide">
                {pages.map((page, index) => <option key={page.id} value={page.id}>Trang {index + 1}</option>)}
              </select>
            </div>
          )}

          <TldrawCanvas
          roomId={roomId}
          participant={participant}
          supabaseConfigured={integrationStatus.supabaseConfigured}
          followTeacher={followTeacher}
          onFollowTeacherChange={onFollowTeacherChange}
          onSyncMetaChange={handleSyncMeta}
            onEditorReady={handleEditorReady}
          allowStudentDraw={allowStudentDraw}
          broadcastFullBoardSyncRef={broadcastFullBoardSyncRef}
          materialsBucket={materialsBucket}
          roomMessageSendRef={roomMessageSendRef}
          roomMessageHandlerRef={roomMessageHandlerRef}
          roomMessageOpenRef={roomMessageOpenRef}
        />
      </div>
    </div>
  );
}
