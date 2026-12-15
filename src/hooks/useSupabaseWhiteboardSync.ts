"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  atom,
  AssetRecordType,
  createPresenceStateDerivation,
  InstancePresenceRecordType,
  PageRecordType,
  react,
  type Editor,
  type TLInstancePresence,
  type TLPageId,
  type TLRecord,
  type TLStore,
} from "tldraw";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { getRoomTransport, type RoomTransport } from "@/lib/roomTransport";
import type {
  ParticipantIdentity,
  ClassroomBoardState,
  ClassroomShapePatchItem,
  PeerSummary,
  RoomMessage,
  SyncConnectionStatus,
  UserRole,
} from "@/types/classroom";

const ROLE_COLORS: Record<UserRole, string> = {
  teacher: "#4F46E5",
  student: "#059669",
};

const STORE_DIFF_BATCH_MS = 32;
const PRESENCE_THROTTLE_MS = 40;
const MAX_BROADCAST_BYTES = 150_000;
const CHUNK_DELAY_MS = 30;

interface StoreDiffPayload {
  senderId: string;
  currentPageId: TLPageId;
  slideIndex?: number;
  upserts: TLRecord[];
  upsertItems?: ClassroomShapePatchItem[];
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
  currentPageId: TLPageId;
  camera: { x: number; y: number; z: number };
  allowStudentDraw: boolean;
}

