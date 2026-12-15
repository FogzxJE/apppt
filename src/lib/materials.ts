"use client";

import { AssetRecordType, PageRecordType, type Editor, type TLAssetId } from "tldraw";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import type { ClassroomBoardSlide } from "@/types/classroom";

const MAX_IMAGE_WIDTH = 1600;

export interface MaterialProgress {
  stage: "reading" | "rendering" | "uploading" | "placing";
  current: number;
  total: number;
  label: string;
}

interface MaterialPage {
  blob: Blob;
  width: number;
  height: number;
  mimeType: "image/png" | "image/jpeg";
  name: string;
}

export interface PlaceMaterialOptions {
  bucket: string;
  supabaseConfigured: boolean;
  onProgress?: (progress: MaterialProgress) => void;
}

function isPdf(file: File) {
  return file.type === "application/pdf" || /\.pdf$/i.test(file.name);
}

async function imageFileToPage(file: File): Promise<MaterialPage> {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, MAX_IMAGE_WIDTH / image.naturalWidth);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((value) =>
        value ? resolve(value) : reject(new Error("Could not prepare image.")),
        "image/png"
      )
    );
    return { blob, width: canvas.width, height: canvas.height, mimeType: "image/png", name: file.name };
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function pdfToPages(file: File, onProgress?: PlaceMaterialOptions["onProgress"]): Promise<MaterialPage[]> {
  try {
    const pdfjs = await import("pdfjs-dist");
    // Keep the worker in /public so Vercel serves it independently of Turbopack chunks.
    pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
    const documentProxy = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
    const pages: MaterialPage[] = [];

    for (let index = 1; index <= documentProxy.numPages; index += 1) {
      onProgress?.({ stage: "rendering", current: index, total: documentProxy.numPages, label: `Rendering page ${index} of ${documentProxy.numPages}` });
      const page = await documentProxy.getPage(index);
      const baseViewport = page.getViewport({ scale: 1 });
      const scale = Math.min(2, MAX_IMAGE_WIDTH / baseViewport.width);
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      await page.render({ canvas, viewport }).promise;
      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((value) => value ? resolve(value) : reject(new Error(`Could not render page ${index}.`)), "image/png")
      );
      pages.push({ blob, width: canvas.width, height: canvas.height, mimeType: "image/png", name: `${file.name}-page-${index}.png` });
    }
    return pages;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "Unknown PDF rendering error.";
    throw new Error(`PDF rendering failed: ${message}`);
  }
}

async function getPages(file: File, onProgress?: PlaceMaterialOptions["onProgress"]): Promise<MaterialPage[]> {
  onProgress?.({ stage: "reading", current: 0, total: 1, label: "Reading material..." });
  return isPdf(file) ? pdfToPages(file, onProgress) : [await imageFileToPage(file)];
}

async function uploadOrEncode(page: MaterialPage, index: number, fileName: string, options: PlaceMaterialOptions): Promise<string> {
  const supabase = options.supabaseConfigured ? getSupabaseBrowserClient() : null;
  // Blob URLs keep local preview assets lightweight too; production always uses
  // the public Supabase Storage URL below so it can be loaded by both peers.
  if (!supabase) return URL.createObjectURL(page.blob);

  try {
    const path = `${crypto.randomUUID()}-${index}-${page.name.replace(/[^a-z0-9._-]/gi, "_")}`;
    const { error } = await supabase.storage.from(options.bucket).upload(path, page.blob, { contentType: page.mimeType, upsert: false });
    if (error) throw new Error(error.message);
    const { data } = supabase.storage.from(options.bucket).getPublicUrl(path);
    if (!data.publicUrl) throw new Error("Supabase did not return a public URL.");
    return data.publicUrl;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "Unknown storage error.";
    throw new Error(`Supabase material upload failed for ${fileName}: ${message}`);
  }
}

export async function placeMaterialOnBoard(editor: Editor, file: File, options: PlaceMaterialOptions): Promise<ClassroomBoardSlide[]> {
  const pages = await getPages(file, options.onProgress);
  const urls: string[] = [];
  for (let index = 0; index < pages.length; index += 1) {
    options.onProgress?.({ stage: "uploading", current: index + 1, total: pages.length, label: options.supabaseConfigured ? `Uploading page ${index + 1} of ${pages.length}` : `Preparing page ${index + 1} of ${pages.length}` });
    urls.push(await uploadOrEncode(pages[index], index, file.name, options));
  }

  const existingPages = editor.getPages();
  const targetPageIds = pages.map((_, index) => PageRecordType.createId(`slide-${index}`));
  if (targetPageIds[0] && !existingPages.some((page) => page.id === targetPageIds[0])) {
    editor.createPage({ id: targetPageIds[0], name: "Trang 1" });
  }
  for (const existingPage of existingPages) {
    const shapeIds = Array.from(editor.getPageShapeIds(existingPage));
    if (shapeIds.length) editor.deleteShapes(shapeIds);
    if (!targetPageIds.includes(existingPage.id)) editor.deletePage(existingPage);
  }

  pages.forEach((page, index) => {
    const width = page.width;
    const height = page.height;
    const assetId: TLAssetId = AssetRecordType.createId(`slide-${index}`);
    const pageId = targetPageIds[index];
    if (editor.getPages().some((existingPage) => existingPage.id === pageId)) {
      editor.updatePage({ id: pageId, name: `Trang ${index + 1}` });
    } else {
      editor.createPage({ id: pageId, name: `Trang ${index + 1}` });
    }
    editor.setCurrentPage(pageId);
    editor.createAssets([{ id: assetId, typeName: "asset", type: "image", props: { name: page.name, src: urls[index], w: width, h: height, mimeType: page.mimeType, isAnimated: false }, meta: {} }]);
    editor.createShape({ type: "image", parentId: pageId, x: 0, y: 0, isLocked: true, props: { assetId, w: width, h: height } });
  });
  if (targetPageIds[0]) editor.setCurrentPage(targetPageIds[0]);
  options.onProgress?.({ stage: "placing", current: pages.length, total: pages.length, label: "Placing worksheet on the board..." });
  editor.zoomToFit({ animation: { duration: 500 } });
  return pages.map((page, index) => ({
    index,
    url: urls[index],
    width: page.width,
    height: page.height,
  }));
}
