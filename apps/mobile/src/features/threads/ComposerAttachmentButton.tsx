import type { MenuAction } from "@react-native-menu/menu";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Keyboard, Pressable } from "react-native";

import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import type { ComposerMediaSource } from "../../lib/composerImages";
import { ComposerDrawing } from "./ComposerDrawing";

const MEDIA_MENU_ACTIONS = [
  { id: "camera", title: msg("Take Photo"), image: "camera" },
  { id: "photos", title: msg("Photo Library"), image: "photo" },
  { id: "draw", title: msg({ context: "drawing tool, freehand pen" })`Draw`, image: "pencil" },
];
const FILES_MENU_ACTION: MenuAction = { id: "files", title: msg("Choose Files"), image: "folder" };
const SECRET_MENU_ACTION: MenuAction = { id: "secret", title: msg("Add Secret"), image: "lock" };

export function ComposerAttachmentButton(props: {
  readonly disabled?: boolean;
  readonly size?: "regular" | "large";
  readonly supportsFiles: boolean;
  readonly onAttachDrawing: (uris: ReadonlyArray<string>) => Promise<boolean>;
  readonly onPickMedia: (source: ComposerMediaSource) => Promise<void>;
  readonly onAddSecret?: (() => void) | undefined;
  readonly onPickFiles: () => Promise<void>;
}) {
  const [drawing, setDrawing] = useState(false);
  const gt = useGT();
  const m = useMessages();
  const { scale } = useAndroidControlSizing();
  const button = (
    <Pressable
      accessibilityLabel={gt`Add attachment`}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      className="size-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70 disabled:opacity-50"
      disabled={props.disabled}
    >
      <SymbolView
        name="plus"
        size={Math.round((props.size === "large" ? 26 : 20) * scale)}
        weight="regular"
        tintColorClassName="accent-icon"
        type="monochrome"
      />
    </Pressable>
  );

  if (props.disabled) {
    return button;
  }
  const actions = props.supportsFiles
    ? [...MEDIA_MENU_ACTIONS, FILES_MENU_ACTION]
    : MEDIA_MENU_ACTIONS;

  return (
    <>
      {drawing && (
        <ComposerDrawing onClose={() => setDrawing(false)} onAttach={props.onAttachDrawing} />
      )}
      <Menu
        accessible
        accessibilityLabel={gt`Add attachment`}
        accessibilityRole="button"
        actions={(props.onAddSecret ? [...actions, SECRET_MENU_ACTION] : actions).map((action) => ({
          ...action,
          title: m(action.title),
        }))}
        onPressAction={({ nativeEvent }) => {
          if (nativeEvent.event === "draw") {
            Keyboard.dismiss();
            setDrawing(true);
          } else if (nativeEvent.event === "secret") props.onAddSecret?.();
          else if (nativeEvent.event === "camera") {
            void props.onPickMedia("camera");
          } else if (nativeEvent.event === "photos") {
            void props.onPickMedia("library");
          } else if (nativeEvent.event === "files") {
            void props.onPickFiles();
          }
        }}
      >
        {button}
      </Menu>
    </>
  );
}