interface SyncChunkPayload {
  senderId: string;
  messageType: "board-patch" | "sync_snapshot";
  syncId: string;
  chunkIndex: number;
  totalChunks: number;
  data: string;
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

type ClassroomControlPayload = TeacherViewPayload;

interface PresenceTrackState {
  id: string;
  name: string;
  role: UserRole;
  color: string;
  spotlightActive: boolean;
  pageId?: TLPageId;
  camera?: { x: number; y: number; z: number };
  allowStudentDraw?: boolean;
  currentPageId?: TLPageId;
  stateUrl?: string;
  updatedAt?: number;
  currentSlideIndex?: number;
  slidesCount?: number;
  boardState?: ClassroomBoardState;
}

interface BoardStateSyncPayload {
  senderId: string;
  stateUrl: string;
  currentPageId: TLPageId;
  allowStudentDraw: boolean;
  updatedAt: number;
}

interface BoardStateFilePayload {
  records: TLRecord[];
  currentPageId: TLPageId;
  camera: { x: number; y: number; z: number };
  allowStudentDraw: boolean;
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
  broadcastFullBoardSyncRef?: { current: (() => Promise<void>) | null };
  materialsBucket: string;
  roomMessageSendRef?: { current: ((message: RoomMessage) => void) | null };
  roomMessageHandlerRef?: { current: ((message: RoomMessage) => void) | null };
  roomMessageOpenRef?: { current: (() => void) | null };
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

function sortForApplication(records: TLRecord[]): TLRecord[] {
  const rank: Record<string, number> = { asset: 0, page: 1, shape: 2 };
  return [...records].sort((left, right) => (rank[left.typeName] ?? 3) - (rank[right.typeName] ?? 3));
}

function createSlidePageId(index: number): TLPageId {
  return PageRecordType.createId(`slide-${index}`);
}

function extractSlideIndex(parentId: TLPageId | undefined, fallback: number): number {
  const match = parentId?.match(/^page:slide-(\d+)$/);
  return match ? Number(match[1]) : fallback;
}

function isUserAnnotationShape(record: TLRecord): boolean {
  if (record.typeName !== "shape") return false;
  const shape = record as unknown as { id: string; type?: string; isLocked?: boolean };
  return !shape.id.startsWith("shape:slide-") && !(shape.type === "image" && shape.isLocked === true);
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
  broadcastFullBoardSyncRef,
  materialsBucket,
  roomMessageHandlerRef,
  roomMessageOpenRef,
}: UseSupabaseWhiteboardSyncOptions) {
  const [syncStatus, setSyncStatus] = useState<SyncConnectionStatus>(() =>
    supabaseConfigured ? "connecting" : "preview"
  );
  const [syncError, setSyncError] = useState<string | null>(null);
  const [remotePeers, setRemotePeers] = useState<PeerSummary[]>([]);
  const [remoteAllowStudentDraw, setRemoteAllowStudentDraw] = useState(false);
  const [remoteBoardState, setRemoteBoardState] = useState<ClassroomBoardState | null>(null);

  const transportRef = useRef<RoomTransport | null>(null);
  const isSubscribedRef = useRef<boolean>(false);
  const hasAppliedInitialSnapshotRef = useRef<boolean>(false);
  const followTeacherRef = useRef<boolean>(followTeacher);
  const onFollowTeacherChangeRef = useRef(onFollowTeacherChange);
  const lastTeacherSpotlightRef = useRef<boolean>(false);
  const lastLocalPresenceRef = useRef<TLInstancePresence | null>(null);
  const roleRef = useRef<UserRole>(participant.role);
  const allowStudentDrawRef = useRef(allowStudentDraw);
  const isApplyingRemoteRef = useRef(false);
  const editorRef = useRef<Editor | null>(editor);
  const currentPageIdRef = useRef<TLPageId | null>(null);
  const pendingControlRef = useRef<{
    pageId: TLPageId;
    camera: { x: number; y: number; z: number };
    allowStudentDraw: boolean;
  } | null>(null);
  const teacherPresentRef = useRef(false);
  const latestBoardStateRef = useRef<BoardStateSyncPayload | null>(null);
  const pendingStateUrlRef = useRef<string | null>(null);
  const stateUrlApplierRef = useRef<((stateUrl: string) => Promise<void>) | null>(null);
  const lastPublishedPageIdRef = useRef<TLPageId | null>(null);
  const boardRevisionRef = useRef(0);
  const boardMessageSenderRef = useRef<((message: RoomMessage) => Promise<void>) | null>(null);
  const boardStatePublisherRef = useRef<(() => Promise<void>) | null>(null);
  const slidesRef = useRef<ClassroomBoardState["slides"]>([]);
  const currentSlideIndexRef = useRef(0);
  const pendingBoardStateRef = useRef<ClassroomBoardState | null>(null);
  const lastAppliedSlidesSignatureRef = useRef<string | null>(null);
  const boardStateRequestSentRef = useRef(false);
  const pendingClearAnnotationsRef = useRef(false);
  const pendingPatchesRef = useRef<StoreDiffPayload[]>([]);
  const boardStateApplierRef = useRef<((state: ClassroomBoardState) => void) | null>(null);
  const boardPatchSenderRef = useRef<((entry: unknown) => void) | null>(null);
  const pendingLocalEntriesRef = useRef<unknown[]>([]);
  const remotePatchApplierRef = useRef<((patch: StoreDiffPayload) => void) | null>(null);

  const getLocalBoardState = useCallback(() => {
    if (editorRef.current) {
      const camera = editorRef.current.getCamera();
      currentPageIdRef.current = editorRef.current.getCurrentPageId();
      return {
        pageId: currentPageIdRef.current,
        camera: { x: camera.x, y: camera.y, z: camera.z },
      };
    }
    const firstPage = store.allRecords().find((record) => record.typeName === "page");
    currentPageIdRef.current ??= (firstPage?.id ?? "") as TLPageId;
    return { pageId: currentPageIdRef.current, camera: { x: 0, y: 0, z: 1 } };
  }, [store]);

  useEffect(() => {
    followTeacherRef.current = followTeacher;
    onFollowTeacherChangeRef.current = onFollowTeacherChange;
    roleRef.current = participant.role;
    allowStudentDrawRef.current = allowStudentDraw;
  }, [allowStudentDraw, followTeacher, onFollowTeacherChange, participant.role]);

  useEffect(() => {
    isApplyingRemoteRef.current = false;
    editorRef.current = editor;
    if (editor && pendingBoardStateRef.current && boardStateApplierRef.current) {
      const pendingState = pendingBoardStateRef.current;
      pendingBoardStateRef.current = null;
      boardStateApplierRef.current(pendingState);
    }
    if (editor && pendingStateUrlRef.current && stateUrlApplierRef.current) {
      const stateUrl = pendingStateUrlRef.current;
      pendingStateUrlRef.current = null;
      void stateUrlApplierRef.current(stateUrl);
    }
    const pending = pendingControlRef.current;
    if (editor && pending) {
      isApplyingRemoteRef.current = true;
      try {
        if (editor.getPages().some((page) => page.id === pending.pageId)) {
          editor.setCurrentPage(pending.pageId);
        }
        editor.setCamera(pending.camera, { immediate: true });
        editor.updateInstanceState({ isReadonly: !pending.allowStudentDraw });
      } finally {
        isApplyingRemoteRef.current = false;
      }
      pendingControlRef.current = null;
    }
    if (!editor) return;
    for (const patch of pendingPatchesRef.current.splice(0)) {
      remotePatchApplierRef.current?.(patch);
    }
    if (pendingClearAnnotationsRef.current) {
      pendingClearAnnotationsRef.current = false;
      isApplyingRemoteRef.current = true;
      try {
        const ids = editor.store.allRecords().filter(isUserAnnotationShape).map((record) => record.id);
        if (ids.length) editor.store.remove(ids);
      } finally {
        isApplyingRemoteRef.current = false;
      }
    }
    return undefined;
  }, [editor, participant.role]);

  const sendLocalStoreEntry = useCallback((entry: unknown) => {
    if (isApplyingRemoteRef.current) return;
    if ((entry as { source?: string }).source !== "user") return;
    if (boardPatchSenderRef.current) boardPatchSenderRef.current(entry);
    else pendingLocalEntriesRef.current.push(entry);
  }, []);

  const participantColor = getParticipantColor(participant.role);

  // Main Supabase Realtime subscription effect (document diffs, cursors, presence, initial sync)
  useEffect(() => {
    const supabase = getSupabaseBrowserClient();
    if (!supabaseConfigured || !supabase) {
      return;
    }
    const activeSupabase = supabase;

    function getBoardState() {
      const mountedEditor = editorRef.current;
      if (mountedEditor) {
        const camera = mountedEditor.getCamera();
        return {
          pageId: mountedEditor.getCurrentPageId(),
          camera: { x: camera.x, y: camera.y, z: camera.z },
        };
      }
      const firstPage = store.allRecords().find((record) => record.typeName === "page");
      return { pageId: (firstPage?.id ?? "") as TLPageId, camera: { x: 0, y: 0, z: 1 } };
    }
    let isDisposed = false;
    hasAppliedInitialSnapshotRef.current = false;

    const transport = getRoomTransport(roomId, participant.role, participant.name);
    if (!transport) return;
    const activeTransport = transport;
    transportRef.current = activeTransport;
    isSubscribedRef.current = false;

    const chunkBuffers = new Map<string, { messageType: SyncChunkPayload["messageType"]; totalChunks: number; chunks: string[] }>();
    let boardRetryTimer: ReturnType<typeof setInterval> | null = null;

    async function sendSyncPayload(
      messageType: SyncChunkPayload["messageType"],
      payload: StoreDiffPayload | SyncSnapshotPayload
    ) {
      const serialized = JSON.stringify(payload);
      const byteLength = new TextEncoder().encode(serialized).byteLength;
      if (byteLength <= MAX_BROADCAST_BYTES) {
        activeTransport.sendEvent(messageType, payload);
        return;
      }

      const syncId = `${participant.id}-${crypto.randomUUID()}`;
      const chunkSize = Math.max(1, Math.floor(serialized.length * MAX_BROADCAST_BYTES / byteLength));
      const chunks = serialized.match(new RegExp(`[\\s\\S]{1,${chunkSize}}`, "g")) ?? [serialized];
      for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
        activeTransport.sendEvent("sync-chunk", {
            senderId: participant.id,
            messageType,
            syncId,
            chunkIndex,
            totalChunks: chunks.length,
            data: chunks[chunkIndex],
        });
        if (chunkIndex < chunks.length - 1) await new Promise((resolve) => setTimeout(resolve, CHUNK_DELAY_MS));
      }
    }

    function getClassroomBoardState(): ClassroomBoardState {
      const boardState = getBoardState();
      const pages = store.allRecords().filter((record) => record.typeName === "page");
      const slides = pages.flatMap((page, index) => {
        const imageShape = store.allRecords().find((record) => {
          if (record.typeName !== "shape") return false;
          const shape = record as unknown as { parentId?: string; type?: string; props?: { assetId?: string } };
          return shape.parentId === page.id && shape.type === "image" && Boolean(shape.props?.assetId);
        });
        if (!imageShape) return [];
        const assetId = (imageShape as unknown as { props: { assetId: string } }).props.assetId;
        const asset = store.allRecords().find((record) => record.id === assetId && record.typeName === "asset") as unknown as { props?: { src?: string; w?: number; h?: number } } | undefined;
        if (!asset?.props?.src) return [];
        return [{ index, url: asset.props.src, width: asset.props.w ?? 1, height: asset.props.h ?? 1 }];
      });
      const currentSlideIndex = Math.max(0, pages.findIndex((page) => page.id === boardState.pageId));
      slidesRef.current = slides;
      currentSlideIndexRef.current = currentSlideIndex;
      return {
        slides,
        currentSlideIndex,
        allowStudentDraw: allowStudentDrawRef.current,
        revision: boardRevisionRef.current,
      };
    }

    function applyClassroomBoardState(state: ClassroomBoardState) {
      boardRevisionRef.current = state.revision;
      if (state.slides.length > 0 || state.revision > 0) boardStateRequestSentRef.current = true;
      slidesRef.current = state.slides;
      currentSlideIndexRef.current = state.currentSlideIndex;
      setRemoteBoardState(state);
      setRemoteAllowStudentDraw(state.allowStudentDraw);
      if (roleRef.current !== "student") return;
      const mountedEditor = editorRef.current;
      if (!mountedEditor) {
        pendingBoardStateRef.current = state;
        return;
      }

      const slidesSignature = JSON.stringify(state.slides.map((slide) => slide.url));
      const slidesChanged = slidesSignature !== lastAppliedSlidesSignatureRef.current;
      isApplyingRemoteRef.current = true;
      try {
        mountedEditor.run(() => {
          if (slidesChanged) {
            const targetPages = state.slides.map((_, index) => createSlidePageId(index));
            const existingPages = mountedEditor.getPages();
            if (targetPages[0] && !existingPages.some((page) => page.id === targetPages[0])) {
              mountedEditor.createPage({ id: targetPages[0], name: "Trang 1" });
            }
            const backgroundAssetIds = new Set<string>();
            for (const page of existingPages) {
              const backgroundShapeIds = Array.from(mountedEditor.getPageShapeIds(page)).filter((shapeId) => {
                const shape = mountedEditor.store.get(shapeId) as unknown as { id?: string; type?: string; isLocked?: boolean; props?: { assetId?: string } } | undefined;
                const isBackground = Boolean(shape && (shape.id?.startsWith("shape:slide-") || (shape.type === "image" && shape.isLocked)));
                if (isBackground && shape?.props?.assetId) backgroundAssetIds.add(shape.props.assetId);
                return isBackground;
              });
              if (backgroundShapeIds.length) mountedEditor.deleteShapes(backgroundShapeIds);
              const remainingShapes = mountedEditor.getPageShapeIds(page).size;
              if (!targetPages.includes(page.id) && remainingShapes === 0 && mountedEditor.getPages().length > 1) mountedEditor.deletePage(page);
            }

            if (!state.slides.length) {
              const blankPage = mountedEditor.getPages()[0];
              if (blankPage) {
                mountedEditor.updatePage({ id: blankPage.id, name: "Page 1" });
                mountedEditor.setCurrentPage(blankPage);
              }
            } else {
              const oldAssets = Array.from(backgroundAssetIds);
              if (oldAssets.length) mountedEditor.store.remove(oldAssets as TLRecord["id"][]);

              state.slides.forEach((slide, index) => {
                const pageId = createSlidePageId(index);
                if (mountedEditor.getPages().some((page) => page.id === pageId)) {
                  mountedEditor.updatePage({ id: pageId, name: `Trang ${index + 1}` });
                } else {
                  mountedEditor.createPage({ id: pageId, name: `Trang ${index + 1}` });
                }
                const assetId = AssetRecordType.createId(`slide-${index}`);
                mountedEditor.createAssets([{
                  id: assetId,
                  typeName: "asset",
                  type: "image",
                  props: { name: `Slide ${index + 1}`, src: slide.url, w: slide.width, h: slide.height, mimeType: "image/png", isAnimated: false },
                  meta: {},
                }]);
                mountedEditor.createShape({
                  id: `shape:slide-${index}` as never,
                  type: "image",
                  parentId: pageId,
                  x: 0,
                  y: 0,
                  isLocked: true,
                  props: { assetId, w: slide.width, h: slide.height },
                });
              });
            }
            lastAppliedSlidesSignatureRef.current = slidesSignature;
          }

          const targetPageId = state.slides.length
            ? createSlidePageId(Math.min(state.currentSlideIndex, state.slides.length - 1))
            : mountedEditor.getPages()[0]?.id;
          if (targetPageId && mountedEditor.getPages().some((page) => page.id === targetPageId)) {
            mountedEditor.setCurrentPage(targetPageId);
          }
          mountedEditor.updateInstanceState({ isReadonly: !state.allowStudentDraw });
          mountedEditor.zoomToFit();
        }, { ignoreShapeLock: true });
      } finally {
        isApplyingRemoteRef.current = false;
      }
    }
    boardStateApplierRef.current = applyClassroomBoardState;

    async function sendRoomMessage(message: RoomMessage) {
      activeTransport.send(message);
    }
    boardMessageSenderRef.current = sendRoomMessage;

    async function publishBoardState(): Promise<void> {
      if (isDisposed || !isSubscribedRef.current || roleRef.current !== "teacher" || !editorRef.current) return;
      const boardState = getBoardState();
      const filePayload: BoardStateFilePayload = {
        records: store.allRecords().filter(isDocumentRecord),
        currentPageId: boardState.pageId,
        camera: boardState.camera,
        allowStudentDraw: allowStudentDrawRef.current,
      };
      const path = `room-state/${roomId}/${Date.now()}.json`;
      const { error: uploadError } = await activeSupabase.storage.from(materialsBucket).upload(
        path,
        new Blob([JSON.stringify(filePayload)], { type: "application/json" }),
        { contentType: "application/json", upsert: false },
      );
      if (uploadError) throw new Error(uploadError.message);
      const { data } = activeSupabase.storage.from(materialsBucket).getPublicUrl(path);
      const statePayload: BoardStateSyncPayload = {
        senderId: participant.id,
        stateUrl: data.publicUrl,
        currentPageId: boardState.pageId,
        allowStudentDraw: allowStudentDrawRef.current,
        updatedAt: Date.now(),
      };
      latestBoardStateRef.current = statePayload;
      lastPublishedPageIdRef.current = boardState.pageId;
      boardRevisionRef.current += 1;
      const classroomState = getClassroomBoardState();
      classroomState.revision = boardRevisionRef.current;
      await sendRoomMessage({ type: "board-state", state: classroomState, stateUrl: statePayload.stateUrl, currentPageId: statePayload.currentPageId });
      activeTransport.sendEvent("board-state-sync", statePayload);
      await activeTransport.track({
        id: participant.id,
        name: participant.name,
        role: participant.role,
        color: participantColor,
        spotlightActive: followTeacherRef.current,
        currentPageId: boardState.pageId,
        allowStudentDraw: statePayload.allowStudentDraw,
        stateUrl: statePayload.stateUrl,
        updatedAt: statePayload.updatedAt,
        boardState: classroomState,
      } satisfies PresenceTrackState);
    }

    async function broadcastFullBoardSync() {
      await publishBoardState();
    }

    if (broadcastFullBoardSyncRef) broadcastFullBoardSyncRef.current = broadcastFullBoardSync;
    boardStatePublisherRef.current = publishBoardState;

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

      const interactiveRecords = upserts.filter((record) => {
        if (record.typeName !== "shape") return false;
        const shape = record as unknown as { type?: string; isLocked?: boolean };
        return shape.type !== "image" && !shape.isLocked;
      });
      const slideIndex = currentSlideIndexRef.current;
      if (interactiveRecords.length || removed.length) {
        console.log("[RoomSync] outbound patch", {
          senderId: activeTransport.clientId,
          upsertCount: interactiveRecords.length,
          removedCount: removed.length,
          slideIndex,
          role: roleRef.current,
        });
        void sendRoomMessage({
          type: "board-patch",
          upsert: interactiveRecords.map((shape) => ({
            shape,
            slideIndex: extractSlideIndex((shape as unknown as { parentId?: TLPageId }).parentId, slideIndex),
          } satisfies ClassroomShapePatchItem)),
          removed: removed.map(String).filter((id) => !id.startsWith("shape:slide-")),
          currentPageId: getBoardState().pageId,
          slideIndex,
        });
      }

      void sendSyncPayload("board-patch", {
        senderId: participant.id,
        currentPageId: getBoardState().pageId,
        upserts: interactiveRecords,
        removed: removed.filter((id) => !String(id).startsWith("shape:slide-")),
        slideIndex,
      });
    }

    function scheduleDiffFlush() {
      if (diffFlushTimer !== null) return;
      diffFlushTimer = setTimeout(flushDiffBatch, STORE_DIFF_BATCH_MS);
    }

    boardPatchSenderRef.current = (rawEntry) => {
      if (isDisposed || isApplyingRemoteRef.current) return;
      const entry = rawEntry as { changes: { added: Record<string, TLRecord>; updated: Record<string, [TLRecord | undefined, TLRecord]>; removed: Record<string, TLRecord> } };
      if ((rawEntry as { source?: string }).source !== "user") return;
      for (const record of Object.values(entry.changes.added)) {
        if (record.typeName === "shape" && ((record as unknown as { type?: string; isLocked?: boolean }).type === "image" || (record as unknown as { isLocked?: boolean }).isLocked)) continue;
        pendingRemoves.delete(record.id);
        pendingUpserts.set(record.id, record);
      }
      for (const [, toRecord] of Object.values(entry.changes.updated)) {
        if (toRecord.typeName === "shape" && ((toRecord as unknown as { type?: string; isLocked?: boolean }).type === "image" || (toRecord as unknown as { isLocked?: boolean }).isLocked)) continue;
        pendingRemoves.delete(toRecord.id);
        pendingUpserts.set(toRecord.id, toRecord);
      }
      for (const removedId of Object.keys(entry.changes.removed) as TLRecord["id"][]) {
        if (String(removedId).startsWith("shape:slide-")) continue;
        pendingUpserts.delete(removedId);
        pendingRemoves.add(removedId);
      }
      scheduleDiffFlush();
    };
    for (const pendingEntry of pendingLocalEntriesRef.current.splice(0)) {
      boardPatchSenderRef.current(pendingEntry);
    }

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
      const boardState = getBoardState();
      return {
        senderId: participant.id,
        role: participant.role,
        pageId: boardState.pageId,
        camera: boardState.camera,
        allowStudentDraw: allowStudentDrawRef.current,
      };
    }

