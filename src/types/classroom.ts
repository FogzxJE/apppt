export type UserRole = "teacher" | "student";

export interface ParticipantIdentity {
  id: string;
  name: string;
  role: UserRole;
}

export interface IntegrationStatus {
  supabaseConfigured: boolean;
  dailyConfigured: boolean;
  materialsBucket: string;
}

export type MaterialFileKind = "image" | "pdf";

export interface UploadedMaterial {
  id: string;
  name: string;
  kind: MaterialFileKind;
  pageCount: number;
  urls: string[];
  uploadedAt: string;
}

export interface VideoCallState {
  micMuted: boolean;
  cameraOff: boolean;
  screenSharing: boolean;
}

export type SyncConnectionStatus = "connecting" | "live" | "preview" | "error";

export interface PeerSummary {
  id: string;
  name: string;
  role: UserRole;
  color: string;
  spotlightActive: boolean;
}

export interface ClassroomBoardSlide {
  index: number;
  url: string;
  width: number;
  height: number;
}

export interface ClassroomBoardState {
  slides: ClassroomBoardSlide[];
  currentSlideIndex: number;
  allowStudentDraw: boolean;
  revision: number;
}

export interface ClassroomShapePatchItem {
  shape: unknown;
  slideIndex: number;
}

export type RoomMessage =
  | { type: "board-state"; state: ClassroomBoardState; stateUrl?: string; currentPageId?: string }
  | { type: "classroom-control"; allowStudentDraw: boolean; currentSlideIndex?: number }
  | { type: "request-board-state" }
  | {
      type: "board-patch";
      senderRole?: UserRole;
      upsert?: ClassroomShapePatchItem[];
      added?: unknown[];
      updated?: unknown[];
      removed: string[];
      slideIndex?: number;
      currentPageId?: string;
    }
  | { type: "clear-annotations"; senderRole?: UserRole };
