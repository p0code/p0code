import { createContext, useContext } from "react";
import type { FilePreviewItem, FilePreviewSource } from "./FilePreviewModal.types";
import { filePreviewGallery } from "../../lib/filePreviewGallery";

/** A group that is costly to list is a function, called when a preview opens. */
export type FilePreviewGroup = readonly FilePreviewItem[] | (() => readonly FilePreviewItem[]);

export const FilePreviewGallery = createContext<FilePreviewGroup>([]);

export function filePreviewGroupItems(group: FilePreviewGroup): readonly FilePreviewItem[] {
  return typeof group === "function" ? group() : group;
}

export function useFilePreviewGallery() {
  const group = useContext(FilePreviewGallery);
  return (source: FilePreviewSource): FilePreviewSource => {
    const items = filePreviewGroupItems(group);
    return items.length === 0 ? source : { ...source, gallery: filePreviewGallery(source, items) };
  };
}