    function applyTeacherView(data: TeacherViewPayload) {
      if (roleRef.current !== "student" || data.role !== "teacher") return;
      if (!editorRef.current) {
        pendingControlRef.current = { pageId: data.pageId, camera: data.camera, allowStudentDraw: data.allowStudentDraw };
        setRemoteAllowStudentDraw(data.allowStudentDraw);
        return;
      }
      const pageId = data.pageId as TLPageId;
      isApplyingRemoteRef.current = true;
      try {
        if (store.has(pageId) && editorRef.current.getCurrentPageId() !== pageId) {
          editorRef.current.setCurrentPage(pageId);
        }
        editorRef.current.setCamera(data.camera, { immediate: true });
      } finally {
        isApplyingRemoteRef.current = false;
      }
      setRemoteAllowStudentDraw(data.allowStudentDraw);
    }

    function applyCurrentPage(pageId: TLPageId) {
      if (!editorRef.current) return;
      isApplyingRemoteRef.current = true;
      try {
        if (editorRef.current.getPages().some((page) => page.id === pageId) && editorRef.current.getCurrentPageId() !== pageId) {
          editorRef.current.setCurrentPage(pageId);
        }
      } finally {
        isApplyingRemoteRef.current = false;
      }
    }

    function putRecordsSafely(records: TLRecord[]) {
      for (const record of sortForApplication(records)) {
        try {
          store.put([record]);
        } catch (cause) {
          console.warn(`[Supabase Realtime] Skipping malformed ${record.typeName} record`, cause);
        }
      }
    }

    function normalizePatchRecords(records: TLRecord[], slideIndex?: number): TLRecord[] {
      const targetPageId = slideIndex !== undefined
        ? createSlidePageId(slideIndex)
        : editorRef.current?.getCurrentPageId();
      return records.map((record) => {
        if (record.typeName !== "shape" || !targetPageId) return record;
        const shape = record as unknown as { type?: string; isLocked?: boolean; parentId?: TLPageId };
        if (shape.type === "image" || shape.isLocked) return record;
        return { ...record, parentId: targetPageId } as TLRecord;
      });
    }

    function normalizePatchItems(items: ClassroomShapePatchItem[]): TLRecord[] {
      return items.map(({ shape, slideIndex }) => {
        const record = shape as TLRecord;
        if (record.typeName !== "shape") return record;
        const shapeRecord = record as unknown as { type?: string; isLocked?: boolean };
        if (shapeRecord.type === "image" || shapeRecord.isLocked) return record;
        const targetPageId = editorRef.current?.getPages().some((page) => page.id === createSlidePageId(slideIndex))
          ? createSlidePageId(slideIndex)
          : editorRef.current?.getCurrentPageId();
        return targetPageId ? ({ ...record, parentId: targetPageId } as TLRecord) : record;
      });
    }

    function applyStoreDiff(data: StoreDiffPayload) {
      if (roleRef.current === "student" && !editorRef.current) {
        pendingPatchesRef.current.push(data);
        return;
      }
      isApplyingRemoteRef.current = true;
      try {
        store.mergeRemoteChanges(() => {
          if (data.upsertItems?.length) putRecordsSafely(normalizePatchItems(data.upsertItems));
          else if (data.upserts?.length) putRecordsSafely(normalizePatchRecords(data.upserts, data.slideIndex));
          if (data.removed?.length) {
            const existing = data.removed.filter((id) => store.has(id));
            if (existing.length) store.remove(existing);
          }
        });
      } finally {
        isApplyingRemoteRef.current = false;
      }
      const targetPageId = data.slideIndex !== undefined && editorRef.current?.getPages().some((page) => page.id === createSlidePageId(data.slideIndex as number))
        ? createSlidePageId(data.slideIndex as number)
        : editorRef.current?.getCurrentPageId();
      console.log("[RoomSync] applied patch", {
        senderId: data.senderId,
        targetPageId,
        shapeCount: data.upsertItems?.length ?? data.upserts?.length ?? 0,
        removedCount: data.removed?.length ?? 0,
      });
      if (roleRef.current === "student") applyCurrentPage(data.currentPageId);
      if (roleRef.current === "student" && !editorRef.current) {
        pendingControlRef.current = { pageId: data.currentPageId, camera: { x: 0, y: 0, z: 1 }, allowStudentDraw: allowStudentDrawRef.current };
      }
    }
    remotePatchApplierRef.current = applyStoreDiff;

    function applySnapshot(data: SyncSnapshotPayload) {
      if (data.records?.length) {
        isApplyingRemoteRef.current = true;
        try {
          store.mergeRemoteChanges(() => putRecordsSafely(data.records));
        } finally {
          isApplyingRemoteRef.current = false;
        }
      }
      if (roleRef.current === "student") {
        applyCurrentPage(data.currentPageId);
        if (editorRef.current) {
          isApplyingRemoteRef.current = true;
          try {
            editorRef.current.setCamera(data.camera, { immediate: true });
            editorRef.current.zoomToFit();
          } finally {
            isApplyingRemoteRef.current = false;
          }
        }
        else pendingControlRef.current = { pageId: data.currentPageId, camera: data.camera, allowStudentDraw: data.allowStudentDraw };
        setRemoteAllowStudentDraw(data.allowStudentDraw);
      }
    }

    async function applyStateUrl(stateUrl: string) {
      if (!editorRef.current) {
        pendingStateUrlRef.current = stateUrl;
        return;
      }
      pendingStateUrlRef.current = null;
      const response = await fetch(stateUrl, { cache: "no-store" });
      if (!response.ok) throw new Error(`Board state request failed (${response.status}).`);
      const filePayload = await response.json() as BoardStateFilePayload;
      applySnapshot({
        senderId: "teacher-state-file",
        records: filePayload.records,
        currentPageId: filePayload.currentPageId,
        camera: filePayload.camera,
        allowStudentDraw: filePayload.allowStudentDraw,
      });
    }

    function removeUserAnnotations() {
      const mountedEditor = editorRef.current;
      if (!mountedEditor) {
        pendingClearAnnotationsRef.current = true;
        return;
      }
      isApplyingRemoteRef.current = true;
      try {
        const ids = store.allRecords().filter(isUserAnnotationShape).map((record) => record.id);
        if (ids.length) store.remove(ids);
      } finally {
        isApplyingRemoteRef.current = false;
      }
    }

    function sendFullAnnotationPatch() {
      const fallback = getClassroomBoardState().currentSlideIndex;
      const upsert = store.allRecords()
        .filter(isUserAnnotationShape)
        .map((shape) => ({
          shape,
          slideIndex: extractSlideIndex((shape as unknown as { parentId?: TLPageId }).parentId, fallback),
        } satisfies ClassroomShapePatchItem));
      if (upsert.length === 0) return;
      void sendRoomMessage({ type: "board-patch", upsert, removed: [] });
    }

    stateUrlApplierRef.current = applyStateUrl;

    const handleRoomMessage = (message: RoomMessage) => {
      console.log("[RoomSync] received", message.type);
      if (message.type === "request-board-state") {
        if (roleRef.current === "teacher") {
          void broadcastFullBoardSync().then(sendFullAnnotationPatch);
        }
        return;
      }
      if (message.type === "board-state") {
        if (roleRef.current !== "student") return;
        applyClassroomBoardState(message.state);
        if (message.stateUrl) {
          pendingStateUrlRef.current = message.stateUrl;
          void applyStateUrl(message.stateUrl).catch((cause) => console.error("[RoomSync] board state fetch failed", cause));
        }
        return;
      }
      if (message.type === "classroom-control" && roleRef.current === "student") {
        setRemoteAllowStudentDraw(message.allowStudentDraw);
        if (editorRef.current) editorRef.current.updateInstanceState({ isReadonly: !message.allowStudentDraw });
        return;
      }
      if (message.type === "clear-annotations") {
        if (message.senderId === activeTransport.clientId) return;
        removeUserAnnotations();
        return;
      }
      if (message.type === "board-patch") {
        if (message.senderId === activeTransport.clientId) return;
        const upsert = message.upsert ?? [
          ...(message.added ?? []),
          ...(message.updated ?? []),
        ].map((shape) => ({ shape, slideIndex: message.slideIndex ?? getClassroomBoardState().currentSlideIndex }));
        applyStoreDiff({
          senderId: "room-data-channel",
          currentPageId: (message.currentPageId ?? getBoardState().pageId) as TLPageId,
          slideIndex: message.slideIndex,
          upserts: upsert.map((item) => item.shape as TLRecord),
          upsertItems: upsert,
          removed: message.removed as TLRecord["id"][],
        });
      }
    };
    const stopTransportMessages = activeTransport.subscribe(handleRoomMessage);
    if (roomMessageHandlerRef) roomMessageHandlerRef.current = handleRoomMessage;
    if (roomMessageOpenRef) {
      roomMessageOpenRef.current = () => {
        if (roleRef.current === "student") {
          if (!boardStateRequestSentRef.current) {
            boardStateRequestSentRef.current = true;
            void sendRoomMessage({ type: "request-board-state" });
          }
        } else {
          void broadcastFullBoardSync();
        }
      };
    }

    function sendLatestPresence() {
      presenceTimer = null;
      if (isDisposed || !isSubscribedRef.current) return;
      const presence = lastLocalPresenceRef.current;
      if (!presence) return;

      lastPresenceSentAt = Date.now();
      activeTransport.sendEvent("cursor_presence", {
        senderId: participant.id,
        role: participant.role,
        presence,
      });

      if (participant.role === "teacher") {
        const teacherView = getTeacherView();
        void activeTransport.track({
          id: participant.id,
          name: participant.name,
          role: participant.role,
          color: participantColor,
          spotlightActive: followTeacherRef.current,
          pageId: teacherView.pageId,
          camera: teacherView.camera,
          allowStudentDraw: allowStudentDrawRef.current,
          stateUrl: latestBoardStateRef.current?.stateUrl,
          updatedAt: latestBoardStateRef.current?.updatedAt,
          boardState: getClassroomBoardState(),
        } satisfies PresenceTrackState);
        activeTransport.sendEvent("teacher_view", teacherView);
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

    activeTransport.on("teacher_view", (msg) => {
      if (isDisposed) return;
      const data = ((msg as { payload?: unknown } | undefined)?.payload ?? msg) as TeacherViewPayload | undefined;
      if (!data || data.senderId === activeTransport.clientId) return;
      applyTeacherView(data);
    });

    activeTransport.on("classroom-control", (msg) => {
      if (isDisposed) return;
      const data = ((msg as { payload?: unknown } | undefined)?.payload ?? msg) as ClassroomControlPayload | undefined;
      if (!data || data.senderId === participant.id) return;
      applyTeacherView(data);
    });

    activeTransport.on("board-state", (msg) => {
      const data = ((msg as { payload?: unknown } | undefined)?.payload ?? msg) as RoomMessage;
      if (data.type === "board-state") handleRoomMessage(data);
    });

    activeTransport.on("board-state-sync", (msg) => {
      if (isDisposed) return;
      const data = ((msg as { payload?: unknown } | undefined)?.payload ?? msg) as BoardStateSyncPayload | undefined;
      if (!data || data.senderId === participant.id || roleRef.current !== "student") return;
      setRemoteAllowStudentDraw(data.allowStudentDraw);
      pendingControlRef.current = { pageId: data.currentPageId, camera: getBoardState().camera, allowStudentDraw: data.allowStudentDraw };
      void stateUrlApplierRef.current?.(data.stateUrl).catch((cause) => {
        console.error("[Supabase Realtime] Could not load board state", cause);
      });
    });

    activeTransport.on("room-msg", (msg) => {
      const payload = ((msg as { payload?: unknown } | undefined)?.payload ?? msg) as RoomMessage;
      handleRoomMessage(payload);
    });

    // 3. Incoming Realtime Broadcast Handlers
    activeTransport.on("board-patch", (msg) => {
      if (isDisposed) return;
      const data = ((msg as { payload?: unknown } | undefined)?.payload ?? msg) as StoreDiffPayload | undefined;
      if (!data || data.senderId === activeTransport.clientId) return;
      applyStoreDiff(data);
    });

    activeTransport.on("sync-chunk", (msg) => {
      if (isDisposed) return;
      const data = ((msg as { payload?: unknown } | undefined)?.payload ?? msg) as SyncChunkPayload | undefined;
      if (!data || data.senderId === participant.id) return;
      const buffer = chunkBuffers.get(data.syncId) ?? { messageType: data.messageType, totalChunks: data.totalChunks, chunks: [] };
      buffer.chunks[data.chunkIndex] = data.data;
      chunkBuffers.set(data.syncId, buffer);
      if (buffer.chunks.filter(Boolean).length !== buffer.totalChunks) return;
      chunkBuffers.delete(data.syncId);
      try {
        const decoded = JSON.parse(buffer.chunks.join("")) as StoreDiffPayload | SyncSnapshotPayload;
        if (buffer.messageType === "board-patch") applyStoreDiff(decoded as StoreDiffPayload);
        else applySnapshot(decoded as SyncSnapshotPayload);
      } catch (cause) {
        console.error("[Supabase Realtime] Could not reassemble whiteboard sync payload", cause);
      }
    });

    activeTransport.on("cursor_presence", (msg) => {
      if (isDisposed) return;
      const data = ((msg as { payload?: unknown } | undefined)?.payload ?? msg) as CursorPresencePayload | undefined;
      if (!data || data.senderId === participant.id || !data.presence) return;

      const targetPageId = store.has(data.presence.currentPageId)
        ? data.presence.currentPageId
        : getBoardState().pageId;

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

    activeTransport.on("sync_request", (msg) => {
      if (isDisposed || !isSubscribedRef.current) return;
      const data = ((msg as { payload?: unknown } | undefined)?.payload ?? msg) as SyncRequestPayload | undefined;
      if (!data || data.senderId === participant.id) return;

      if (participant.role !== "teacher") return;
      void (latestBoardStateRef.current
        ? Promise.resolve(activeTransport.sendEvent("board-state-sync", latestBoardStateRef.current))
        : publishBoardState()).then(sendFullAnnotationPatch);
    });

    activeTransport.on("request-board-sync", (msg) => {
      if (isDisposed || participant.role !== "teacher") return;
      const data = ((msg as { payload?: unknown } | undefined)?.payload ?? msg) as SyncRequestPayload | undefined;
      if (!data || data.senderId === participant.id) return;
      void (latestBoardStateRef.current
        ? Promise.resolve(activeTransport.sendEvent("board-state-sync", latestBoardStateRef.current))
        : publishBoardState()).then(sendFullAnnotationPatch);
    });

    activeTransport.on("sync_snapshot", (msg) => {
      if (isDisposed) return;
      const data = ((msg as { payload?: unknown } | undefined)?.payload ?? msg) as SyncSnapshotPayload | undefined;
      if (!data || data.senderId === participant.id) return;
      if (data.targetId && data.targetId !== participant.id) return;
      hasAppliedInitialSnapshotRef.current = true;
      applySnapshot(data);
    });

    activeTransport.on("spotlight_state", (msg) => {
      if (isDisposed) return;
      const data = ((msg as { payload?: unknown } | undefined)?.payload ?? msg) as SpotlightStatePayload | undefined;
      if (!data || data.senderId === participant.id) return;

      if (participant.role === "student" && data.role === "teacher") {
        lastTeacherSpotlightRef.current = data.active;
        onFollowTeacherChangeRef.current(data.active);
      }
    });

    // 4. Presence join/leave/sync handlers
    activeTransport.on("presence:sync", () => {
      if (isDisposed) return;
      const state = activeTransport.presenceState<PresenceTrackState>();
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
        if (latest.role === "teacher") teacherPresentRef.current = true;
        if (roleRef.current === "student" && latest.role === "teacher" && latest.boardState) {
          applyClassroomBoardState(latest.boardState);
        }
        if (roleRef.current === "student" && latest.role === "teacher" && latest.stateUrl) {
          setRemoteAllowStudentDraw(Boolean(latest.allowStudentDraw));
          void stateUrlApplierRef.current?.(latest.stateUrl).catch((cause) => {
            console.error("[Supabase Realtime] Could not load board state from Presence", cause);
          });
        }
        if (participant.role === "student" && latest.role === "teacher" && latest.pageId && latest.camera) {
          applyTeacherView({
            senderId: latest.id || key,
            role: "teacher",
            pageId: latest.pageId,
            camera: latest.camera,
            allowStudentDraw: Boolean(latest.allowStudentDraw),
          });
          if (!store.allRecords().some((record) => record.typeName === "shape")) {
            activeTransport.sendEvent("request-board-sync", { senderId: participant.id } satisfies SyncRequestPayload);
          }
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

    activeTransport.on("presence:leave", (raw) => {
      const { key } = raw as { key?: string };
      if (isDisposed || !key || key === participant.id) return;
      const presenceId = InstancePresenceRecordType.createId(key);
      store.mergeRemoteChanges(() => {
        if (store.has(presenceId)) {
          store.remove([presenceId]);
        }
      });
    });

    // 5. Subscribe & announce presence + request initial board state
    const stopTransportStatus = activeTransport.onStatus((status, err) => {
      if (isDisposed) return;

      if (status === "SUBSCRIBED") {
        isSubscribedRef.current = true;
        setSyncStatus("live");
        setSyncError(null);

        void activeTransport.track({
          id: participant.id,
          name: participant.name,
          role: participant.role,
          color: participantColor,
          spotlightActive:
            participant.role === "teacher" ? followTeacherRef.current : false,
          ...(participant.role === "teacher" ? {
            pageId: getBoardState().pageId,
            camera: getBoardState().camera,
            allowStudentDraw: allowStudentDrawRef.current,
            stateUrl: latestBoardStateRef.current?.stateUrl,
            updatedAt: latestBoardStateRef.current?.updatedAt,
            boardState: getClassroomBoardState(),
          } : {}),
        } satisfies PresenceTrackState);

        activeTransport.sendEvent("sync_request", { senderId: participant.id } satisfies SyncRequestPayload);
        if (participant.role === "student") {
          if (!boardStateRequestSentRef.current) {
            boardStateRequestSentRef.current = true;
            sendRoomMessage({ type: "request-board-state" });
          }
        }

        sendLatestPresence();
        if (participant.role === "teacher") {
          teacherViewTimer = setInterval(() => {
            if (!isSubscribedRef.current || isDisposed) return;
            const teacherView = getTeacherView();
            activeTransport.sendEvent("teacher_view", teacherView);
            const boardState = getLocalBoardState();
            if (boardState.pageId !== lastPublishedPageIdRef.current) void publishBoardState();
            activeTransport.sendEvent("classroom-control", {
                senderId: participant.id,
                role: "teacher",
                pageId: boardState.pageId,
                camera: boardState.camera,
                allowStudentDraw: allowStudentDrawRef.current,
              } satisfies ClassroomControlPayload);
            void activeTransport.track({
              id: participant.id,
              name: participant.name,
              role: participant.role,
              color: participantColor,
              spotlightActive: followTeacherRef.current,
              pageId: teacherView.pageId,
              camera: teacherView.camera,
              allowStudentDraw: allowStudentDrawRef.current,
              stateUrl: latestBoardStateRef.current?.stateUrl,
              updatedAt: latestBoardStateRef.current?.updatedAt,
            } satisfies PresenceTrackState);
          }, 60);
        } else {
          boardRetryTimer = setInterval(() => {
            if (isDisposed || !teacherPresentRef.current || boardRevisionRef.current !== 0 || store.allRecords().some((record) => record.typeName === "shape")) return;
            activeTransport.sendEvent("request-board-sync", { senderId: participant.id } satisfies SyncRequestPayload);
          }, 3000);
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
      transportRef.current = null;
      if (diffFlushTimer !== null) clearTimeout(diffFlushTimer);
      if (presenceTimer !== null) clearTimeout(presenceTimer);
      if (teacherViewTimer !== null) clearInterval(teacherViewTimer);
      if (boardRetryTimer !== null) clearInterval(boardRetryTimer);
      if (broadcastFullBoardSyncRef) broadcastFullBoardSyncRef.current = null;
      boardMessageSenderRef.current = null;
      boardStatePublisherRef.current = null;
      if (roomMessageHandlerRef) roomMessageHandlerRef.current = null;
      if (roomMessageOpenRef) roomMessageOpenRef.current = null;
      boardStateApplierRef.current = null;
      stateUrlApplierRef.current = null;
      boardPatchSenderRef.current = null;
      remotePatchApplierRef.current = null;
      stopPresenceReactor();
      stopTransportMessages();
      stopTransportStatus();
    };
  // The board channel is intentionally scoped to the room and active role.
  // Mutable refs above carry editor/permission changes without reconnecting it.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId, participant.role]);

  // Keep Teacher's Spotlight state synced in Presence & Broadcast
  useEffect(() => {
    const transport = transportRef.current;
    if (!transport || !isSubscribedRef.current) return;
    if (participant.role !== "teacher") return;

    void transport.track({
      id: participant.id,
      name: participant.name,
      role: participant.role,
      color: participantColor,
      spotlightActive: followTeacher,
      pageId: getLocalBoardState().pageId,
      camera: getLocalBoardState().camera,
      allowStudentDraw,
      stateUrl: latestBoardStateRef.current?.stateUrl,
      updatedAt: latestBoardStateRef.current?.updatedAt,
    } satisfies PresenceTrackState);

    const boardState = getLocalBoardState();
    void boardStatePublisherRef.current?.();
    transport.sendEvent("classroom-control", {
        senderId: participant.id,
        role: "teacher",
        pageId: boardState.pageId,
        camera: boardState.camera,
        allowStudentDraw,
      } satisfies ClassroomControlPayload);

    transport.sendEvent("spotlight_state", {
        senderId: participant.id,
        role: "teacher",
        active: followTeacher,
      } satisfies SpotlightStatePayload);
  }, [
    allowStudentDraw,
    getLocalBoardState,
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
    remoteBoardState,
    sendLocalStoreEntry,
    isApplyingRemoteRef,
    teacherSpotlightActive: remotePeers.some(
      (p) => p.role === "teacher" && p.spotlightActive
    ),
  };
}
